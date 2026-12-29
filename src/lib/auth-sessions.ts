import { createHash } from "node:crypto";
import type { Request } from "express";
import jwt from "jsonwebtoken";
import { normalizeAuthVersion, signAuthToken, type AuthTokenPayload } from "./auth.js";
import { createId } from "./id.js";
import { db, type DbClient } from "./db.js";
import { ApiError } from "./http.js";
import { getClientIpAddress } from "./login-history.js";
import { parseUserAgent } from "./user-agent.js";

// Older tokens still register on first use. Keep revocation tombstones until
// expiry so that compatibility path cannot revive a revoked session.
export async function pruneExpiredAuthSessions(client: DbClient = db) {
  return client.execute(
    `DELETE FROM user_auth_sessions
     WHERE expires_at <= CURRENT_TIMESTAMP(3)
     ORDER BY expires_at, id
     LIMIT 1000`
  );
}

const sessionIdPattern = /^[a-zA-Z0-9_-]{1,64}$/;
type AuthSessionRow = {
  id: string;
  ip_address: string;
  browser_name: string;
  browser_version: string | null;
  os_name: string;
  device_type: string;
  created_at: string | Date;
  last_seen_at: string | Date;
  expires_at: string | Date;
};

export function normalizeAuthSessionId(value: unknown) {
  const sessionId = typeof value === "string" ? value : "";
  if (!sessionIdPattern.test(sessionId)) {
    throw new ApiError(401, "INVALID_TOKEN", "Invalid authentication token");
  }
  return sessionId;
}

export function resolveAuthSessionId(token: string, payload: AuthTokenPayload) {
  if (payload.sessionId) return normalizeAuthSessionId(payload.sessionId);
  // Tokens issued before device-session tracking did not contain a session id.
  // A deterministic digest makes those existing cookies individually revocable
  // without changing or exposing the token itself.
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function getTokenTimestamps(token: string) {
  const decoded = jwt.decode(token);
  if (typeof decoded !== "object" || !decoded || typeof decoded.exp !== "number") {
    throw new ApiError(401, "INVALID_TOKEN", "Invalid authentication token");
  }
  const expiresAt = new Date(decoded.exp * 1000);
  if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) {
    throw new ApiError(401, "INVALID_TOKEN", "Invalid or expired authentication token");
  }
  const issuedAt = typeof decoded.iat === "number" ? new Date(decoded.iat * 1000) : new Date();
  return {
    issuedAt: Number.isFinite(issuedAt.getTime()) ? issuedAt : new Date(),
    expiresAt
  };
}

function publicSession(row: AuthSessionRow, currentSessionId: string | null) {
  return {
    id: row.id,
    ipAddress: row.ip_address,
    browserName: row.browser_name,
    browserVersion: row.browser_version,
    browserLabel: row.browser_version ? `${row.browser_name} ${row.browser_version}` : row.browser_name,
    osName: row.os_name,
    deviceType: ["desktop", "mobile", "tablet"].includes(row.device_type) ? row.device_type : "other",
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    expiresAt: row.expires_at,
    isCurrent: Boolean(currentSessionId && row.id === currentSessionId)
  };
}

function insertAuthSession(
  client: DbClient,
  payload: AuthTokenPayload,
  sessionId: string,
  ipAddress: string,
  parsed: ReturnType<typeof parseUserAgent>,
  issuedAt: Date,
  expiresAt: Date
) {
  return client.execute<{ affectedRows: number }>(
    `INSERT IGNORE INTO user_auth_sessions
       (id, user_id, auth_version, ip_address, browser_name, browser_version, os_name, device_type, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [sessionId, payload.sub, payload.authVersion, ipAddress, parsed.browserName, parsed.browserVersion,
      parsed.osName, parsed.deviceType, issuedAt, expiresAt]
  );
}

// Register before releasing a new cookie so other devices can revoke it
// immediately. Never reuse an existing session or revocation tombstone.
export async function createAuthSession(
  req: Request,
  user: { id: string; username: string; auth_version?: number },
  client: DbClient = db
) {
  const sessionId = createId("ses");
  const payload = { sub: user.id, username: user.username, authVersion: normalizeAuthVersion(user.auth_version), sessionId };
  const token = signAuthToken(payload);
  const { issuedAt, expiresAt } = getTokenTimestamps(token);
  const result = await insertAuthSession(
    client, payload, sessionId, getClientIpAddress(req), parseUserAgent(req.header("user-agent")), issuedAt, expiresAt
  );
  if (Number(result.affectedRows) !== 1) throw new Error("Failed to register authentication session");
  return token;
}

export async function ensureAuthSessionForRequest(
  token: string,
  payload: AuthTokenPayload,
  req: Request,
  client: DbClient = db
) {
  const sessionId = resolveAuthSessionId(token, payload);
  const { issuedAt, expiresAt } = getTokenTimestamps(token);
  const ipAddress = getClientIpAddress(req);
  const parsed = parseUserAgent(req.header("user-agent"));

  // Recheck the current account in the same read as the session. Country
  // resolution may have yielded since the middleware first loaded the user.
  const findActiveSession = () => client.queryOne<{ id: string; needs_touch?: unknown }>(
    `SELECT id,
            (last_seen_at < DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 5 MINUTE)) AS needs_touch
     FROM user_auth_sessions
     WHERE id = ?
       AND user_id = ?
       AND auth_version = ?
       AND revoked_at IS NULL
       AND expires_at > CURRENT_TIMESTAMP(3)
       AND EXISTS (
         SELECT 1 FROM users u
         WHERE u.id = user_auth_sessions.user_id
           AND u.auth_version = user_auth_sessions.auth_version
           AND u.registration_approved = 1
       )`,
    [sessionId, payload.sub, payload.authVersion]
  );

  // Every authenticated request lands here. The session row almost always
  // exists already, so read it first and only fall back to INSERT IGNORE (a
  // no-op for an existing id, revoked or not) when it is missing. The outcome
  // for missing, revoked, expired and foreign rows is unchanged.
  let active = await findActiveSession();
  if (!active) {
    await insertAuthSession(client, payload, sessionId, ipAddress, parsed, issuedAt, expiresAt);
    active = await findActiveSession();
  }
  if (!active) {
    throw new ApiError(401, "SESSION_REVOKED", "This authentication session is no longer valid");
  }

  // Avoid a write on every request while keeping the device list reasonably fresh.
  // The database clock decided above whether the row is stale; only an explicit
  // "not stale" answer skips the guarded UPDATE, which keeps its own condition.
  const needsTouch = active.needs_touch;
  if (needsTouch === 0 || needsTouch === 0n || needsTouch === false || needsTouch === "0") {
    return sessionId;
  }
  await client.execute(
    `UPDATE user_auth_sessions
     SET last_seen_at = CURRENT_TIMESTAMP(3),
         ip_address = ?,
         browser_name = ?,
         browser_version = ?,
         os_name = ?,
         device_type = ?
     WHERE id = ?
       AND user_id = ?
       AND last_seen_at < DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 5 MINUTE)`,
    [
      ipAddress,
      parsed.browserName,
      parsed.browserVersion,
      parsed.osName,
      parsed.deviceType,
      sessionId,
      payload.sub
    ]
  );

  return sessionId;
}

export async function listActiveAuthSessions(
  userId: string,
  authVersion: number,
  currentSessionId: string | null,
  client: DbClient = db
) {
  const rows = await client.query<AuthSessionRow>(
    `SELECT id, ip_address, browser_name, browser_version, os_name, device_type,
            created_at, last_seen_at, expires_at
     FROM user_auth_sessions
     WHERE user_id = ?
       AND auth_version = ?
       AND revoked_at IS NULL
       AND expires_at > CURRENT_TIMESTAMP(3)
     ORDER BY last_seen_at DESC, created_at DESC, id DESC`,
    [userId, authVersion]
  );
  const sessions = rows.map((row) => publicSession(row, currentSessionId));
  sessions.sort((left, right) => Number(right.isCurrent) - Number(left.isCurrent));
  return { sessions };
}

export function enrollmentContextHash(userId: string, scope: AuthSessionScope) {
  return createHash("sha256")
    .update(JSON.stringify(["brainvault:enrollment:v1", userId, scope.sessionId, scope.authVersion]))
    .digest("hex");
}

export async function revokeAuthSession(
  userId: string,
  sessionIdValue: unknown,
  authVersion: number,
  client: DbClient = db
) {
  // Both ses_<hex> and legacy token digests are issued in lowercase. Return
  // that same spelling to the socket registry even on case-insensitive DBs.
  const sessionId = typeof sessionIdValue === "string" && sessionIdPattern.test(sessionIdValue)
    ? sessionIdValue.toLowerCase()
    : null;
  if (!sessionId) {
    throw new ApiError(404, "SESSION_NOT_FOUND", "That active session was not found");
  }
  const result = await client.execute<{ affectedRows: number }>(
    `UPDATE user_auth_sessions
     SET revoked_at = CURRENT_TIMESTAMP(3)
     WHERE id = ?
       AND user_id = ?
       AND auth_version = ?
       AND revoked_at IS NULL
       AND expires_at > CURRENT_TIMESTAMP(3)`,
    [sessionId, userId, authVersion]
  );
  if (Number(result.affectedRows ?? 0) !== 1) {
    throw new ApiError(404, "SESSION_NOT_FOUND", "That active session was not found");
  }
  const context = enrollmentContextHash(userId, { sessionId, authVersion });
  await client.execute("DELETE FROM mfa_totp_setups WHERE user_id = ? AND context_hash = ?", [userId, context]);
  await client.execute(
    "DELETE FROM webauthn_challenges WHERE user_id = ? AND kind = 'registration' AND context_hash = ?",
    [userId, context]
  );
  return sessionId;
}

export async function isAuthSessionActive(
  userId: string,
  sessionIdValue: unknown,
  authVersion: number,
  client: DbClient = db,
  { lock = false }: { lock?: boolean } = {}
) {
  let sessionId: string;
  try {
    sessionId = normalizeAuthSessionId(sessionIdValue);
  } catch {
    return false;
  }
  const row = await client.queryOne<{ id: string }>(
    `SELECT id
     FROM user_auth_sessions
     WHERE id = ?
       AND user_id = ?
       AND auth_version = ?
       AND revoked_at IS NULL
       AND expires_at > CURRENT_TIMESTAMP(3)
     ${lock ? "FOR UPDATE" : ""}`,
    [sessionId, userId, authVersion]
  );
  return Boolean(row);
}

// Extending keeps a signed-in device working past one token lifetime, but a
// session never outlives this many days from its first sign-in: after that
// the person signs in again, so a lost or stolen cookie still ages out.
export const maxAuthSessionLifetimeMs = 7 * 24 * 60 * 60_000;

function toTimestampMs(value: string | Date) {
  return (value instanceof Date ? value : new Date(value)).getTime();
}

// Call inside a transaction after assertCurrentAuthSession. Returns the new
// expiry, or null when the session already reached its maximum lifetime.
export async function extendAuthSession(
  userId: string,
  sessionId: string,
  currentExpiresAt: Date,
  tokenLifetimeMs: number,
  client: DbClient
) {
  const row = await client.queryOne<{ created_at: string | Date }>(
    `SELECT created_at
     FROM user_auth_sessions
     WHERE id = ?
       AND user_id = ?
       AND revoked_at IS NULL
       AND expires_at > CURRENT_TIMESTAMP(3)
     FOR UPDATE`,
    [normalizeAuthSessionId(sessionId), userId]
  );
  if (!row) {
    throw new ApiError(401, "SESSION_REVOKED", "This authentication session is no longer valid");
  }
  const createdAtMs = toTimestampMs(row.created_at);
  const capMs = Number.isFinite(createdAtMs) ? createdAtMs + maxAuthSessionLifetimeMs : Date.now();
  // JWT expiry has whole-second precision; round down so the stored expiry
  // never outlives the token that carries it.
  const nextMs = Math.floor(Math.min(Date.now() + tokenLifetimeMs, capMs) / 1000) * 1000;
  if (nextMs <= currentExpiresAt.getTime()) return null;

  const expiresAt = new Date(nextMs);
  await client.execute(
    `UPDATE user_auth_sessions
     SET expires_at = GREATEST(expires_at, ?)
     WHERE id = ?
       AND user_id = ?`,
    [expiresAt, sessionId, userId]
  );
  return expiresAt;
}

export type AuthSessionScope = Readonly<{
  authVersion: number;
  sessionId: string;
}>;

export type AuthSessionBoundaryScope = AuthSessionScope & Readonly<{
  workspaceGeneration: number;
}>;

export async function assertCurrentAuthSession(
  userId: string,
  scope: AuthSessionScope,
  client: DbClient = db
) {
  const authVersion = Number(scope.authVersion);
  if (!Number.isSafeInteger(authVersion) || authVersion < 1) {
    throw new ApiError(401, "UNAUTHENTICATED", "Authentication context is invalid");
  }

  const sessionId = normalizeAuthSessionId(scope.sessionId);
  const account = await client.queryOne<{ auth_version?: number; attachment_generation?: number }>(
    "SELECT auth_version, attachment_generation FROM users WHERE id = ? FOR UPDATE",
    [userId]
  );
  if (!account || Number(account.auth_version ?? 1) !== authVersion) {
    throw new ApiError(401, "SESSION_REVOKED", "This authentication session is no longer valid");
  }

  const active = await isAuthSessionActive(userId, sessionId, authVersion, client, { lock: true });
  if (!active) {
    throw new ApiError(401, "SESSION_REVOKED", "This authentication session is no longer valid");
  }
  return account;
}

export async function assertCurrentAuthSessionBoundary(
  userId: string,
  scope: AuthSessionBoundaryScope,
  client: DbClient = db
) {
  const authVersion = Number(scope.authVersion);
  const workspaceGeneration = Number(scope.workspaceGeneration);
  if (
    !Number.isSafeInteger(authVersion)
    || authVersion < 1
    || !Number.isSafeInteger(workspaceGeneration)
    || workspaceGeneration < 1
  ) {
    throw new ApiError(401, "UNAUTHENTICATED", "Authentication context is invalid");
  }

  const sessionId = normalizeAuthSessionId(scope.sessionId);
  const account = await client.queryOne<{ auth_version?: number; attachment_generation?: number }>(
    "SELECT auth_version, attachment_generation FROM users WHERE id = ? FOR UPDATE",
    [userId]
  );
  if (!account || Number(account.auth_version ?? 1) !== authVersion) {
    throw new ApiError(401, "SESSION_REVOKED", "This authentication session is no longer valid");
  }
  const currentWorkspaceGeneration = Number(account.attachment_generation ?? 1);
  if (!Number.isSafeInteger(currentWorkspaceGeneration) || currentWorkspaceGeneration < 1) {
    throw new Error(`Invalid workspace generation for user: ${userId}`);
  }

  const active = await isAuthSessionActive(userId, sessionId, authVersion, client, { lock: true });
  if (!active) {
    throw new ApiError(401, "SESSION_REVOKED", "This authentication session is no longer valid");
  }
  if (currentWorkspaceGeneration !== workspaceGeneration) {
    throw new ApiError(
      409,
      "WORKSPACE_RESTORED",
      "The workspace was restored while this request was in progress. Refresh before retrying."
    );
  }
}
