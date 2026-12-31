import { randomInt } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { env } from "../config/env.js";
import { db, transaction, type DbValue } from "../lib/db.js";
import { createId } from "../lib/id.js";
import { dependencyMonitor, runtimeMonitor } from "../lib/dependency-monitor.js";
import {
  getAuthTokenLifetimeMs,
  hashPassword,
  needsPasswordRehash,
  normalizeAuthVersion,
  signAuthToken,
  verifyPassword
} from "../lib/auth.js";
import { disconnectAuthSessionCollaborators, disconnectUserCollaborators } from "../lib/collaboration-server.js";
import { ApiError } from "../lib/http.js";
import { clearMfaCeremonyBinding, getOrCreateMfaCeremonyBinding, setMfaCeremonyBinding } from "../lib/mfa-ceremony-cookie.js";
import { assertWorkspaceIconReference } from "../lib/custom-icons.js";
import { iconMutationValueSchema, normalizeIconValue } from "../lib/icon-value.js";
import { evaluatePasswordLogin } from "../lib/login-lockout.js";
import {
  assertPolicyAllowsCurrentLocation,
  countryLoginModes,
  defaultCountryBlockHistoryMonths,
  enforceCountryLoginPolicy,
  getCountryLoginPolicy,
  listCountryLoginBlocks,
  maxCountryBlockHistoryMonths,
  normalizeCountryLoginMode,
  resolveCountryLoginLocation
} from "../lib/country-login-policy.js";
import { normalizeIsoCountryCode } from "../lib/country-codes.js";
import {
  defaultLoginHistoryMonths,
  getClientIpAddress,
  listLoginAttempts,
  maxLoginHistoryMonths,
  recordLoginAttempt
} from "../lib/login-history.js";
import {
  defaultTotpIpBlockThreshold,
  getTotpIpBlockPolicy,
  listPermanentTotpIpBlocks,
  maxTotpIpBlockThreshold,
  minTotpIpBlockThreshold,
  normalizeTotpBlockIpAddress
} from "../lib/totp-ip-block.js";
import { toPublicUser } from "../lib/mappers.js";
import { clearAuthSessionCookie, setAuthSessionCookie } from "../lib/session-cookie.js";
import {
  assertCurrentAuthSession,
  assertCurrentAuthSessionBoundary,
  createAuthSession,
  extendAuthSession,
  listActiveAuthSessions,
  revokeAuthSession,
  type AuthSessionScope
} from "../lib/auth-sessions.js";
import {
  maxAvatarBytes,
  normalizeAvatarDataUrl,
  supportedProfileLanguages,
  supportedProfileThemes,
  supportedDefaultPageModes
} from "../lib/profile.js";
import {
  requireAuth,
  requireAuthAllowTotpIpBlock,
  requireJsonRequestBody,
  requireRecentAuthentication,
  requireRequestAuthScope,
  requireSameOriginBrowserRequest
} from "../middleware/auth.js";
import {
  accountReauthenticationRateLimit,
  clearPasswordLoginAccountLimit,
  loginLockoutRecoveryRateLimit,
  loginAccountRateLimit,
  loginIpRateLimit,
  navigationOrderRateLimit,
  registrationGlobalRateLimit,
  registrationRateLimit
} from "../middleware/auth-rate-limit.js";
import { getValidatedQuery, validate } from "../middleware/validate.js";
import { displayLabelSchema, newPasswordSchema, passwordInputSchema, requireUser, routeIdSchema, usernameSchema } from "../utils/schemas.js";
import type { UserRow } from "../types/domain.js";
import {
  consumeMfaStepUpIfRequired,
  createMfaLoginSession,
  getMfaMethods,
  mfaRouter,
  readMfaStepUpIfRequired,
  type MfaStepUpAction
} from "./mfa.routes.js";
import { passkeyLoginRouter } from "./passkey-login.routes.js";

export const authRouter = Router();

const dummyPasswordHash = hashPassword("brainvault-invalid-user-password");
const syntheticLoginUserId = "usr_auth_timing_padding";
const preferredLanguageSchema = z.enum(supportedProfileLanguages);
const profileThemeSchema = z.enum(supportedProfileThemes);
const defaultPageModeSchema = z.enum(supportedDefaultPageModes);

const registerSchema = z.object({
  username: usernameSchema,
  password: newPasswordSchema,
  name: displayLabelSchema(80).optional(),
  preferredLanguage: preferredLanguageSchema.optional()
}).strict();

const loginSchema = z.object({
  username: usernameSchema,
  password: passwordInputSchema(1)
}).strict();

const profileSchema = z
  .object({
    name: displayLabelSchema(80, 0).nullable().optional(),
    avatarData: z.string().max(Math.ceil((maxAvatarBytes * 4) / 3) + 128).nullable().optional(),
    preferredLanguage: preferredLanguageSchema.nullable().optional(),
    defaultCollectionIcon: iconMutationValueSchema.nullable().optional(),
    theme: profileThemeSchema.optional(),
    defaultPageMode: defaultPageModeSchema.optional()
  })
  .strict()
  .refine((value) => Object.values(value).some((item) => item !== undefined), {
    message: "At least one profile field is required"
  });

const authSessionParamsSchema = z.object({
  sessionId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
}).strict();

const loginHistoryQuerySchema = z.object({
  months: z.coerce.number().int().min(1).max(maxLoginHistoryMonths).default(defaultLoginHistoryMonths)
});

const countryBlockHistoryQuerySchema = z.object({
  months: z.coerce.number().int().min(1).max(maxCountryBlockHistoryMonths).default(defaultCountryBlockHistoryMonths)
});

const mfaStepUpTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

const totpIpBlockPolicySchema = z.object({
  currentPassword: passwordInputSchema(1),
  enabled: z.boolean(),
  maxAttempts: z.coerce.number().int().min(minTotpIpBlockThreshold).max(maxTotpIpBlockThreshold),
  stepUpToken: mfaStepUpTokenSchema.optional()
}).strict();

const totpIpBlockParamsSchema = z.object({
  ipAddress: z.string().trim().min(2).max(64)
    .transform((value) => normalizeTotpBlockIpAddress(value))
    .refine((value) => value !== "unknown", "Invalid IP address")
}).strict();

const totpIpUnblockSchema = z.object({
  currentPassword: passwordInputSchema(1),
  stepUpToken: mfaStepUpTokenSchema.optional()
}).strict();

const countryLoginPolicySchema = z
  .object({
    currentPassword: passwordInputSchema(1),
    mode: z.enum(countryLoginModes),
    stepUpToken: mfaStepUpTokenSchema.optional(),
    countries: z.array(
      z.string()
        .transform((value) => value.trim().toUpperCase())
        .refine((value) => Boolean(normalizeIsoCountryCode(value)), "Invalid ISO country code")
    ).max(249)
  })
  .strict()
  .superRefine((value, context) => {
    if (new Set(value.countries).size !== value.countries.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["countries"],
        message: "Country codes must be unique"
      });
    }
    if (value.mode !== "OFF" && value.countries.length === 0) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["countries"],
        message: "At least one country is required when the policy is enabled"
      });
    }
  });

const navigationPreferenceSchema = z.object({
  pageId: routeIdSchema,
  collapsed: z.boolean()
}).strict();

const navigationOrderMaxPageIds = 4_096;

const navigationOrderSchema = z.object({
  pageIds: z.array(z.string().min(1).max(64)).min(1).max(navigationOrderMaxPageIds)
}).strict().superRefine((value, context) => {
  if (new Set(value.pageIds).size !== value.pageIds.length) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["pageIds"],
      message: "Page ids must be unique"
    });
  }
});

const passwordSchema = z
  .object({
    currentPassword: passwordInputSchema(1),
    newPassword: newPasswordSchema,
    stepUpToken: mfaStepUpTokenSchema.optional()
  })
  .strict()
  .refine((value) => value.currentPassword !== value.newPassword, {
    path: ["newPassword"],
    message: "New password must differ from the current password"
  });

function requireRequestAuthVersion(req: { auth?: { authVersion: number } }) {
  const authVersion = Number(req.auth?.authVersion);
  if (!Number.isSafeInteger(authVersion) || authVersion < 1) {
    throw new ApiError(401, "UNAUTHENTICATED", "Authentication context is missing");
  }
  return authVersion;
}

function assertAuthenticationVersion(user: UserRow, expectedAuthVersion: number) {
  if (normalizeAuthVersion(user.auth_version) !== expectedAuthVersion) {
    throw new ApiError(401, "SESSION_REVOKED", "This authentication session is no longer valid");
  }
}

async function padRegistrationResponse(startedAt: number) {
  const targetDurationMs = 350 + randomInt(0, 76);
  const remainingMs = targetDurationMs - (Date.now() - startedAt);
  if (remainingMs > 0) await new Promise((resolve) => setTimeout(resolve, remainingMs));
}

async function padLoginResponse(startedAt: number) {
  const targetDurationMs = 500 + randomInt(0, 101);
  const remainingMs = targetDurationMs - (Date.now() - startedAt);
  if (remainingMs > 0) await new Promise((resolve) => setTimeout(resolve, remainingMs));
}

function isPreAuthLoginPolicyDenial(error: unknown) {
  return error instanceof ApiError
    && error.code === "COUNTRY_LOGIN_BLOCKED";
}

authRouter.post(
  "/register",
  requireSameOriginBrowserRequest,
  requireJsonRequestBody,
  registrationRateLimit,
  validate({ body: registerSchema }),
  registrationGlobalRateLimit,
  async (req, res, next) => {
    try {
      if (!env.REGISTRATION_ENABLED) {
        throw new ApiError(403, "REGISTRATION_DISABLED", "Account registration is disabled");
      }

      const startedAt = Date.now();
      const { username, password, name, preferredLanguage } = req.body as z.infer<typeof registerSchema>;
      // A uniform response is not enough if the submitted password can log in
      // immediately. New accounts remain pending until out-of-band operator
      // approval; a duplicate request never changes an existing account.
      const passwordHash = await hashPassword(password);
      const id = createId("usr");
      await db.execute(
        `INSERT IGNORE INTO users (id, username, name, preferred_language, password_hash, registration_approved)
         VALUES (?, ?, ?, ?, ?, 0)`,
        [id, username, name ?? null, preferredLanguage ?? null, passwordHash]
      );

      // Use the same status, response shape, and padded timing for new and existing usernames.
      await padRegistrationResponse(startedAt);
      res.setHeader("Cache-Control", "private, no-store");
      res.status(202).json({ ok: true });
    } catch (error) {
      next(error);
    }
  }
);

authRouter.post(
  "/login",
  requireSameOriginBrowserRequest,
  requireJsonRequestBody,
  loginIpRateLimit,
  loginAccountRateLimit,
  validate({ body: loginSchema }),
  async (req, res, next) => {
    try {
      const startedAt = Date.now();
      const { username, password } = req.body as z.infer<typeof loginSchema>;
      const sourceIp = getClientIpAddress(req);
      // Snapshot credentials without retaining a pooled connection or row lock
      // during bcrypt. Copy primitive values before the asynchronous compare.
      const account = await db.queryOne<UserRow>(
        "SELECT * FROM users WHERE username = ?", [username]
      );
      const snapshotId = account?.id;
      const snapshotHash = account?.password_hash;
      const snapshotVersion = normalizeAuthVersion(account?.auth_version);
      const snapshotApproved = Boolean(account) && Number(account?.registration_approved ?? 1) === 1;
      // Bound the GeoIP wait inside the padding budget and overlap it with
      // the single bcrypt comparison. Neither operation holds a row lock.
      const snapshotMode = account?.country_login_mode;
      const countryCheck = account && snapshotApproved && snapshotMode !== "OFF"
        ? enforceCountryLoginPolicy(account.id, snapshotMode, sourceIp, db, 250).then(
          () => true,
          (error: unknown) => {
            if (!isPreAuthLoginPolicyDenial(error)) throw error;
            return false;
          }
        )
        : true;
      const [countryAllowed, passwordMatches] = await Promise.all([
        countryCheck,
        verifyPassword(password, snapshotApproved ? snapshotHash! : await dummyPasswordHash)
      ]);
      if (!countryAllowed) {
        await padLoginResponse(startedAt);
        throw new ApiError(401, "INVALID_CREDENTIALS", "Invalid ID or password");
      }
      const result = await transaction(async (client) => {
        const lockedUser = await client.queryOne<UserRow>(
          "SELECT * FROM users WHERE username = ? FOR UPDATE",
          [username]
        );
        // Fail closed on deletion/recreation, credential rotation, revocation,
        // or approval changes during hashing. Do not charge a changed account
        // a failed-password attempt based on its obsolete credential snapshot.
        const approved = Boolean(lockedUser) && snapshotApproved
          && lockedUser!.id === snapshotId
          && lockedUser!.password_hash === snapshotHash
          && lockedUser!.country_login_mode === snapshotMode
          && normalizeAuthVersion(lockedUser!.auth_version) === snapshotVersion
          && Number(lockedUser!.registration_approved ?? 1) === 1;
        const workingUserId = approved ? lockedUser!.id : syntheticLoginUserId;
        const decision = await evaluatePasswordLogin(client, workingUserId, approved && passwordMatches);
        if (decision !== "ALLOWED") {
          await recordLoginAttempt(workingUserId, sourceIp, decision === "LOCKED" ? "LOCKED" : "FAILURE", client);
        }
        return { user: lockedUser, decision };
      });
      const user = result.user;
      const passwordDecision = result.decision;

      if (!user || passwordDecision !== "ALLOWED") {
        await padLoginResponse(startedAt);
        throw new ApiError(401, "INVALID_CREDENTIALS", "Invalid ID or password");
      }

      const passwordChangeRecommended = !newPasswordSchema.safeParse(password).success;
      if (needsPasswordRehash(user.password_hash)) {
        // Upgrade the verified credential without holding a lock during bcrypt
        // or overwriting a concurrent password reset. Never lower a higher cost.
        const upgradedHash = await hashPassword(password);
        const upgrade = await db.execute(
          `UPDATE users SET password_hash = ?
           WHERE id = ? AND auth_version = ? AND BINARY password_hash = ?`,
          [upgradedHash, user.id, snapshotVersion, snapshotHash!]
        );
        if (Number(upgrade.affectedRows) !== 1) {
          await padLoginResponse(startedAt);
          throw new ApiError(401, "INVALID_CREDENTIALS", "Invalid ID or password");
        }
      }

      const methods = await getMfaMethods(user.id).catch(async (error) => {
        await padLoginResponse(startedAt);
        throw error;
      });
      if (methods.totp || methods.passkey) {
        const mfaBinding = getOrCreateMfaCeremonyBinding(req);
        const mfaToken = await createMfaLoginSession(
          user.id,
          sourceIp,
          mfaBinding,
          normalizeAuthVersion(user.auth_version)
        ).catch(async (error) => {
          await padLoginResponse(startedAt);
          throw error;
        });
        setMfaCeremonyBinding(res, mfaBinding);
        res.locals.authenticationPending = true;
        clearAuthSessionCookie(res);
        await padLoginResponse(startedAt);
        res.setHeader("Cache-Control", "private, no-store");
        res.json({
          mfaRequired: true,
          passwordChangeRecommended,
          mfaToken,
          methods,
          expiresInSeconds: 300
        });
        return;
      }

      const token = await createAuthSession(req, user);
      await recordLoginAttempt(user.id, sourceIp, "SUCCESS");
      await padLoginResponse(startedAt);
      clearMfaCeremonyBinding(res);
      setAuthSessionCookie(res, token);
      res.setHeader("Cache-Control", "private, no-store");
      res.json({ user: toPublicUser(user), passwordChangeRecommended });
    } catch (error) {
      next(error);
    }
  }
);

authRouter.post("/logout", requireAuth, async (req, res, next) => {
  try {
    const user = requireUser(req.user);
    const authScope = requireRequestAuthScope(req);
    await transaction(async (client) => {
      await assertCurrentAuthSession(user.id, authScope, client);
      await revokeAuthSession(user.id, authScope.sessionId, authScope.authVersion, client);
    });
    disconnectAuthSessionCollaborators(user.id, authScope.sessionId, "User logged out");
    clearAuthSessionCookie(res);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

authRouter.post("/logout-all", requireAuth, requireRecentAuthentication, async (req, res, next) => {
  try {
    const currentUser = requireUser(req.user);
    const authScope = requireRequestAuthScope(req);
    const expectedAuthVersion = authScope.authVersion;
    const revokedUser = await transaction(async (client) => {
      await assertCurrentAuthSession(currentUser.id, authScope, client);
      const user = await client.queryOne<UserRow>("SELECT * FROM users WHERE id = ? FOR UPDATE", [currentUser.id]);
      if (!user) throw new ApiError(401, "UNAUTHENTICATED", "User no longer exists");
      assertAuthenticationVersion(user, expectedAuthVersion);

      const authVersion = normalizeAuthVersion(user.auth_version) + 1;
      await client.execute("UPDATE users SET auth_version = ? WHERE id = ?", [authVersion, user.id]);
      await client.execute("DELETE FROM mfa_login_sessions WHERE user_id = ?", [user.id]);
      await client.execute("DELETE FROM webauthn_challenges WHERE user_id = ?", [user.id]);
      await client.execute("DELETE FROM mfa_totp_setups WHERE user_id = ?", [user.id]);
      return { ...user, auth_version: authVersion };
    });

    disconnectUserCollaborators(revokedUser.id, "User logged out");
    clearAuthSessionCookie(res);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

authRouter.post(
  "/login-lockout/reset",
  requireAuth,
  requireJsonRequestBody,
  loginLockoutRecoveryRateLimit,
  async (req, res, next) => {
    try {
      if (typeof req.body !== "object" || req.body === null || Array.isArray(req.body)) {
        throw new ApiError(400, "VALIDATION_ERROR", "Expected a JSON object body");
      }
      if (req.auth !== undefined) {
        const authAgeSeconds = Date.now() / 1000 - (req.auth.authenticatedAt ?? 0);
        if (!Number.isFinite(authAgeSeconds) || authAgeSeconds < 0 || authAgeSeconds > 15 * 60) {
          throw new ApiError(
            403,
            "RECENT_LOGIN_REQUIRED",
            "Sign in again to perform this action. Your current session is still active."
          );
        }
      }
      const currentUser = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const username = await transaction(async (client) => {
        await assertCurrentAuthSession(currentUser.id, authScope, client);
        const user = await client.queryOne<UserRow>(
          "SELECT * FROM users WHERE id = ? FOR UPDATE", [currentUser.id]
        );
        if (!user) throw new ApiError(401, "UNAUTHENTICATED", "User no longer exists");
        assertAuthenticationVersion(user, authScope.authVersion);
        await client.execute(
          `UPDATE users
           SET failed_login_attempts = 0, last_failed_login_at = NULL, login_locked_until = NULL
           WHERE id = ?`, [user.id]
        );
        return user.username;
      });
      await clearPasswordLoginAccountLimit(username);
      res.status(204).end();
    } catch (error) { next(error); }
  }
);

authRouter.get("/me", requireAuth, async (req, res) => {
  const user = requireUser(req.user);
  res.setHeader("Cache-Control", "private, no-store");
  res.json({ user });
});

authRouter.get("/dependency-status", requireAuth, (_req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const packages = dependencyMonitor.getStatus();
  const runtime = runtimeMonitor.getStatus();
  // Keep details in operator logs. A retained warning takes precedence over
  // an incomplete check, which must never be reported as a clean result.
  const warning = packages.fixable > 0 || packages.unpatched > 0 || runtime.updateVersion !== null;
  const incomplete = packages.failed || runtime.failed || packages.checkedAt === null || runtime.checkedAt === null;
  res.json({ needsAttention: warning ? true : incomplete ? null : false });
});

authRouter.get("/navigation-preferences", requireAuth, async (req, res, next) => {
  try {
    const currentUser = requireUser(req.user);
    const { collapsedRows, orderRows } = await transaction(async (client) => {
      // A collapsed preference can outlive a sharing grant. Filter both halves
      // of the navigation response through current page access in one repeatable-
      // read snapshot so revocation/restore cannot disclose a stale page id or
      // combine preference rows from different workspace generations.
      const collapsedRows = await client.query<{ page_id: string }>(
        `SELECT np.page_id
         FROM user_navigation_collapsed_pages np
         INNER JOIN pages p ON p.id = np.page_id
         WHERE np.user_id = ?
           AND (p.owner_id = ? OR EXISTS (
             SELECT 1 FROM page_collection_memberships pcm
             INNER JOIN collection_shares cs ON cs.collection_id = pcm.collection_id
             WHERE pcm.page_id = p.id AND cs.user_id = ?
           ) OR EXISTS (
             SELECT 1 FROM page_shares ps
             WHERE ps.page_id = p.id AND ps.user_id = ? AND ps.permission = 'EDIT'
              AND NOT EXISTS (
                SELECT 1 FROM page_collection_memberships override_pcm
                INNER JOIN collection_shares override_cs
                  ON override_cs.collection_id = override_pcm.collection_id
                 AND override_cs.user_id = ps.user_id
                WHERE override_pcm.page_id = p.id
              )
           ))
         ORDER BY np.page_id`,
        [currentUser.id, currentUser.id, currentUser.id, currentUser.id]
      );
      const orderRows = await client.query<{ page_id: string; sort_order: number }>(
        `SELECT no.page_id, no.sort_order
         FROM user_navigation_page_order no
         INNER JOIN pages p ON p.id = no.page_id
         WHERE no.user_id = ?
           AND (p.owner_id = ? OR EXISTS (
             SELECT 1 FROM page_collection_memberships pcm
             INNER JOIN collection_shares cs ON cs.collection_id = pcm.collection_id
             WHERE pcm.page_id = p.id AND cs.user_id = ?
           ) OR EXISTS (
             SELECT 1 FROM page_shares ps
             WHERE ps.page_id = p.id AND ps.user_id = ? AND ps.permission = 'EDIT'
              AND NOT EXISTS (
                SELECT 1 FROM page_collection_memberships override_pcm
                INNER JOIN collection_shares override_cs
                  ON override_cs.collection_id = override_pcm.collection_id
                 AND override_cs.user_id = ps.user_id
                WHERE override_pcm.page_id = p.id
              )
           ))
         ORDER BY no.sort_order ASC, no.page_id ASC`,
        [currentUser.id, currentUser.id, currentUser.id, currentUser.id]
      );
      return { collapsedRows, orderRows };
    });
    res.setHeader("Cache-Control", "private, no-store");
    res.json({
      collapsedPageIds: collapsedRows.map((row) => row.page_id),
      navigationPageOrder: orderRows.map((row) => ({ pageId: row.page_id, sortOrder: Number(row.sort_order) }))
    });
  } catch (error) {
    next(error);
  }
});

authRouter.patch(
  "/navigation-preferences",
  requireAuth,
  validate({ body: navigationPreferenceSchema }),
  async (req, res, next) => {
    try {
      const currentUser = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const { pageId, collapsed } = req.body as z.infer<typeof navigationPreferenceSchema>;
      await transaction(async (client) => {
        // Backup/restore uses the same per-user row lock. Serializing preference
        // mutations with that lock prevents a collapse/expand write from landing
        // between the backup snapshot and its archived navigation state.
        const lockedUser = await client.queryOne<{ id: string }>(
          "SELECT id FROM users WHERE id = ? FOR UPDATE",
          [currentUser.id]
        );
        if (!lockedUser) throw new ApiError(404, "NOT_FOUND", "User not found");
        await assertCurrentAuthSessionBoundary(currentUser.id, authScope, client);

        const page = await client.queryOne<{ id: string }>(
          `SELECT p.id
           FROM pages p
           WHERE p.id = ? AND (p.owner_id = ? OR EXISTS (
             SELECT 1 FROM page_collection_memberships pcm
             INNER JOIN collection_shares cs ON cs.collection_id = pcm.collection_id
             WHERE pcm.page_id = p.id AND cs.user_id = ?
           ) OR EXISTS (
             SELECT 1 FROM page_shares ps
             WHERE ps.page_id = p.id AND ps.user_id = ? AND ps.permission = 'EDIT'
              AND NOT EXISTS (
                SELECT 1 FROM page_collection_memberships override_pcm
                INNER JOIN collection_shares override_cs
                  ON override_cs.collection_id = override_pcm.collection_id
                 AND override_cs.user_id = ps.user_id
                WHERE override_pcm.page_id = p.id
              )
           ))
           LIMIT 1`,
          [pageId, currentUser.id, currentUser.id, currentUser.id]
        );
        if (page?.id !== pageId) throw new ApiError(404, "NOT_FOUND", "Page not found");

        if (collapsed) {
          await client.execute(
            `INSERT IGNORE INTO user_navigation_collapsed_pages (user_id, page_id)
             VALUES (?, ?)`,
            [currentUser.id, pageId]
          );
        } else {
          await client.execute(
            "DELETE FROM user_navigation_collapsed_pages WHERE user_id = ? AND page_id = ?",
            [currentUser.id, pageId]
          );
        }
      });

      res.setHeader("Cache-Control", "private, no-store");
      res.json({ pageId, collapsed });
    } catch (error) {
      next(error);
    }
  }
);


authRouter.patch(
  "/navigation-order",
  requireAuth,
  navigationOrderRateLimit,
  validate({ body: navigationOrderSchema }),
  async (req, res, next) => {
    try {
      const currentUser = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const { pageIds } = req.body as z.infer<typeof navigationOrderSchema>;
      await transaction(async (client) => {
        // Serialize navigation mutations with backup/restore snapshots. The order
        // table is preference-only and never updates page or block content rows.
        const lockedUser = await client.queryOne<{ id: string }>(
          "SELECT id FROM users WHERE id = ? FOR UPDATE",
          [currentUser.id]
        );
        if (!lockedUser) throw new ApiError(404, "NOT_FOUND", "User not found");
        await assertCurrentAuthSessionBoundary(currentUser.id, authScope, client);

        // Validate only the sibling ids supplied by this bounded request. Scanning
        // every accessible page here made one drag operation grow with the entire
        // workspace even though only these ids can be persisted by this request.
        const accessiblePlaceholders = pageIds.map(() => "?").join(", ");
        const accessibleRows = await client.query<{ id: string }>(
          `SELECT p.id
           FROM pages p
           WHERE p.id IN (${accessiblePlaceholders})
             AND p.is_archived = 0
             AND (p.owner_id = ? OR EXISTS (
               SELECT 1 FROM page_collection_memberships pcm
               INNER JOIN collection_shares cs ON cs.collection_id = pcm.collection_id
               WHERE pcm.page_id = p.id AND cs.user_id = ?
             ) OR EXISTS (
               SELECT 1 FROM page_shares ps
               WHERE ps.page_id = p.id AND ps.user_id = ? AND ps.permission = 'EDIT'
              AND NOT EXISTS (
                SELECT 1 FROM page_collection_memberships override_pcm
                INNER JOIN collection_shares override_cs
                  ON override_cs.collection_id = override_pcm.collection_id
                 AND override_cs.user_id = ps.user_id
                WHERE override_pcm.page_id = p.id
              )
             ))`,
          [...pageIds, currentUser.id, currentUser.id, currentUser.id]
        );
        const accessibleIds = new Set(accessibleRows.map((row) => row.id));
        if (pageIds.some((pageId) => !accessibleIds.has(pageId))) {
          throw new ApiError(404, "NOT_FOUND", "Page not found");
        }

        const values = pageIds.map(() => "(?, ?, ?)").join(", ");
        const params: DbValue[] = [];
        pageIds.forEach((pageId, index) => {
          params.push(currentUser.id, pageId, index);
        });
        await client.execute(
          `INSERT INTO user_navigation_page_order (user_id, page_id, sort_order)
           VALUES ${values}
           ON DUPLICATE KEY UPDATE sort_order = VALUES(sort_order), updated_at = CURRENT_TIMESTAMP(3)`,
          params
        );
      });

      res.setHeader("Cache-Control", "private, no-store");
      res.json({ pageIds });
    } catch (error) {
      next(error);
    }
  }
);

// Extends the signed-in session in place: same session id (so the device list
// and per-session revocation keep working), a fresh expiry, and a new cookie.
// The browser calls it when the person is active near expiry or chooses to
// stay signed in from the expiry warning.
authRouter.post("/session/extend", requireAuth, async (req, res, next) => {
  try {
    const currentUser = requireUser(req.user);
    const authScope = requireRequestAuthScope(req);
    const currentExpiresAt = req.auth?.tokenExpiresAt;
    if (req.auth?.credentialSource !== "cookie" || !currentExpiresAt) {
      throw new ApiError(400, "SESSION_EXTENSION_UNSUPPORTED", "Only browser sessions can be extended");
    }
    const expiresAt = await transaction(async (client) => {
      await assertCurrentAuthSession(currentUser.id, authScope, client);
      return extendAuthSession(
        currentUser.id,
        authScope.sessionId,
        currentExpiresAt,
        getAuthTokenLifetimeMs(),
        client
      );
    });

    res.setHeader("Cache-Control", "private, no-store");
    if (!expiresAt) {
      res.json({ extended: false, expiresAt: currentExpiresAt.toISOString() });
      return;
    }
    const token = signAuthToken(
      { sub: currentUser.id, username: currentUser.username, authVersion: authScope.authVersion, sessionId: authScope.sessionId,
        authenticatedAt: req.auth?.authenticatedAt ?? 0 },
      { expiresAt }
    );
    setAuthSessionCookie(res, token);
    res.setHeader("X-BrainVault-Session-Expires", expiresAt.toISOString());
    res.json({ extended: true, expiresAt: expiresAt.toISOString() });
  } catch (error) {
    next(error);
  }
});

authRouter.get("/sessions", requireAuth, async (req, res, next) => {
  try {
    const user = requireUser(req.user);
    const authVersion = requireRequestAuthVersion(req);
    const result = await listActiveAuthSessions(user.id, authVersion, req.auth?.sessionId ?? null);
    res.setHeader("Cache-Control", "private, no-store");
    res.json(result);
  } catch (error) {
    next(error);
  }
});

authRouter.delete("/sessions/:sessionId", requireAuth, validate({ params: authSessionParamsSchema }), (req, res, next) => {
  if (req.auth?.sessionId && req.params.sessionId === req.auth.sessionId) {
    next();
    return;
  }
  requireRecentAuthentication(req, res, next);
}, async (req, res, next) => {
  try {
    const user = requireUser(req.user);
    const authScope = requireRequestAuthScope(req);
    const sessionId = await transaction(async (client) => {
      await assertCurrentAuthSession(user.id, authScope, client);
      return revokeAuthSession(user.id, req.params.sessionId, authScope.authVersion, client);
    });
    const currentSession = Boolean(req.auth?.sessionId && req.auth.sessionId === sessionId);

    disconnectAuthSessionCollaborators(user.id, sessionId, "Authentication session was revoked");
    if (currentSession) clearAuthSessionCookie(res);
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ ok: true, currentSession });
  } catch (error) {
    next(error);
  }
});

authRouter.get(
  "/login-history",
  requireAuth,
  validate({ query: loginHistoryQuerySchema }),
  async (req, res, next) => {
    try {
      const user = requireUser(req.user);
      const { months } = getValidatedQuery<z.infer<typeof loginHistoryQuerySchema>>(req);
      const history = await listLoginAttempts(user.id, months);
      res.setHeader("Cache-Control", "private, no-store");
      res.json(history);
    } catch (error) {
      next(error);
    }
  }
);

authRouter.get(
  "/block-history",
  requireAuth,
  validate({ query: countryBlockHistoryQuerySchema }),
  async (req, res, next) => {
    try {
      const user = requireUser(req.user);
      const { months } = getValidatedQuery<z.infer<typeof countryBlockHistoryQuerySchema>>(req);
      const history = await listCountryLoginBlocks(user.id, months);
      res.setHeader("Cache-Control", "private, no-store");
      res.json(history);
    } catch (error) {
      next(error);
    }
  }
);

authRouter.get("/totp-ip-block-policy", requireAuth, async (req, res, next) => {
  try {
    const currentUser = requireUser(req.user);
    const policy = await getTotpIpBlockPolicy(currentUser.id);
    res.setHeader("Cache-Control", "private, no-store");
    res.json({
      enabled: policy.enabled,
      maxAttempts: policy.maxAttempts,
      defaultMaxAttempts: defaultTotpIpBlockThreshold,
      minAttempts: minTotpIpBlockThreshold,
      maxAllowedAttempts: maxTotpIpBlockThreshold,
      currentIp: getClientIpAddress(req)
    });
  } catch (error) {
    next(error);
  }
});

async function precheckReauthenticationPassword(
  userId: string,
  currentPassword: string,
  authScope: AuthSessionScope,
  stepUpToken: string | undefined,
  action: MfaStepUpAction,
  resourceId: string | null = null
) {
  const user = await db.queryOne<UserRow>("SELECT * FROM users WHERE id = ?", [userId]);
  if (!user) throw new ApiError(401, "UNAUTHENTICATED", "User no longer exists");
  await readMfaStepUpIfRequired(db, userId, authScope, stepUpToken, action, resourceId);
  const matches = await verifyPassword(currentPassword, user.password_hash);
  return { snapshotHash: user.password_hash, matches };
}

authRouter.put(
  "/totp-ip-block-policy",
  requireAuth,
  accountReauthenticationRateLimit,
  loginLockoutRecoveryRateLimit,
  validate({ body: totpIpBlockPolicySchema }),
  async (req, res, next) => {
    try {
      const currentUser = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const expectedAuthVersion = authScope.authVersion;
      const { currentPassword, enabled, maxAttempts, stepUpToken } = req.body as z.infer<typeof totpIpBlockPolicySchema>;
      const precheck = await precheckReauthenticationPassword(
        currentUser.id, currentPassword, authScope, stepUpToken, "totp-ip-policy"
      );

      const outcome = await transaction(async (client) => {
        await assertCurrentAuthSession(currentUser.id, authScope, client);
        const user = await client.queryOne<UserRow>(
          "SELECT * FROM users WHERE id = ? FOR UPDATE",
          [currentUser.id]
        );
        if (!user) throw new ApiError(401, "UNAUTHENTICATED", "User no longer exists");
        assertAuthenticationVersion(user, expectedAuthVersion);
        await consumeMfaStepUpIfRequired(client, user.id, authScope, stepUpToken, "totp-ip-policy");
        const passwordMatches = user.password_hash === precheck.snapshotHash && precheck.matches;
        const loginDecision = await evaluatePasswordLogin(client, user.id, passwordMatches);
        if (loginDecision !== "ALLOWED" || !passwordMatches) {
          await recordLoginAttempt(user.id, getClientIpAddress(req), loginDecision === "LOCKED" ? "LOCKED" : "FAILURE", client);
        }
        if (loginDecision === "LOCKED") {
          return {
            ok: false as const,
            error: new ApiError(429, "ACCOUNT_TEMPORARILY_LOCKED", "Too many incorrect password attempts. Try again later.")
          };
        }
        if (!passwordMatches || loginDecision !== "ALLOWED") {
          return {
            ok: false as const,
            error: new ApiError(400, "CURRENT_PASSWORD_INCORRECT", "Current password is incorrect")
          };
        }

        const authVersion = normalizeAuthVersion(user.auth_version) + 1;
        await client.execute(
          `UPDATE users
           SET totp_ip_block_enabled = ?, totp_ip_block_threshold = ?, auth_version = ?
           WHERE id = ?`,
          [enabled ? 1 : 0, maxAttempts, authVersion, user.id]
        );
        // Changing the policy begins a fresh failure counter, but deliberately
        // does not remove active IP blocks. Those require explicit
        // manual unblocking from the separate blocked-IP list.
        await client.execute("DELETE FROM user_totp_ip_failures WHERE user_id = ?", [user.id]);
        await client.execute("DELETE FROM mfa_login_sessions WHERE user_id = ?", [user.id]);
        await client.execute("DELETE FROM webauthn_challenges WHERE user_id = ?", [user.id]);
        await client.execute("DELETE FROM mfa_totp_setups WHERE user_id = ?", [user.id]);
        await client.execute("DELETE FROM mfa_step_up_sessions WHERE user_id = ?", [user.id]);
        const token = await createAuthSession(req, { ...user, auth_version: authVersion }, client);
        return { ok: true as const, userId: user.id, token };
      });
      if (!outcome.ok) throw outcome.error;

      disconnectUserCollaborators(outcome.userId, "TOTP IP blocking policy changed");
      setAuthSessionCookie(res, outcome.token);
      res.setHeader("Cache-Control", "private, no-store");
      res.json({
        enabled,
        maxAttempts,
        defaultMaxAttempts: defaultTotpIpBlockThreshold,
        minAttempts: minTotpIpBlockThreshold,
        maxAllowedAttempts: maxTotpIpBlockThreshold,
        currentIp: getClientIpAddress(req)
      });
    } catch (error) {
      next(error);
    }
  }
);

authRouter.get("/totp-ip-blocks", requireAuth, async (req, res, next) => {
  try {
    const currentUser = requireUser(req.user);
    const result = await listPermanentTotpIpBlocks(currentUser.id);
    res.setHeader("Cache-Control", "private, no-store");
    res.json(result);
  } catch (error) {
    next(error);
  }
});

authRouter.delete(
  "/totp-ip-blocks/:ipAddress",
  requireAuthAllowTotpIpBlock,
  accountReauthenticationRateLimit,
  loginLockoutRecoveryRateLimit,
  validate({ params: totpIpBlockParamsSchema, body: totpIpUnblockSchema }),
  async (req, res, next) => {
    try {
      const currentUser = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const expectedAuthVersion = authScope.authVersion;
      const { ipAddress } = req.params as z.infer<typeof totpIpBlockParamsSchema>;
      const { currentPassword, stepUpToken } = req.body as z.infer<typeof totpIpUnblockSchema>;
      const precheck = await precheckReauthenticationPassword(
        currentUser.id, currentPassword, authScope, stepUpToken, "totp-ip-unblock", ipAddress
      );

      const outcome = await transaction(async (client) => {
        await assertCurrentAuthSession(currentUser.id, authScope, client);
        const user = await client.queryOne<UserRow>(
          "SELECT * FROM users WHERE id = ? FOR UPDATE",
          [currentUser.id]
        );
        if (!user) throw new ApiError(401, "UNAUTHENTICATED", "User no longer exists");
        assertAuthenticationVersion(user, expectedAuthVersion);
        await consumeMfaStepUpIfRequired(client, user.id, authScope, stepUpToken, "totp-ip-unblock", ipAddress);
        const passwordMatches = user.password_hash === precheck.snapshotHash && precheck.matches;
        const loginDecision = await evaluatePasswordLogin(client, user.id, passwordMatches);
        if (loginDecision !== "ALLOWED" || !passwordMatches) {
          await recordLoginAttempt(user.id, getClientIpAddress(req), loginDecision === "LOCKED" ? "LOCKED" : "FAILURE", client);
        }
        if (loginDecision === "LOCKED") {
          return {
            ok: false as const,
            error: new ApiError(429, "ACCOUNT_TEMPORARILY_LOCKED", "Too many incorrect password attempts. Try again later.")
          };
        }
        if (!passwordMatches || loginDecision !== "ALLOWED") {
          return {
            ok: false as const,
            error: new ApiError(400, "CURRENT_PASSWORD_INCORRECT", "Current password is incorrect")
          };
        }

        const deleted = await client.execute<{ affectedRows: number }>(
          "DELETE FROM user_totp_ip_blocks WHERE user_id = ? AND ip_address = ?",
          [user.id, ipAddress]
        );
        if (Number(deleted.affectedRows) !== 1) {
          throw new ApiError(404, "TOTP_IP_BLOCK_NOT_FOUND", "TOTP IP block not found");
        }
        await client.execute(
          "DELETE FROM user_totp_ip_failures WHERE user_id = ? AND ip_address = ?",
          [user.id, ipAddress]
        );
        return { ok: true as const };
      });
      if (!outcome.ok) throw outcome.error;

      res.setHeader("Cache-Control", "private, no-store");
      res.json({ ok: true, ipAddress });
    } catch (error) {
      next(error);
    }
  }
);

authRouter.get("/country-login-policy", requireAuth, async (req, res, next) => {
  try {
    const currentUser = requireUser(req.user);
    const row = await db.queryOne<{ country_login_mode: unknown }>(
      "SELECT country_login_mode FROM users WHERE id = ?",
      [currentUser.id]
    );
    if (!row) throw new ApiError(404, "NOT_FOUND", "User not found");

    const policy = await getCountryLoginPolicy(currentUser.id, row.country_login_mode);
    const ipAddress = getClientIpAddress(req);
    const location = policy.mode === "OFF"
      ? { ipAddress, countryCode: null }
      : await resolveCountryLoginLocation(ipAddress);
    res.setHeader("Cache-Control", "private, no-store");
    res.json({
      mode: policy.mode,
      countries: policy.countries,
      currentIp: location.ipAddress || "unknown",
      currentCountryCode: location.countryCode
    });
  } catch (error) {
    next(error);
  }
});

authRouter.put(
  "/country-login-policy",
  requireAuth,
  accountReauthenticationRateLimit,
  loginLockoutRecoveryRateLimit,
  validate({ body: countryLoginPolicySchema }),
  async (req, res, next) => {
    try {
      const currentUser = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const expectedAuthVersion = authScope.authVersion;
      const { currentPassword, mode: rawMode, countries: rawCountries, stepUpToken } =
        req.body as z.infer<typeof countryLoginPolicySchema>;
      const mode = normalizeCountryLoginMode(rawMode);
      const countries = [...new Set(
        rawCountries
          .map((country) => normalizeIsoCountryCode(country))
          .filter((country): country is NonNullable<ReturnType<typeof normalizeIsoCountryCode>> => Boolean(country))
      )].sort();
      const sourceIp = getClientIpAddress(req);
      const precheck = await precheckReauthenticationPassword(
        currentUser.id, currentPassword, authScope, stepUpToken, "country-policy"
      );
      const location = mode === "OFF"
        ? { ipAddress: sourceIp, countryCode: null, resolved: false }
        : await assertPolicyAllowsCurrentLocation(mode, countries, sourceIp);

      const outcome = await transaction(async (client) => {
        await assertCurrentAuthSession(currentUser.id, authScope, client);
        const user = await client.queryOne<UserRow>(
          "SELECT * FROM users WHERE id = ? FOR UPDATE",
          [currentUser.id]
        );
        if (!user) throw new ApiError(401, "UNAUTHENTICATED", "User no longer exists");
        assertAuthenticationVersion(user, expectedAuthVersion);
        await consumeMfaStepUpIfRequired(client, user.id, authScope, stepUpToken, "country-policy");
        const passwordMatches = user.password_hash === precheck.snapshotHash && precheck.matches;
        const loginDecision = await evaluatePasswordLogin(client, user.id, passwordMatches);
        if (loginDecision !== "ALLOWED" || !passwordMatches) {
          await recordLoginAttempt(user.id, getClientIpAddress(req), loginDecision === "LOCKED" ? "LOCKED" : "FAILURE", client);
        }
        if (loginDecision === "LOCKED") {
          return {
            ok: false as const,
            error: new ApiError(429, "ACCOUNT_TEMPORARILY_LOCKED", "Too many incorrect password attempts. Try again later.")
          };
        }
        if (!passwordMatches || loginDecision !== "ALLOWED") {
          return {
            ok: false as const,
            error: new ApiError(400, "CURRENT_PASSWORD_INCORRECT", "Current password is incorrect")
          };
        }

        const authVersion = normalizeAuthVersion(user.auth_version) + 1;
        await client.execute(
          "UPDATE users SET country_login_mode = ?, auth_version = ? WHERE id = ?",
          [mode, authVersion, user.id]
        );
        await client.execute("DELETE FROM user_country_login_countries WHERE user_id = ?", [user.id]);
        for (const countryCode of countries) {
          await client.execute(
            `INSERT INTO user_country_login_countries (user_id, country_code)
             VALUES (?, ?)`,
            [user.id, countryCode]
          );
        }
        await client.execute("DELETE FROM mfa_login_sessions WHERE user_id = ?", [user.id]);
        await client.execute("DELETE FROM webauthn_challenges WHERE user_id = ?", [user.id]);
        await client.execute("DELETE FROM mfa_totp_setups WHERE user_id = ?", [user.id]);
        await client.execute("DELETE FROM mfa_step_up_sessions WHERE user_id = ?", [user.id]);
        const token = await createAuthSession(req, { ...user, auth_version: authVersion }, client);
        return { ok: true as const, userId: user.id, token };
      });
      if (!outcome.ok) throw outcome.error;

      disconnectUserCollaborators(outcome.userId, "Country login access policy changed");
      setAuthSessionCookie(res, outcome.token);
      res.setHeader("Cache-Control", "private, no-store");
      res.json({
        mode,
        countries,
        currentIp: location.ipAddress || sourceIp || "unknown",
        currentCountryCode: location.countryCode
      });
    } catch (error) {
      next(error);
    }
  }
);

authRouter.patch("/profile", requireAuth, validate({ body: profileSchema }), (req, res, next) => {
  const body = req.body as z.infer<typeof profileSchema>;
  if (body.name !== undefined || body.avatarData !== undefined) {
    return requireRecentAuthentication(req, res, next);
  }
  next();
}, async (req, res, next) => {
  try {
    const currentUser = requireUser(req.user);
    const authScope = requireRequestAuthScope(req);
    const body = req.body as z.infer<typeof profileSchema>;
    const fields: string[] = [];
    const values: DbValue[] = [];

    if (body.name !== undefined) {
      fields.push("name = ?");
      values.push(body.name || null);
    }
    if (body.avatarData !== undefined) {
      fields.push("avatar_data = ?");
      values.push(normalizeAvatarDataUrl(body.avatarData));
    }
    if (body.preferredLanguage !== undefined) {
      fields.push("preferred_language = ?");
      values.push(body.preferredLanguage);
    }
    if (body.defaultCollectionIcon !== undefined) {
      fields.push("default_collection_icon = ?");
      values.push(normalizeIconValue(body.defaultCollectionIcon));
    }
    if (body.theme !== undefined) {
      fields.push("theme = ?");
      values.push(body.theme);
    }
    if (body.defaultPageMode !== undefined) {
      fields.push("default_page_mode = ?");
      values.push(body.defaultPageMode);
    }

    const user = await transaction(async (client) => {
      await assertCurrentAuthSessionBoundary(currentUser.id, authScope, client);
      await assertWorkspaceIconReference(body.defaultCollectionIcon, currentUser.id, currentUser.id, client);
      await client.execute(`UPDATE users SET ${fields.join(", ")} WHERE id = ?`, [...values, currentUser.id]);
      const updatedUser = await client.queryOne<UserRow>("SELECT * FROM users WHERE id = ?", [currentUser.id]);
      if (!updatedUser) throw new ApiError(404, "NOT_FOUND", "User not found");
      return updatedUser;
    });

    res.json({ user: toPublicUser(user) });
  } catch (error) {
    next(error);
  }
});

authRouter.post(
  "/password",
  requireAuth,
  accountReauthenticationRateLimit,
  loginLockoutRecoveryRateLimit,
  validate({ body: passwordSchema }),
  async (req, res, next) => {
    try {
      const currentUser = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const expectedAuthVersion = authScope.authVersion;
      const { currentPassword, newPassword, stepUpToken } = req.body as z.infer<typeof passwordSchema>;
      const precheck = await precheckReauthenticationPassword(
        currentUser.id, currentPassword, authScope, stepUpToken, "password-change"
      );
      const sameAsCurrent = precheck.matches
        ? await verifyPassword(newPassword, precheck.snapshotHash)
        : false;
      const passwordHash = precheck.matches && !sameAsCurrent
        ? await hashPassword(newPassword)
        : null;
      const outcome = await transaction(async (client) => {
        await assertCurrentAuthSession(currentUser.id, authScope, client);
        const user = await client.queryOne<UserRow>(
          "SELECT * FROM users WHERE id = ? FOR UPDATE",
          [currentUser.id]
        );
        if (!user) throw new ApiError(401, "UNAUTHENTICATED", "User no longer exists");
        assertAuthenticationVersion(user, expectedAuthVersion);
        await consumeMfaStepUpIfRequired(client, user.id, authScope, stepUpToken, "password-change");
        const passwordMatches = user.password_hash === precheck.snapshotHash && precheck.matches;
        const loginDecision = await evaluatePasswordLogin(client, user.id, passwordMatches);
        if (loginDecision !== "ALLOWED" || !passwordMatches) {
          await recordLoginAttempt(user.id, getClientIpAddress(req), loginDecision === "LOCKED" ? "LOCKED" : "FAILURE", client);
        }
        if (loginDecision === "LOCKED") {
          return {
            ok: false as const,
            error: new ApiError(429, "ACCOUNT_TEMPORARILY_LOCKED", "Too many incorrect password attempts. Try again later.")
          };
        }
        if (!passwordMatches || loginDecision !== "ALLOWED") {
          return {
            ok: false as const,
            error: new ApiError(400, "CURRENT_PASSWORD_INCORRECT", "Current password is incorrect")
          };
        }
        if (sameAsCurrent || !passwordHash) {
          throw new ApiError(400, "NEW_PASSWORD_SAME", "New password must differ from the current password");
        }

        const authVersion = normalizeAuthVersion(user.auth_version) + 1;
        await client.execute(
          "UPDATE users SET password_hash = ?, auth_version = ? WHERE id = ?",
          [passwordHash, authVersion, user.id]
        );
        await client.execute("DELETE FROM mfa_login_sessions WHERE user_id = ?", [user.id]);
        await client.execute("DELETE FROM webauthn_challenges WHERE user_id = ?", [user.id]);
        await client.execute("DELETE FROM mfa_totp_setups WHERE user_id = ?", [user.id]);
        await client.execute("DELETE FROM mfa_step_up_sessions WHERE user_id = ?", [user.id]);
        // Password rotation is an incident-response boundary. Remove every enrolled
        // authenticator so a credential added before the rotation cannot survive it.
        await client.execute("DELETE FROM user_passkeys WHERE user_id = ?", [user.id]);
        await client.execute("DELETE FROM user_totp_credentials WHERE user_id = ?", [user.id]);
        await client.execute("DELETE FROM user_totp_ip_failures WHERE user_id = ?", [user.id]);
        await client.execute("DELETE FROM user_totp_ip_blocks WHERE user_id = ?", [user.id]);
        const token = await createAuthSession(req, { ...user, auth_version: authVersion }, client);
        return { ok: true as const, userId: user.id, token };
      });
      if (!outcome.ok) throw outcome.error;

      disconnectUserCollaborators(outcome.userId, "Authentication credentials changed");
      setAuthSessionCookie(res, outcome.token);
      res.setHeader("Cache-Control", "private, no-store");
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  }
);


authRouter.use("/passkey", passkeyLoginRouter);
authRouter.use("/mfa", mfaRouter);
