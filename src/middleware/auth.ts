import type { NextFunction, Request, Response } from "express";
import { env } from "../config/env.js";
import { db } from "../lib/db.js";
import { getAuthTokenExpiresAt, normalizeAuthVersion, verifyAuthToken } from "../lib/auth.js";
import { setPrivateNoStoreCacheControl } from "../lib/cache-control.js";
import { ApiError } from "../lib/http.js";
import { enforceCountryLoginPolicy } from "../lib/country-login-policy.js";
import { getClientIpAddress } from "../lib/login-history.js";
import { toPublicUser } from "../lib/mappers.js";
import { browserSessionBinding, clearAuthSessionCookie, readAuthSessionCookie } from "../lib/session-cookie.js";
import { ensureAuthSessionForRequest, resolveAuthSessionId } from "../lib/auth-sessions.js";
import { isAllowedCorsOrigin } from "./cors.js";
import { parseExactHttpOrigin } from "../lib/request-origin.js";
import type { UserRow } from "../types/domain.js";

function getBearerToken(req: Request) {
  const authorization = req.header("authorization");
  if (!authorization) return null;
  if (!env.AUTH_ALLOW_BEARER_TOKENS) {
    throw new ApiError(401, "BEARER_AUTH_DISABLED", "Bearer authentication is disabled for this deployment");
  }
  const [scheme, token, ...extra] = authorization.trim().split(/\s+/);
  if (scheme?.toLowerCase() !== "bearer" || !token || extra.length) {
    throw new ApiError(401, "UNAUTHENTICATED", "Invalid Authorization header");
  }
  return token;
}

function assertBrowserRequestOrigin(
  req: Request,
  {
    requireOrigin = false,
    requirePublicOrigin = false
  }: { requireOrigin?: boolean; requirePublicOrigin?: boolean } = {}
) {
  const fetchSite = req.header("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite === "cross-site") {
    throw new ApiError(403, "CROSS_SITE_REQUEST_BLOCKED", "Cross-site browser authentication is not allowed");
  }

  if (requirePublicOrigin && fetchSite !== undefined && fetchSite !== "same-origin") {
    throw new ApiError(403, "CROSS_ORIGIN_REQUEST_BLOCKED", "This request must originate from the BrainVault application origin");
  }
  const origin = req.header("origin");
  if (origin === undefined) {
    if (requireOrigin) {
      throw new ApiError(403, "ORIGIN_REQUIRED", "A same-origin request origin is required");
    }
    return;
  }
  const parsedOrigin = parseExactHttpOrigin(origin);
  if (!parsedOrigin || !isAllowedCorsOrigin(req, parsedOrigin)) {
    throw new ApiError(403, "ORIGIN_NOT_ALLOWED", "Request origin is not allowed");
  }
  if (requirePublicOrigin && parsedOrigin !== env.PUBLIC_ORIGIN) {
    throw new ApiError(403, "ORIGIN_MISMATCH", "Browser authentication requests must originate from the public application origin");
  }
}

function requiresCookieMutationOrigin(req: Request, source: "bearer" | "cookie") {
  return source === "cookie" && !["GET", "HEAD", "OPTIONS"].includes(req.method.toUpperCase());
}

function getClientWorkspaceGeneration(req: Request) {
  const raw = req.header("x-brainvault-workspace-generation");
  if (raw === undefined) return null;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new ApiError(400, "INVALID_WORKSPACE_GENERATION", "Workspace generation is invalid");
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ApiError(400, "INVALID_WORKSPACE_GENERATION", "Workspace generation is invalid");
  }
  return value;
}

export function requireSameOriginBrowserRequest(req: Request, _res: Response, next: NextFunction) {
  try {
    assertBrowserRequestOrigin(req, { requireOrigin: true, requirePublicOrigin: true });
    next();
  } catch (error) {
    next(error);
  }
}

export function requireSameOriginCookieRequest(req: Request, _res: Response, next: NextFunction) {
  try {
    // Bearer-authenticated API clients are not vulnerable to ambient-cookie
    // CSRF and may legitimately omit browser Fetch Metadata headers.
    if (!readAuthSessionCookie(req)) {
      next();
      return;
    }

    if (req.header("sec-fetch-site") !== undefined || req.header("origin") !== undefined) {
      assertBrowserRequestOrigin(req, { requirePublicOrigin: true });
      next();
      return;
    }

    const referer = req.header("referer");
    if (referer) {
      let refererOrigin: string | null = null;
      try {
        refererOrigin = new URL(referer).origin;
      } catch {
        refererOrigin = null;
      }
      if (refererOrigin === env.PUBLIC_ORIGIN) {
        next();
        return;
      }
    }

    throw new ApiError(403, "ORIGIN_REQUIRED", "A same-origin browser request is required");
  } catch (error) {
    next(error);
  }
}

export function requireJsonRequestBody(req: Request, _res: Response, next: NextFunction) {
  if (!req.is("application/json")) {
    next(new ApiError(415, "JSON_BODY_REQUIRED", "This authentication endpoint requires an application/json body"));
    return;
  }
  next();
}

async function authenticateRequest(
  req: Request,
  res: Response,
  next: NextFunction
) {
  setPrivateNoStoreCacheControl(res);
  let source: "bearer" | "cookie" | null = null;
  try {
    const cookieToken = readAuthSessionCookie(req);
    const bearerToken = cookieToken ? null : getBearerToken(req);
    const token = cookieToken ?? bearerToken;
    const selectedSource = cookieToken ? "cookie" : bearerToken ? "bearer" : null;

    if (!token || !selectedSource) {
      next(new ApiError(401, "UNAUTHENTICATED", "Authentication required"));
      return;
    }
    const cookieMutation = requiresCookieMutationOrigin(req, selectedSource);
    assertBrowserRequestOrigin(req, { requireOrigin: cookieMutation, requirePublicOrigin: selectedSource === "cookie" });
    source = selectedSource;

    const payload = verifyAuthToken(token);
    const expectedSession = req.header("x-brainvault-session");
    const binding = browserSessionBinding(payload.sub, resolveAuthSessionId(token, payload));
    // Boot must discover the current session. Native image/document requests
    // also cannot set application headers. Browser API calls after boot can.
    const browserApiRequest = source === "cookie" && req.originalUrl.startsWith("/api/") && (
      req.header("sec-fetch-dest") === "empty" || req.header("x-brainvault-workspace-generation") !== undefined
    );
    const sessionProbe = req.method === "GET" && req.originalUrl.split("?")[0] === "/api/auth/me";
    if ((expectedSession !== undefined || (browserApiRequest && !sessionProbe)) && expectedSession !== binding) {
      // The cookie may belong to a newer sign-in in another tab. Leave it intact.
      throw new ApiError(401, "SESSION_CHANGED", "The browser session has changed");
    }
    const user = await db.queryOne<UserRow>(
      `SELECT id, username, name, avatar_data, preferred_language, default_collection_icon, theme, default_page_mode, country_login_mode,
              password_hash, auth_version, attachment_generation, registration_approved, created_at, updated_at
       FROM users WHERE id = ?`,
      [payload.sub]
    );

    if (!user) {
      if (source === "cookie") clearAuthSessionCookie(res);
      next(new ApiError(401, "UNAUTHENTICATED", "User no longer exists"));
      return;
    }

    if (Number(user.registration_approved ?? 1) !== 1) {
      if (source === "cookie") clearAuthSessionCookie(res);
      next(new ApiError(403, "ACCOUNT_NOT_APPROVED", "This account is not approved for access"));
      return;
    }

    const authVersion = normalizeAuthVersion(user.auth_version);
    const workspaceGeneration = Number(user.attachment_generation ?? 1);
    if (!Number.isSafeInteger(workspaceGeneration) || workspaceGeneration < 1) {
      throw new Error("Invalid workspace generation");
    }
    const clientWorkspaceGeneration = getClientWorkspaceGeneration(req);
    if (payload.authVersion !== authVersion) {
      if (source === "cookie") clearAuthSessionCookie(res);
      next(new ApiError(401, "SESSION_REVOKED", "This authentication session is no longer valid"));
      return;
    }

    const clientIp = getClientIpAddress(req);

    await enforceCountryLoginPolicy(user.id, user.country_login_mode, clientIp);

    // Session revocation must apply uniformly to cookie and optional bearer credentials.
    const authSessionId = await ensureAuthSessionForRequest(token, payload, req);
    if (sessionProbe) res.setHeader("X-BrainVault-Session", binding);
    req.auth = { authVersion, workspaceGeneration };
    req.auth.credentialSource = source;
    req.auth.authenticatedAt = payload.authenticatedAt;
    const tokenExpiresAt = getAuthTokenExpiresAt(token);
    if (tokenExpiresAt) {
      req.auth.tokenExpiresAt = tokenExpiresAt;
      // Lets the browser warn before the session ends (WCAG 2.2.1) and notice
      // when another tab has already extended it.
      res.setHeader("X-BrainVault-Session-Expires", tokenExpiresAt.toISOString());
    }
    if (clientWorkspaceGeneration !== null) {
      // A browser request may have been intentionally queued before another tab
      // restored the workspace but dispatched only after the restore committed.
      // Preserve the client's originating generation so the existing durable
      // transaction boundary rejects that stale intent instead of adopting the
      // newly restored generation at request admission time.
      req.auth.workspaceGeneration = clientWorkspaceGeneration;
    }
    if (authSessionId) req.auth.sessionId = authSessionId;
    req.user = toPublicUser(user);
    next();
  } catch (error) {
    // Only credential-invalidating authentication failures should destroy the
    // browser session. Policy/provider bugs and transient internal failures must
    // not turn a retryable request failure into an account-wide logout loop.
    if (
      source === "cookie"
      && error instanceof ApiError
      && ["INVALID_TOKEN", "UNAUTHENTICATED", "SESSION_REVOKED"].includes(error.code)
    ) clearAuthSessionCookie(res);
    next(error);
  }
}

export function requireRecentAuthentication(req: Request, _res: Response, next: NextFunction) {
  const age = Date.now() / 1000 - (req.auth?.authenticatedAt ?? 0);
  if (age < 0 || age > 15 * 60 || !Number.isFinite(age)) {
    next(new ApiError(403, "RECENT_LOGIN_REQUIRED", "Sign in again to perform this action. Your current session is still active."));
    return;
  }
  next();
}

export function requireRequestAuthScope(req: Request) {
  const authVersion = Number(req.auth?.authVersion);
  const workspaceGeneration = Number(req.auth?.workspaceGeneration);
  const sessionId = req.auth?.sessionId;
  if (
    !Number.isSafeInteger(authVersion)
    || authVersion < 1
    || !Number.isSafeInteger(workspaceGeneration)
    || workspaceGeneration < 1
    || !sessionId
  ) {
    throw new ApiError(401, "UNAUTHENTICATED", "Authentication context is missing");
  }
  return Object.freeze({ authVersion, workspaceGeneration, sessionId });
}

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  void authenticateRequest(req, res, next);
}

export function requireAuthAllowTotpIpBlock(req: Request, res: Response, next: NextFunction) {
  void authenticateRequest(req, res, next);
}
