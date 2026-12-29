import { timingSafeEqual } from "node:crypto";
import { Router, type Request, type Response, type NextFunction } from "express";
import QRCode from "qrcode";
import { z } from "zod";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  SettingsService,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type RegistrationResponseJSON
} from "@simplewebauthn/server";
import {
  maxPasskeySignatureChars,
  mlDsaAlgorithmIDs,
  mlDsaVariant,
  requireMlDsaSupport,
  verifyMlDsaAssertion
} from "../lib/passkey-policy.js";
import { env } from "../config/env.js";
import { db, transaction, type DbClient } from "../lib/db.js";
import { disconnectUserCollaborators } from "../lib/collaboration-server.js";
import { normalizeAuthVersion, verifyPassword } from "../lib/auth.js";
import { ApiError } from "../lib/http.js";
import { assertCurrentAuthSession, createAuthSession, type AuthSessionScope } from "../lib/auth-sessions.js";
import { clearMfaCeremonyBinding, readMfaCeremonyBinding } from "../lib/mfa-ceremony-cookie.js";
import { enforceCountryLoginPolicy } from "../lib/country-login-policy.js";
import { getClientIpAddress, recordLoginAttempt, type LoginAttemptOutcome } from "../lib/login-history.js";
import { evaluatePasswordLogin } from "../lib/login-lockout.js";
import {
  clearTotpIpFailures,
  isPermanentlyBlockedTotpIp,
  normalizeTotpBlockIpAddress,
  recordTotpIpFailure
} from "../lib/totp-ip-block.js";
import { createId } from "../lib/id.js";
import {
  buildTotpUri,
  createOpaqueToken,
  decryptMfaSecret,
  encryptMfaSecret,
  findMatchingTotpStep,
  generateTotpSecret,
  hashOpaqueToken,
  toBase64Url,
  webAuthnConfig
} from "../lib/mfa.js";
import { toPublicUser } from "../lib/mappers.js";
import { setAuthSessionCookie } from "../lib/session-cookie.js";
import {
  requireAuth,
  requireRequestAuthScope,
  requireJsonRequestBody,
  requireSameOriginBrowserRequest
} from "../middleware/auth.js";
import {
  accountReauthenticationRateLimit,
  clearPasswordLoginAccountLimit,
  mfaLoginAccountRateLimit,
  mfaLoginTokenRateLimit,
  mfaLoginIpRateLimit,
  mfaLoginOptionsAccountRateLimit,
  mfaLoginOptionsIpRateLimit,
  mfaSetupRateLimit
} from "../middleware/auth-rate-limit.js";
import { validate } from "../middleware/validate.js";
import type { UserRow } from "../types/domain.js";
import { displayLabelSchema, passwordInputSchema, requireUser } from "../utils/schemas.js";

export const mfaRouter = Router();

mfaRouter.use((_req, res, next) => {
  res.setHeader("Cache-Control", "private, no-store");
  next();
});

const mfaSessionLifetimeMs = 5 * 60_000;
const challengeLifetimeMs = 5 * 60_000;
const mfaStepUpLifetimeMs = 5 * 60_000;
// Cross-device passkey registration includes QR scanning, nearby-device
// verification, provider selection, and device unlock. SimpleWebAuthn's
// default is 60 seconds, which is unnecessarily tight for that ceremony.
// Leave one minute of the server-side challenge lifetime for the verification
// request to return after the authenticator finishes.
const passkeyRegistrationTimeoutMs = challengeLifetimeMs - 60_000;
const totpSetupLifetimeMs = 10 * 60_000;
const maxMfaAttempts = 8;
const maxPasskeysPerAccount = 20;
const base64UrlPattern = /^[A-Za-z0-9_-]+$/;
const maxCredentialIdBytes = 1023;
const maxUserHandleBytes = 64;
const maxClientExtensionResultsBytes = 8 * 1024;
const maxClientExtensionNodes = 256;
const maxClientExtensionDepth = 8;
const opaqueTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const canonicalBase64Url = (maxLength: number) =>
  z.string().min(1).max(maxLength).regex(base64UrlPattern);
const mfaFailureCarryWindowMs = env.AUTH_MFA_ACCOUNT_WINDOW_MS;
const mfaStepUpActionSchema = z.enum([
  "totp-ip-policy",
  "totp-ip-unblock",
  "country-policy",
  "password-change",
  "totp-setup",
  "totp-disable",
  "passkey-register",
  "passkey-rename",
  "passkey-delete",
  "encrypted-collection-create",
  "encrypted-collection-open",
  "encrypted-collection-delete"
]);
export type MfaStepUpAction = z.infer<typeof mfaStepUpActionSchema>;
const mfaStepUpResourceSchema = z.string().trim().min(1).max(128).optional();
const mfaStepUpScopeShape = {
  action: mfaStepUpActionSchema,
  resourceId: mfaStepUpResourceSchema
} as const;

function isBoundedJsonValue(value: unknown) {
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  let visitedNodes = 0;

  while (stack.length) {
    const current = stack.pop();
    if (!current) break;
    visitedNodes += 1;
    if (visitedNodes > maxClientExtensionNodes || current.depth > maxClientExtensionDepth) return false;

    const candidate = current.value;
    if (
      candidate === null
      || typeof candidate === "boolean"
      || (typeof candidate === "number" && Number.isFinite(candidate))
      || (typeof candidate === "string" && candidate.length <= 2_048)
    ) continue;

    if (Array.isArray(candidate)) {
      if (candidate.length > 64) return false;
      for (const item of candidate) stack.push({ value: item, depth: current.depth + 1 });
      continue;
    }

    if (typeof candidate !== "object" || Object.getPrototypeOf(candidate) !== Object.prototype) return false;
    const entries = Object.entries(candidate as Record<string, unknown>);
    if (entries.length > 32) return false;
    for (const [key, item] of entries) {
      if (
        !key
        || key.length > 128
        || key === "__proto__"
        || key === "prototype"
        || key === "constructor"
      ) return false;
      stack.push({ value: item, depth: current.depth + 1 });
    }
  }

  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8") <= maxClientExtensionResultsBytes;
  } catch {
    return false;
  }
}

const clientExtensionResultsSchema = z.custom<Record<string, unknown>>(
  (value) => (
    typeof value === "object"
    && value !== null
    && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype
    && isBoundedJsonValue(value)
  )
);

const currentPasswordSchema = z.object({
  currentPassword: passwordInputSchema(1),
  stepUpToken: opaqueTokenSchema.optional()
}).strict();

const mfaStepUpTotpSchema = z.object({
  code: z.string().trim().regex(/^\d{6}$/),
  ...mfaStepUpScopeShape
}).strict();

const mfaStepUpPasskeyOptionsSchema = z.object(mfaStepUpScopeShape).strict();

const totpVerifySchema = z.object({
  setupToken: opaqueTokenSchema,
  code: z.string().trim().regex(/^\d{6}$/)
}).strict();

const mfaLoginTotpSchema = z.object({
  mfaToken: opaqueTokenSchema,
  code: z.string().trim().regex(/^\d{6}$/)
}).strict();

const mfaTokenSchema = z.object({
  mfaToken: opaqueTokenSchema
}).strict();

const passkeyNameSchema = displayLabelSchema(80);

const passkeyOptionsSchema = z.object({
  currentPassword: passwordInputSchema(1),
  stepUpToken: opaqueTokenSchema.optional(),
  name: passkeyNameSchema,
  registrationTarget: z.enum(["automatic", "remote"]).default("automatic")
}).strict();

const registrationResponseSchema = z.object({
  id: canonicalBase64Url(1366),
  rawId: canonicalBase64Url(1366),
  type: z.literal("public-key"),
  authenticatorAttachment: z.enum(["platform", "cross-platform"]).optional(),
  clientExtensionResults: clientExtensionResultsSchema,
  response: z.object({
    clientDataJSON: canonicalBase64Url(16_384),
    attestationObject: canonicalBase64Url(131_072),
    authenticatorData: canonicalBase64Url(16_384).optional(),
    transports: z.array(z.string().min(1).max(32)).max(8).optional(),
    publicKeyAlgorithm: z.number().int().optional(),
    publicKey: canonicalBase64Url(16_384).optional()
  }).strict()
}).strict();

const passkeyRegistrationSchema = z.object({
  challengeToken: opaqueTokenSchema,
  response: registrationResponseSchema
}).strict();

const authenticationResponseSchema = z.object({
  id: canonicalBase64Url(1366),
  rawId: canonicalBase64Url(1366),
  type: z.literal("public-key"),
  authenticatorAttachment: z.enum(["platform", "cross-platform"]).optional(),
  clientExtensionResults: clientExtensionResultsSchema,
  response: z.object({
    clientDataJSON: canonicalBase64Url(16_384),
    authenticatorData: canonicalBase64Url(16_384),
    signature: canonicalBase64Url(maxPasskeySignatureChars),
    userHandle: canonicalBase64Url(128).optional()
  }).strict()
}).strict();

const mfaStepUpPasskeyVerifySchema = z.object({
  challengeToken: opaqueTokenSchema,
  response: authenticationResponseSchema,
  ...mfaStepUpScopeShape
}).strict();

const passkeyLoginVerifySchema = z.object({
  mfaToken: opaqueTokenSchema,
  challengeToken: opaqueTokenSchema,
  response: authenticationResponseSchema
}).strict();

const passkeyIdParamsSchema = z.object({
  id: z.string().min(1).max(64)
}).strict();

const passkeyRenameSchema = currentPasswordSchema.extend({ name: passkeyNameSchema }).strict();

export type MfaMethods = {
  totp: boolean;
  passkey: boolean;
};

type TotpCredentialRow = {
  user_id: string;
  secret_ciphertext: string;
  secret_iv: string;
  secret_tag: string;
  last_used_step: number | null;
};

async function upgradeTotpCredential(client: DbClient, userId: string, secret: string, row: TotpCredentialRow) {
  if (row.secret_ciphertext.startsWith("v2.")) return;
  const bound = encryptMfaSecret(secret, userId, "credential");
  await client.execute(
    "UPDATE user_totp_credentials SET secret_ciphertext = ?, secret_iv = ?, secret_tag = ? WHERE user_id = ?",
    [bound.ciphertext, bound.iv, bound.tag, userId]
  );
}

type TotpSetupRow = {
  token_hash: string;
  user_id: string;
  secret_ciphertext: string;
  secret_iv: string;
  secret_tag: string;
  expires_at: string;
};

type PasskeyRow = {
  id: string;
  user_id: string;
  credential_id: Buffer;
  webauthn_user_id: Buffer;
  public_key: Buffer;
  counter: number;
  transports: string | null;
  device_type: string;
  backed_up: 0 | 1 | boolean;
  aaguid: string | null;
  name: string;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
};

type MfaSessionRow = {
  token_hash: string;
  user_id: string;
  source_ip: string;
  binding_hash: string;
  failed_attempts: number;
  expires_at: string;
  used_at: string | null;
};

type ChallengeRow = {
  token_hash: string;
  user_id: string;
  kind: "registration" | "authentication";
  challenge: string;
  context_hash: string | null;
  metadata: string | null;
  expires_at: string;
  used_at: string | null;
};

type MfaStepUpSessionRow = {
  token_hash: string;
  user_id: string;
  session_id: string;
  auth_version: number;
  action: MfaStepUpAction;
  resource_id: string | null;
  expires_at: string;
  used_at: string | null;
};

function expiresAt(msFromNow: number) {
  return new Date(Date.now() + msFromNow);
}

function parseTransports(value: string | null | undefined): AuthenticatorTransport[] | undefined {
  if (!value) return undefined;
  const transports = value.split(",").map((item) => item.trim()).filter(Boolean);
  return transports.length ? transports as AuthenticatorTransport[] : undefined;
}

function serializeTransports(value: readonly string[] | undefined) {
  return value?.length ? value.join(",") : null;
}

function getWebAuthnUserDisplayName(name: string | null | undefined, username: string) {
  // Chromium hybrid/QR registration has historically failed after the QR is
  // scanned when `user.displayName` is an empty string. BrainVault normally
  // stores an empty profile name as NULL, but legacy/restored data can still
  // contain an empty/whitespace-only value. Always send a non-empty display
  // name at the WebAuthn boundary so the QR path cannot hit that browser bug.
  return name?.trim() || username;
}

type WebAuthnBoundaryErrorFactory = () => ApiError;

function decodeBase64UrlStrict(
  value: string,
  maxBytes: number,
  createError: WebAuthnBoundaryErrorFactory
) {
  if (!base64UrlPattern.test(value)) throw createError();
  const decoded = Buffer.from(value, "base64url");
  if (!decoded.length || decoded.length > maxBytes || decoded.toString("base64url") !== value) {
    throw createError();
  }
  return decoded;
}

function equalBytes(left: Buffer | Uint8Array, right: Buffer | Uint8Array) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function assertMatchingCredentialIds(
  response: { id: string; rawId: string },
  createError: WebAuthnBoundaryErrorFactory
) {
  const id = decodeBase64UrlStrict(response.id, maxCredentialIdBytes, createError);
  const rawId = decodeBase64UrlStrict(response.rawId, maxCredentialIdBytes, createError);
  if (!equalBytes(id, rawId)) throw createError();
  return id;
}

function parseMetadata(value: string | null) {
  if (!value) return {} as Record<string, unknown>;
  try {
    return JSON.parse(value) as Record<string, unknown>;
  } catch {
    return {} as Record<string, unknown>;
  }
}

function toPublicPasskey(row: PasskeyRow) {
  return {
    id: row.id,
    name: row.name,
    algorithm: mlDsaVariant(row.public_key)?.name ?? null,
    deviceType: row.device_type,
    backedUp: Boolean(row.backed_up),
    transports: parseTransports(row.transports) ?? [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastUsedAt: row.last_used_at
  };
}

async function getAuthenticationUserForUpdate(
  client: DbClient,
  userId: string,
  expectedAuthVersion: number
) {
  const user = await client.queryOne<UserRow>("SELECT * FROM users WHERE id = ? FOR UPDATE", [userId]);
  if (!user) throw new ApiError(401, "UNAUTHENTICATED", "User no longer exists");
  if (normalizeAuthVersion(user.auth_version) !== expectedAuthVersion) {
    throw new ApiError(401, "SESSION_REVOKED", "This authentication session is no longer valid");
  }
  return user;
}

function isDuplicatePasskeyEntryError(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; errno?: unknown };
  return candidate.code === "ER_DUP_ENTRY" || Number(candidate.errno) === 1062;
}

async function precheckMfaReauthenticationPassword(
  userId: string,
  currentPassword: string,
  stepUpToken: string | undefined
) {
  const user = await db.queryOne<UserRow>("SELECT * FROM users WHERE id = ?", [userId]);
  if (!user) throw new ApiError(401, "UNAUTHENTICATED", "User no longer exists");
  if ((await hasExistingMfaFactor(db, userId)) && !stepUpToken) {
    throw new ApiError(
      403,
      "MFA_STEP_UP_REQUIRED",
      "Verify an existing two-step verification method before making this security change"
    );
  }
  const matches = await verifyPassword(currentPassword, user.password_hash);
  return { snapshotHash: user.password_hash, matches };
}

// Return failures so the caller commits the consumed proof and lockout state
// before reporting the error. Other transaction errors must still roll back.
async function mfaReauthenticationFailure(
  client: DbClient,
  lockedUser: UserRow,
  precheck: { snapshotHash: string; matches: boolean },
  req: Request
) {
  const passwordMatches = lockedUser.password_hash === precheck.snapshotHash && precheck.matches;
  const decision = await evaluatePasswordLogin(client, lockedUser.id, passwordMatches);
  if (passwordMatches && decision === "ALLOWED") return null;

  const locked = decision === "LOCKED";
  await recordLoginAttempt(lockedUser.id, getClientIpAddress(req), locked ? "LOCKED" : "FAILURE", client);
  return {
    ok: false as const,
    error: locked
      ? new ApiError(429, "ACCOUNT_TEMPORARILY_LOCKED", "Too many incorrect password attempts. Try again later.")
      : new ApiError(400, "CURRENT_PASSWORD_INCORRECT", "Current password is incorrect")
  };
}

function normalizeMfaStepUpResourceId(action: MfaStepUpAction, resourceId: string | undefined) {
  const normalized = resourceId?.trim();
  if (!normalized) return null;
  if (action === "totp-ip-unblock") {
    const canonicalIp = normalizeTotpBlockIpAddress(normalized);
    return canonicalIp === "unknown" ? normalized : canonicalIp;
  }
  return normalized;
}

function mfaStepUpContextHash(
  userId: string,
  authVersion: number,
  sessionId: string,
  action: MfaStepUpAction,
  resourceId: string | null
) {
  return hashOpaqueToken(JSON.stringify([
    "brainvault:mfa-step-up",
    userId,
    authVersion,
    sessionId,
    action,
    resourceId
  ]));
}

async function createMfaStepUpSession(
  client: DbClient,
  userId: string,
  authVersion: number,
  sessionId: string,
  action: MfaStepUpAction,
  resourceId: string | null
) {
  const token = createOpaqueToken();
  await client.execute(
    `DELETE FROM mfa_step_up_sessions
     WHERE user_id = ? AND (used_at IS NOT NULL OR expires_at <= CURRENT_TIMESTAMP(3))`,
    [userId]
  );
  await client.execute(
    `INSERT INTO mfa_step_up_sessions
       (token_hash, user_id, session_id, auth_version, action, resource_id, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      hashOpaqueToken(token),
      userId,
      sessionId,
      authVersion,
      action,
      resourceId,
      expiresAt(mfaStepUpLifetimeMs)
    ]
  );
  return token;
}

async function readMfaFactors(client: DbClient, userId: string) {
  const row = await client.queryOne<{ totp_enabled: number; passkey_count: number }>(
    `SELECT
       EXISTS(SELECT 1 FROM user_totp_credentials WHERE user_id = ?) AS totp_enabled,
       (SELECT COUNT(*) FROM user_passkeys WHERE user_id = ?) AS passkey_count`,
    [userId, userId]
  );
  return { totp: Boolean(Number(row?.totp_enabled ?? 0)), passkey: Number(row?.passkey_count ?? 0) > 0 };
}

export async function hasExistingMfaFactor(client: DbClient, userId: string) {
  const factors = await readMfaFactors(client, userId);
  return factors.totp || factors.passkey;
}

// Preflight only. The mutation must still lock and consume the proof in its transaction.
export async function readMfaStepUpIfRequired(
  client: DbClient,
  userId: string,
  authScope: AuthSessionScope,
  stepUpToken: string | undefined,
  action: MfaStepUpAction,
  resourceId: string | null = null,
  lock = false
) {
  if (!(await hasExistingMfaFactor(client, userId))) return;
  if (!stepUpToken) {
    throw new ApiError(403, "MFA_STEP_UP_REQUIRED", "Verify an existing two-step verification method before making this security change");
  }

  const tokenHash = hashOpaqueToken(stepUpToken);
  const row = await client.queryOne<MfaStepUpSessionRow>(
    `SELECT token_hash, user_id, session_id, auth_version, action, resource_id, expires_at, used_at
     FROM mfa_step_up_sessions
     WHERE token_hash = ? AND user_id = ? AND session_id = ? AND auth_version = ?
       AND action = ? AND resource_id <=> ?
       AND used_at IS NULL AND expires_at > CURRENT_TIMESTAMP(3)${lock ? " FOR UPDATE" : ""}`,
    [tokenHash, userId, authScope.sessionId, authScope.authVersion, action, resourceId]
  );
  if (!row) {
    throw new ApiError(403, "MFA_STEP_UP_EXPIRED", "The two-step verification confirmation expired; verify again");
  }
  return tokenHash;
}

export async function consumeMfaStepUpIfRequired(
  client: DbClient,
  userId: string,
  authScope: AuthSessionScope,
  stepUpToken: string | undefined,
  action: MfaStepUpAction,
  resourceId: string | null = null
) {
  const tokenHash = await readMfaStepUpIfRequired(client, userId, authScope, stepUpToken, action, resourceId, true);
  if (tokenHash === undefined) return;

  const consumed = await client.execute<{ affectedRows: number }>(
    `UPDATE mfa_step_up_sessions SET used_at = CURRENT_TIMESTAMP(3)
     WHERE token_hash = ? AND used_at IS NULL`,
    [tokenHash]
  );
  if (Number(consumed.affectedRows) !== 1) {
    throw new ApiError(403, "MFA_STEP_UP_EXPIRED", "The two-step verification confirmation expired; verify again");
  }
}

async function rotateAuthenticationCredentials(client: DbClient, user: UserRow, req: Request) {
  const authVersion = normalizeAuthVersion(user.auth_version) + 1;
  await client.execute("UPDATE users SET auth_version = ? WHERE id = ?", [authVersion, user.id]);
  await client.execute("DELETE FROM mfa_login_sessions WHERE user_id = ?", [user.id]);
  await client.execute("DELETE FROM webauthn_challenges WHERE user_id = ?", [user.id]);
  await client.execute("DELETE FROM mfa_totp_setups WHERE user_id = ?", [user.id]);
  await client.execute("DELETE FROM mfa_step_up_sessions WHERE user_id = ?", [user.id]);
  const token = await createAuthSession(req, { ...user, auth_version: authVersion }, client);
  return { id: user.id, token };
}

function issueRotatedAuthenticationSession(res: Response, user: { id: string; token: string }) {
  disconnectUserCollaborators(user.id, "Authentication credentials changed");
  setAuthSessionCookie(res, user.token);
}

async function usableMfaMethods(client: DbClient, userId: string, context: "login" | "removal"): Promise<MfaMethods> {
  const factors = await readMfaFactors(client, userId);
  if (!factors.passkey) return factors;
  const keys = await client.query<{ public_key: Buffer }>(
    "SELECT public_key FROM user_passkeys WHERE user_id = ?", [userId]
  );
  if (SettingsService.runtimeSupportsPQC() && keys.some(key => mlDsaVariant(key.public_key))) return factors;
  if (factors.totp) return { totp: true, passkey: false };
  // Never silently downgrade an account protected by a legacy key to password-only.
  requireMlDsaSupport();
  if (context === "removal") {
    throw new ApiError(409, "PASSKEY_REENROLLMENT_REQUIRED", "Remove inactive passkeys or register an ML-DSA passkey first");
  }
  throw new ApiError(403, "PASSKEY_REENROLLMENT_REQUIRED", "An ML-DSA passkey must be registered");
}

export function getMfaMethods(userId: string) {
  return usableMfaMethods(db, userId, "login");
}

async function passkeyAuthenticationOptions(client: DbClient, userId: string) {
  requireMlDsaSupport();
  const rows = await client.query<Pick<PasskeyRow, "credential_id" | "public_key" | "transports">>(
    "SELECT credential_id, public_key, transports FROM user_passkeys WHERE user_id = ?", [userId]
  );
  const passkeys = rows.filter(row => mlDsaVariant(row.public_key));
  if (!rows.length) throw new ApiError(400, "MFA_METHOD_UNAVAILABLE", "No passkey is registered");
  if (!passkeys.length) throw new ApiError(403, "PASSKEY_REENROLLMENT_REQUIRED", "An ML-DSA passkey must be registered");
  return generateAuthenticationOptions({
    rpID: webAuthnConfig.rpID,
    allowCredentials: passkeys.map(passkey => ({
      id: toBase64Url(passkey.credential_id),
      transports: parseTransports(passkey.transports)
    })),
    userVerification: "required"
  });
}

export async function createMfaLoginSession(
  userId: string,
  sourceIp: string,
  binding: string,
  expectedAuthVersion: number
) {
  const token = createOpaqueToken();
  const tokenHash = hashOpaqueToken(token);
  const carryCutoff = new Date(Date.now() - mfaFailureCarryWindowMs);

  await transaction(async (client) => {
    const user = await client.queryOne<{ id: string; auth_version: number; registration_approved?: number | boolean | string }>(
      "SELECT id, auth_version, registration_approved FROM users WHERE id = ? FOR UPDATE",
      [userId]
    );
    if (
      !user
      || !Number.isSafeInteger(expectedAuthVersion)
      || expectedAuthVersion < 1
      || normalizeAuthVersion(user.auth_version) !== expectedAuthVersion
      || Number(user.registration_approved ?? 1) !== 1
    ) {
      throw new ApiError(401, "INVALID_CREDENTIALS", "Invalid ID or password");
    }

    const previous = await client.queryOne<{ failed_attempts: number | null }>(
      `SELECT MAX(failed_attempts) AS failed_attempts
       FROM mfa_login_sessions
       WHERE user_id = ? AND created_at > ?`,
      [userId, carryCutoff]
    );
    const carriedAttempts = Number(previous?.failed_attempts ?? 0);
    if (carriedAttempts >= maxMfaAttempts) {
      throw new ApiError(429, "MFA_TEMPORARILY_LOCKED", "Too many two-step verification attempts. Try again later.");
    }

    await client.execute(
      `UPDATE mfa_login_sessions
       SET used_at = COALESCE(used_at, CURRENT_TIMESTAMP(3))
       WHERE user_id = ? AND used_at IS NULL`,
      [userId]
    );
    await client.execute(
      "DELETE FROM mfa_login_sessions WHERE user_id = ? AND created_at <= ?",
      [userId, carryCutoff]
    );
    await client.execute(
      `INSERT INTO mfa_login_sessions
         (token_hash, user_id, source_ip, binding_hash, failed_attempts, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [tokenHash, userId, sourceIp, hashOpaqueToken(binding), carriedAttempts, expiresAt(mfaSessionLifetimeMs)]
    );
  });

  return token;
}

async function getActiveMfaSession(mfaToken: string, sourceIp: string, binding: string, client: DbClient = db) {
  const row = await client.queryOne<MfaSessionRow>(
    `SELECT token_hash, user_id, source_ip, binding_hash, failed_attempts, expires_at, used_at
     FROM mfa_login_sessions
     WHERE token_hash = ? AND source_ip = ? AND binding_hash = ?
       AND used_at IS NULL AND expires_at > CURRENT_TIMESTAMP(3)`,
    [hashOpaqueToken(mfaToken), sourceIp, hashOpaqueToken(binding)]
  );
  if (!row || Number(row.failed_attempts) >= maxMfaAttempts) {
    throw new ApiError(401, "MFA_SESSION_EXPIRED", "The two-step verification session expired");
  }
  return row;
}

async function requireActiveMfaLoginSession(req: Request, res: Response, next: NextFunction) {
  try {
    const token = req.body.mfaToken as string;
    res.locals.mfaLoginSession = await getActiveMfaSession(
      token, getClientIpAddress(req), requireMfaCeremonyBinding(req)
    );
    next();
  } catch (error) { next(error); }
}

function requireMfaCeremonyBinding(req: Request) {
  const binding = readMfaCeremonyBinding(req);
  if (!binding) {
    throw new ApiError(401, "MFA_SESSION_EXPIRED", "The two-step verification session expired");
  }
  return binding;
}

async function enforceMfaLoginCountryAccess(pendingSession: MfaSessionRow) {
  await enforceCountryLoginPolicy(pendingSession.user_id, undefined, pendingSession.source_ip);
}

async function reserveMfaAttempt(mfaToken: string, sourceIp: string, binding: string, client?: DbClient) {
  const tokenHash = hashOpaqueToken(mfaToken);
  const reserve = async (client: DbClient) => {
    const row = await client.queryOne<MfaSessionRow>(
      `SELECT token_hash, user_id, source_ip, binding_hash, failed_attempts, expires_at, used_at
       FROM mfa_login_sessions
       WHERE token_hash = ? AND source_ip = ? AND binding_hash = ?
         AND used_at IS NULL AND expires_at > CURRENT_TIMESTAMP(3)
       FOR UPDATE`,
      [tokenHash, sourceIp, hashOpaqueToken(binding)]
    );
    const failedAttempts = Number(row?.failed_attempts ?? maxMfaAttempts);
    if (!row || failedAttempts >= maxMfaAttempts) {
      throw new ApiError(401, "MFA_SESSION_EXPIRED", "The two-step verification session expired");
    }

    const result = await client.execute<{ affectedRows: number }>(
      `UPDATE mfa_login_sessions
       SET failed_attempts = failed_attempts + 1
       WHERE token_hash = ? AND source_ip = ? AND binding_hash = ?
         AND used_at IS NULL AND expires_at > CURRENT_TIMESTAMP(3)
         AND failed_attempts = ?`,
      [tokenHash, sourceIp, hashOpaqueToken(binding), failedAttempts]
    );
    if (Number(result.affectedRows) !== 1) {
      throw new ApiError(401, "MFA_SESSION_EXPIRED", "The two-step verification session expired");
    }
    return { ...row, failed_attempts: failedAttempts + 1 };
  };
  return client ? reserve(client) : transaction(reserve);
}

async function recordReservedMfaFailure(
  session: MfaSessionRow,
  outcome: LoginAttemptOutcome = "FAILURE"
) {
  await recordLoginAttempt(session.user_id, session.source_ip, outcome);
}

async function completeMfaSession(client: DbClient, mfaToken: string, userId: string, binding: string) {
  const result = await client.execute<{ affectedRows: number }>(
    `UPDATE mfa_login_sessions
     SET used_at = CURRENT_TIMESTAMP(3)
     WHERE token_hash = ? AND user_id = ? AND binding_hash = ? AND used_at IS NULL
       AND expires_at > CURRENT_TIMESTAMP(3)`,
    [hashOpaqueToken(mfaToken), userId, hashOpaqueToken(binding)]
  );
  if (Number(result.affectedRows) !== 1) {
    throw new ApiError(401, "MFA_SESSION_EXPIRED", "The two-step verification session expired");
  }
  await client.execute("DELETE FROM mfa_login_sessions WHERE user_id = ?", [userId]);
}

async function createChallenge(
  client: DbClient,
  userId: string,
  kind: ChallengeRow["kind"],
  challenge: string,
  contextHash: string | null,
  metadata: Record<string, unknown> | null
) {
  const token = createOpaqueToken();
  await client.execute(
    `DELETE FROM webauthn_challenges
     WHERE user_id = ? AND (expires_at <= CURRENT_TIMESTAMP(3) OR used_at IS NOT NULL)`,
    [userId]
  );
  await client.execute(
    `INSERT INTO webauthn_challenges
       (token_hash, user_id, kind, challenge, context_hash, metadata, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      hashOpaqueToken(token),
      userId,
      kind,
      challenge,
      contextHash,
      metadata ? JSON.stringify(metadata) : null,
      expiresAt(challengeLifetimeMs)
    ]
  );
  return token;
}

async function consumeChallenge(
  challengeToken: string,
  userId: string,
  kind: ChallengeRow["kind"],
  contextHash: string | null
) {
  return transaction(async (client) => {
    const tokenHash = hashOpaqueToken(challengeToken);
    const row = await client.queryOne<ChallengeRow>(
      `SELECT token_hash, user_id, kind, challenge, context_hash, metadata, expires_at, used_at
       FROM webauthn_challenges
       WHERE token_hash = ? AND user_id = ? AND kind = ?
         AND used_at IS NULL AND expires_at > CURRENT_TIMESTAMP(3)
         AND ((context_hash IS NULL AND ? IS NULL) OR context_hash = ?)`,
      [tokenHash, userId, kind, contextHash, contextHash]
    );
    if (!row) throw new ApiError(400, "WEBAUTHN_CHALLENGE_EXPIRED", "The passkey challenge expired");

    const result = await client.execute<{ affectedRows: number }>(
      `UPDATE webauthn_challenges SET used_at = CURRENT_TIMESTAMP(3)
       WHERE token_hash = ? AND used_at IS NULL`,
      [tokenHash]
    );
    if (Number(result.affectedRows) !== 1) {
      throw new ApiError(400, "WEBAUTHN_CHALLENGE_EXPIRED", "The passkey challenge expired");
    }
    return row;
  });
}

async function getLoginUserForUpdate(client: DbClient, userId: string) {
  const user = await client.queryOne<UserRow>("SELECT * FROM users WHERE id = ? FOR UPDATE", [userId]);
  if (!user) throw new ApiError(401, "UNAUTHENTICATED", "User no longer exists");
  if (Number(user.registration_approved ?? 1) !== 1) {
    throw new ApiError(403, "ACCOUNT_NOT_APPROVED", "This account is not approved for access");
  }
  return user;
}

async function createMfaLoginResult(user: UserRow, req: Request, client: DbClient) {
  return {
    user: toPublicUser(user),
    token: await createAuthSession(req, user, client)
  };
}

mfaRouter.get("/status", requireAuth, async (req, res, next) => {
  try {
    const user = requireUser(req.user);
    const [methods, passkeys] = await Promise.all([
      readMfaFactors(db, user.id),
      db.query<PasskeyRow>(
        `SELECT id, user_id, credential_id, webauthn_user_id, public_key, counter, transports,
                device_type, backed_up, aaguid, name, created_at, updated_at, last_used_at
         FROM user_passkeys WHERE user_id = ? ORDER BY created_at DESC`,
        [user.id]
      )
    ]);
    res.json({
      totpEnabled: methods.totp,
      passkeys: passkeys.map(toPublicPasskey),
      webAuthnAvailable: SettingsService.runtimeSupportsPQC()
    });
  } catch (error) {
    next(error);
  }
});

mfaRouter.post(
  "/step-up/totp",
  requireAuth,
  mfaSetupRateLimit,
  validate({ body: mfaStepUpTotpSchema }),
  async (req, res, next) => {
    const user = requireUser(req.user);
    const sourceIp = getClientIpAddress(req);
    try {
      const authScope = requireRequestAuthScope(req);
      const { code, action, resourceId } = req.body as z.infer<typeof mfaStepUpTotpSchema>;
      const scopedResourceId = normalizeMfaStepUpResourceId(action, resourceId);
      if (await isPermanentlyBlockedTotpIp(sourceIp, user.id)) {
        throw new ApiError(
          403,
          "TOTP_IP_PERMANENTLY_BLOCKED",
          "TOTP verification from this IP address is temporarily blocked for this account"
        );
      }
      const outcome = await transaction(async (client) => {
        await assertCurrentAuthSession(user.id, authScope, client);
        if (await isPermanentlyBlockedTotpIp(sourceIp, user.id, client)) {
          return {
            ok: false as const,
            error: new ApiError(
              403,
              "TOTP_IP_PERMANENTLY_BLOCKED",
              "TOTP verification from this IP address is temporarily blocked for this account"
            )
          };
        }
        const credential = await client.queryOne<TotpCredentialRow>(
          `SELECT user_id, secret_ciphertext, secret_iv, secret_tag, last_used_step
           FROM user_totp_credentials WHERE user_id = ? FOR UPDATE`,
          [user.id]
        );
        if (!credential) {
          throw new ApiError(400, "MFA_METHOD_UNAVAILABLE", "TOTP is not available for this account");
        }

        const secret = decryptMfaSecret({
          ciphertext: credential.secret_ciphertext,
          iv: credential.secret_iv,
          tag: credential.secret_tag
        }, user.id, "credential");
        const matchedStep = findMatchingTotpStep(secret, code);
        const codeReused =
          matchedStep !== null
          && credential.last_used_step !== null
          && Number(credential.last_used_step) >= matchedStep;

        const recordInvalidStepAttempt = async (codeName: "INVALID_MFA_CODE" | "MFA_CODE_REUSED", message: string) => {
          const attempt = await recordTotpIpFailure(user.id, sourceIp, client);
          if (attempt.blocked) {
            return {
              ok: false as const,
              error: new ApiError(
                403,
                "TOTP_IP_PERMANENTLY_BLOCKED",
                "TOTP verification from this IP address is temporarily blocked after too many invalid codes",
                { attempts: attempt.attempts, maxAttempts: attempt.maxAttempts }
              )
            };
          }
          return {
            ok: false as const,
            error: new ApiError(401, codeName, message)
          };
        };

        if (matchedStep === null) {
          return recordInvalidStepAttempt("INVALID_MFA_CODE", "The verification code is invalid");
        }
        if (codeReused) {
          return recordInvalidStepAttempt("MFA_CODE_REUSED", "The verification code was already used");
        }

        const updated = await client.execute<{ affectedRows: number }>(
          `UPDATE user_totp_credentials
           SET last_used_step = ?
           WHERE user_id = ? AND (last_used_step IS NULL OR last_used_step < ?)`,
          [matchedStep, user.id, matchedStep]
        );
        if (Number(updated.affectedRows) !== 1) {
          return recordInvalidStepAttempt("MFA_CODE_REUSED", "The verification code was already used");
        }
        await upgradeTotpCredential(client, user.id, secret, credential);
        await clearTotpIpFailures(user.id, sourceIp, client);
        const stepUpToken = await createMfaStepUpSession(
          client,
          user.id,
          authScope.authVersion,
          authScope.sessionId,
          action,
          scopedResourceId
        );
        return { ok: true as const, stepUpToken };
      });
      if (!outcome.ok) {
        next(outcome.error);
        return;
      }
      res.json({ stepUpToken: outcome.stepUpToken, expiresInSeconds: Math.floor(mfaStepUpLifetimeMs / 1000) });
    } catch (error) {
      next(error);
    }
  }
);

mfaRouter.post(
  "/step-up/passkey/options",
  requireAuth,
  mfaSetupRateLimit,
  validate({ body: mfaStepUpPasskeyOptionsSchema }),
  async (req, res, next) => {
    try {
      const user = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const { action, resourceId } = req.body as z.infer<typeof mfaStepUpPasskeyOptionsSchema>;
      const scopedResourceId = normalizeMfaStepUpResourceId(action, resourceId);
      const result = await transaction(async (client) => {
        await assertCurrentAuthSession(user.id, authScope, client);
        const options = await passkeyAuthenticationOptions(client, user.id);
        const contextHash = mfaStepUpContextHash(
          user.id,
          authScope.authVersion,
          authScope.sessionId,
          action,
          scopedResourceId
        );
        const challengeToken = await createChallenge(
          client,
          user.id,
          "authentication",
          options.challenge,
          contextHash,
          {
            purpose: "mfa-step-up",
            authVersion: authScope.authVersion,
            sessionId: authScope.sessionId,
            action,
            resourceId: scopedResourceId
          }
        );
        return { options, challengeToken };
      });
      res.json(result);
    } catch (error) {
      next(error);
    }
  }
);

mfaRouter.post(
  "/step-up/passkey/verify",
  requireAuth,
  mfaSetupRateLimit,
  validate({ body: mfaStepUpPasskeyVerifySchema }),
  async (req, res, next) => {
    try {
      const user = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const { challengeToken, response, action, resourceId } = req.body as z.infer<typeof mfaStepUpPasskeyVerifySchema>;
      const scopedResourceId = normalizeMfaStepUpResourceId(action, resourceId);
      const contextHash = mfaStepUpContextHash(
        user.id,
        authScope.authVersion,
        authScope.sessionId,
        action,
        scopedResourceId
      );
      const challenge = await consumeChallenge(challengeToken, user.id, "authentication", contextHash);
      const authenticationFailure = () =>
        new ApiError(401, "PASSKEY_AUTHENTICATION_FAILED", "The passkey could not be verified");
      const credentialId = assertMatchingCredentialIds(response, authenticationFailure);
      const passkey = await db.queryOne<PasskeyRow>(
        `SELECT id, user_id, credential_id, webauthn_user_id, public_key, counter, transports,
                device_type, backed_up, aaguid, name, created_at, updated_at, last_used_at
         FROM user_passkeys WHERE user_id = ? AND credential_id = ?`,
        [user.id, credentialId]
      );
      if (!passkey) throw authenticationFailure();

      if (response.response.userHandle) {
        const userHandle = decodeBase64UrlStrict(
          response.response.userHandle,
          maxUserHandleBytes,
          authenticationFailure
        );
        if (!equalBytes(userHandle, passkey.webauthn_user_id)) throw authenticationFailure();
      }

      let verification;
      try {
        verification = await verifyMlDsaAssertion({
          response: response as AuthenticationResponseJSON,
          expectedChallenge: challenge.challenge,
          expectedOrigin: webAuthnConfig.origins,
          expectedRPID: webAuthnConfig.rpID,
          credential: {
            id: toBase64Url(passkey.credential_id),
            publicKey: new Uint8Array(passkey.public_key),
            counter: Number(passkey.counter),
            transports: parseTransports(passkey.transports)
          },
          requireUserVerification: true
        });
      } catch {
        throw authenticationFailure();
      }
      if (!verification.verified) throw authenticationFailure();

      const previousCounter = Number(passkey.counter);
      const newCounter = Number(verification.authenticationInfo.newCounter);
      if (!Number.isSafeInteger(previousCounter) || previousCounter < 0) throw authenticationFailure();
      if (!Number.isSafeInteger(newCounter) || newCounter < 0) throw authenticationFailure();
      if (previousCounter > 0 && newCounter <= previousCounter) {
        throw new ApiError(401, "PASSKEY_COUNTER_REGRESSION", "The passkey counter did not advance");
      }

      const stepUpToken = await transaction(async (client) => {
        await assertCurrentAuthSession(user.id, authScope, client);
        const updated = await client.execute<{ affectedRows: number }>(
          `UPDATE user_passkeys
           SET counter = ?, device_type = ?, backed_up = ?, last_used_at = CURRENT_TIMESTAMP(3)
           WHERE id = ? AND user_id = ? AND counter = ?`,
          [
            newCounter,
            verification.authenticationInfo.credentialDeviceType,
            verification.authenticationInfo.credentialBackedUp,
            passkey.id,
            user.id,
            previousCounter
          ]
        );
        if (Number(updated.affectedRows) !== 1) {
          throw new ApiError(401, "PASSKEY_AUTHENTICATION_FAILED", "The passkey state changed during verification");
        }
        return createMfaStepUpSession(
          client,
          user.id,
          authScope.authVersion,
          authScope.sessionId,
          action,
          scopedResourceId
        );
      });
      res.json({ stepUpToken, expiresInSeconds: Math.floor(mfaStepUpLifetimeMs / 1000) });
    } catch (error) {
      next(error);
    }
  }
);

mfaRouter.post(
  "/totp/setup",
  requireAuth,
  accountReauthenticationRateLimit,
  validate({ body: currentPasswordSchema }),
  async (req, res, next) => {
    try {
      const user = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const expectedAuthVersion = authScope.authVersion;
      const { currentPassword, stepUpToken } = req.body as z.infer<typeof currentPasswordSchema>;
      const precheck = await precheckMfaReauthenticationPassword(user.id, currentPassword, stepUpToken);
      const secret = generateTotpSecret();
      const encrypted = encryptMfaSecret(secret, user.id, "setup");
      const setupToken = createOpaqueToken();
      const uri = buildTotpUri(user.username, secret);
      const qrCodeDataUrl = await QRCode.toDataURL(uri, {
        errorCorrectionLevel: "M",
        margin: 1,
        width: 240
      });

      const outcome = await transaction(async (client) => {
        await assertCurrentAuthSession(user.id, authScope, client);
        const lockedUser = await getAuthenticationUserForUpdate(client, user.id, expectedAuthVersion);
        await consumeMfaStepUpIfRequired(client, lockedUser.id, authScope, stepUpToken, "totp-setup");
        const failure = await mfaReauthenticationFailure(client, lockedUser, precheck, req);
        if (failure) return failure;
        await client.execute("DELETE FROM mfa_totp_setups WHERE user_id = ?", [lockedUser.id]);
        await client.execute(
          `INSERT INTO mfa_totp_setups
             (token_hash, user_id, secret_ciphertext, secret_iv, secret_tag, expires_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [
            hashOpaqueToken(setupToken),
            lockedUser.id,
            encrypted.ciphertext,
            encrypted.iv,
            encrypted.tag,
            expiresAt(totpSetupLifetimeMs)
          ]
        );
        return { ok: true as const };
      });
      if (!outcome.ok) throw outcome.error;

      res.json({ setupToken, secret, otpauthUri: uri, qrCodeDataUrl });
    } catch (error) {
      next(error);
    }
  }
);

mfaRouter.post(
  "/totp/verify",
  requireAuth,
  mfaSetupRateLimit,
  validate({ body: totpVerifySchema }),
  async (req, res, next) => {
    try {
      const user = requireUser(req.user);
      const sourceIp = getClientIpAddress(req);
      const authScope = requireRequestAuthScope(req);
      const expectedAuthVersion = authScope.authVersion;
      const { setupToken, code } = req.body as z.infer<typeof totpVerifySchema>;
      const setupTokenHash = hashOpaqueToken(setupToken);
      if (await isPermanentlyBlockedTotpIp(sourceIp, user.id)) {
        throw new ApiError(
          403,
          "TOTP_IP_PERMANENTLY_BLOCKED",
          "TOTP verification from this IP address is temporarily blocked for this account"
        );
      }

      const outcome = await transaction(async (client) => {
        await assertCurrentAuthSession(user.id, authScope, client);
        const lockedUser = await getAuthenticationUserForUpdate(client, user.id, expectedAuthVersion);
        if (await isPermanentlyBlockedTotpIp(sourceIp, lockedUser.id, client)) {
          return {
            ok: false as const,
            error: new ApiError(
              403,
              "TOTP_IP_PERMANENTLY_BLOCKED",
              "TOTP verification from this IP address is temporarily blocked for this account"
            )
          };
        }
        const setup = await client.queryOne<TotpSetupRow>(
          `SELECT token_hash, user_id, secret_ciphertext, secret_iv, secret_tag, expires_at
           FROM mfa_totp_setups
           WHERE token_hash = ? AND user_id = ? AND expires_at > CURRENT_TIMESTAMP(3)
           FOR UPDATE`,
          [setupTokenHash, lockedUser.id]
        );
        if (!setup) throw new ApiError(400, "TOTP_SETUP_EXPIRED", "The authenticator setup expired");

        const secret = decryptMfaSecret({
          ciphertext: setup.secret_ciphertext,
          iv: setup.secret_iv,
          tag: setup.secret_tag
        }, lockedUser.id, "setup");
        const matchedStep = findMatchingTotpStep(secret, code);
        if (matchedStep === null) {
          const attempt = await recordTotpIpFailure(lockedUser.id, sourceIp, client);
          if (attempt.blocked) {
            return {
              ok: false as const,
              error: new ApiError(
                403,
                "TOTP_IP_PERMANENTLY_BLOCKED",
                "TOTP verification from this IP address is temporarily blocked after too many invalid codes",
                { attempts: attempt.attempts, maxAttempts: attempt.maxAttempts }
              )
            };
          }
          return {
            ok: false as const,
            error: new ApiError(400, "INVALID_MFA_CODE", "The verification code is invalid")
          };
        }

        const bound = encryptMfaSecret(secret, lockedUser.id, "credential");
        await client.execute(
          `INSERT INTO user_totp_credentials
             (user_id, secret_ciphertext, secret_iv, secret_tag, last_used_step)
           VALUES (?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             secret_ciphertext = VALUES(secret_ciphertext),
             secret_iv = VALUES(secret_iv),
             secret_tag = VALUES(secret_tag),
             last_used_step = VALUES(last_used_step)`,
          [lockedUser.id, bound.ciphertext, bound.iv, bound.tag, matchedStep]
        );
        await client.execute("DELETE FROM mfa_totp_setups WHERE token_hash = ?", [setupTokenHash]);
        await clearTotpIpFailures(lockedUser.id, sourceIp, client);
        return { ok: true as const, session: await rotateAuthenticationCredentials(client, lockedUser, req) };
      });
      if (!outcome.ok) throw outcome.error;

      issueRotatedAuthenticationSession(res, outcome.session);
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  }
);

mfaRouter.delete(
  "/totp",
  requireAuth,
  accountReauthenticationRateLimit,
  validate({ body: currentPasswordSchema }),
  async (req, res, next) => {
    try {
      const user = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const expectedAuthVersion = authScope.authVersion;
      const { currentPassword, stepUpToken } = req.body as z.infer<typeof currentPasswordSchema>;
      const precheck = await precheckMfaReauthenticationPassword(user.id, currentPassword, stepUpToken);
      const outcome = await transaction(async (client) => {
        await assertCurrentAuthSession(user.id, authScope, client);
        const lockedUser = await getAuthenticationUserForUpdate(client, user.id, expectedAuthVersion);
        await consumeMfaStepUpIfRequired(client, lockedUser.id, authScope, stepUpToken, "totp-disable");
        const failure = await mfaReauthenticationFailure(client, lockedUser, precheck, req);
        if (failure) return failure;
        await client.execute("DELETE FROM user_totp_credentials WHERE user_id = ?", [lockedUser.id]);
        await usableMfaMethods(client, lockedUser.id, "removal");
        await client.execute("DELETE FROM mfa_totp_setups WHERE user_id = ?", [lockedUser.id]);
        return { ok: true as const, session: await rotateAuthenticationCredentials(client, lockedUser, req) };
      });
      if (!outcome.ok) throw outcome.error;

      issueRotatedAuthenticationSession(res, outcome.session);
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  }
);

// This QR code is a bookmark. The phone starts its own authenticated
// registration, with no account, session or challenge carried over from the PC.
mfaRouter.get("/passkeys/phone-setup.png", requireAuth, async (_req, res, next) => {
  try {
    const origin = env.PUBLIC_ORIGIN;
    if (!origin.startsWith("https://") || !webAuthnConfig.origins.includes(origin)) {
      res.sendStatus(404);
      return;
    }
    const png = await QRCode.toBuffer(`${origin}/#passkey-setup`, {
      type: "png", width: 256, margin: 4, errorCorrectionLevel: "M"
    });
    res.type("png").send(png);
  } catch (error) {
    next(error);
  }
});

mfaRouter.post(
  "/passkeys/options",
  requireAuth,
  accountReauthenticationRateLimit,
  validate({ body: passkeyOptionsSchema }),
  async (req, res, next) => {
    try {
      const user = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const expectedAuthVersion = authScope.authVersion;
      const { currentPassword, stepUpToken, name, registrationTarget } = req.body as z.infer<typeof passkeyOptionsSchema>;
      requireMlDsaSupport();
      const precheck = await precheckMfaReauthenticationPassword(user.id, currentPassword, stepUpToken);
      const outcome = await transaction(async (client) => {
        await assertCurrentAuthSession(user.id, authScope, client);
        const lockedUser = await getAuthenticationUserForUpdate(client, user.id, expectedAuthVersion);
        await consumeMfaStepUpIfRequired(client, lockedUser.id, authScope, stepUpToken, "passkey-register");
        const failure = await mfaReauthenticationFailure(client, lockedUser, precheck, req);
        if (failure) return failure;
        const existingPasskeys = await client.query<PasskeyRow>(
          `SELECT id, user_id, credential_id, webauthn_user_id, public_key, counter, transports,
                  device_type, backed_up, aaguid, name, created_at, updated_at, last_used_at
           FROM user_passkeys WHERE user_id = ?`,
          [lockedUser.id]
        );
        if (existingPasskeys.length >= maxPasskeysPerAccount) {
          throw new ApiError(409, "PASSKEY_LIMIT_REACHED", "Maximum number of passkeys reached for this account");
        }

        const options = await generateRegistrationOptions({
          rpName: webAuthnConfig.rpName,
          rpID: webAuthnConfig.rpID,
          userName: lockedUser.username,
          userDisplayName: getWebAuthnUserDisplayName(lockedUser.name, lockedUser.username),
          userID: Buffer.from(lockedUser.id, "utf8"),
          attestationType: "none",
          supportedAlgorithmIDs: mlDsaAlgorithmIDs,
          excludeCredentials: existingPasskeys.filter(key => mlDsaVariant(key.public_key)).map((passkey) => ({
            id: toBase64Url(passkey.credential_id),
            transports: parseTransports(passkey.transports)
          })),
          // WebAuthn Level 3 defines the "hybrid" hint for a phone/tablet
          // authenticator reached from another client device. SimpleWebAuthn
          // maps remoteDevice to hints:["hybrid"] and also supplies the
          // cross-platform attachment fallback for older browsers.
          ...(registrationTarget === "remote"
            ? {
                preferredAuthenticatorType: "remoteDevice" as const,
                timeout: passkeyRegistrationTimeoutMs
              }
            : {}),
          authenticatorSelection: {
            residentKey: "required",
            userVerification: "required"
          }
        });

        const challengeToken = await createChallenge(
          client,
          lockedUser.id,
          "registration",
          options.challenge,
          null,
          {
            name,
            webauthnUserId: options.user.id,
            authVersion: expectedAuthVersion,
            registrationTarget
          }
        );
        return { ok: true as const, options, challengeToken };
      });
      if (!outcome.ok) throw outcome.error;

      res.json({ options: outcome.options, challengeToken: outcome.challengeToken });
    } catch (error) {
      next(error);
    }
  }
);

mfaRouter.post(
  "/passkeys",
  requireAuth,
  mfaSetupRateLimit,
  validate({ body: passkeyRegistrationSchema }),
  async (req, res, next) => {
    try {
      const user = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const expectedAuthVersion = authScope.authVersion;
      const { challengeToken, response } = req.body as z.infer<typeof passkeyRegistrationSchema>;
      const challenge = await consumeChallenge(challengeToken, user.id, "registration", null);
      const metadata = parseMetadata(challenge.metadata);
      if (Number(metadata.authVersion) !== expectedAuthVersion) {
        throw new ApiError(400, "WEBAUTHN_CHALLENGE_EXPIRED", "The passkey challenge expired");
      }

      const registrationFailure = () =>
        new ApiError(400, "PASSKEY_REGISTRATION_FAILED", "The passkey could not be verified");
      assertMatchingCredentialIds(response, registrationFailure);
      requireMlDsaSupport();

      let verification;
      try {
        verification = await verifyRegistrationResponse({
          supportedAlgorithmIDs: mlDsaAlgorithmIDs,
          response: response as RegistrationResponseJSON,
          expectedChallenge: challenge.challenge,
          expectedOrigin: webAuthnConfig.origins,
          expectedRPID: webAuthnConfig.rpID,
          requireUserVerification: true
        });
      } catch {
        throw registrationFailure();
      }

      if (!verification.verified) throw registrationFailure();

      const { credential, credentialDeviceType, credentialBackedUp, aaguid } = verification.registrationInfo;
      const variant = mlDsaVariant(credential.publicKey);
      if (
        !variant || credential.id !== response.id
        || (response.response.publicKeyAlgorithm !== undefined && response.response.publicKeyAlgorithm !== variant.id)
      ) {
        throw registrationFailure();
      }
      const name = typeof metadata.name === "string" ? metadata.name : "Passkey";
      const webauthnUserId = typeof metadata.webauthnUserId === "string"
        ? decodeBase64UrlStrict(metadata.webauthnUserId, maxUserHandleBytes, registrationFailure)
        : Buffer.from(user.id, "utf8");
      const id = createId("pky");

      const result = await transaction(async (client) => {
        await assertCurrentAuthSession(user.id, authScope, client);
        const lockedUser = await getAuthenticationUserForUpdate(client, user.id, expectedAuthVersion);
        const countRow = await client.queryOne<{ total: number }>(
          "SELECT COUNT(*) AS total FROM user_passkeys WHERE user_id = ?",
          [lockedUser.id]
        );
        if (Number(countRow?.total ?? 0) >= maxPasskeysPerAccount) {
          throw new ApiError(409, "PASSKEY_LIMIT_REACHED", "Maximum number of passkeys reached for this account");
        }
        try {
          await client.execute(
            `INSERT INTO user_passkeys
               (id, user_id, credential_id, webauthn_user_id, public_key, counter, transports,
                device_type, backed_up, aaguid, name)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              id,
              lockedUser.id,
              decodeBase64UrlStrict(credential.id, maxCredentialIdBytes, registrationFailure),
              webauthnUserId,
              Buffer.from(credential.publicKey),
              credential.counter,
              serializeTransports(credential.transports),
              credentialDeviceType,
              credentialBackedUp,
              aaguid || null,
              name
            ]
          );
        } catch (error) {
          if (isDuplicatePasskeyEntryError(error)) throw registrationFailure();
          throw error;
        }

        const passkey = await client.queryOne<PasskeyRow>(
          `SELECT id, user_id, credential_id, webauthn_user_id, public_key, counter, transports,
                  device_type, backed_up, aaguid, name, created_at, updated_at, last_used_at
           FROM user_passkeys WHERE id = ? AND user_id = ?`,
          [id, lockedUser.id]
        );
        if (!passkey) throw new ApiError(500, "PASSKEY_CREATE_FAILED", "The passkey was not saved");
        const session = await rotateAuthenticationCredentials(client, lockedUser, req);
        return { passkey, session };
      });

      issueRotatedAuthenticationSession(res, result.session);
      res.status(201).json({ passkey: toPublicPasskey(result.passkey) });
    } catch (error) {
      next(error);
    }
  }
);

mfaRouter.patch(
  "/passkeys/:id",
  requireAuth,
  accountReauthenticationRateLimit,
  validate({ params: passkeyIdParamsSchema, body: passkeyRenameSchema }),
  async (req, res, next) => {
    try {
      const user = requireUser(req.user);
      const { id } = req.params as z.infer<typeof passkeyIdParamsSchema>;
      const authScope = requireRequestAuthScope(req);
      const { name, currentPassword, stepUpToken } = req.body as z.infer<typeof passkeyRenameSchema>;
      const precheck = await precheckMfaReauthenticationPassword(user.id, currentPassword, stepUpToken);
      const outcome = await transaction(async (client) => {
        await assertCurrentAuthSession(user.id, authScope, client);
        const lockedUser = await getAuthenticationUserForUpdate(client, user.id, authScope.authVersion);
        await consumeMfaStepUpIfRequired(client, lockedUser.id, authScope, stepUpToken, "passkey-rename", id);
        const failure = await mfaReauthenticationFailure(client, lockedUser, precheck, req);
        if (failure) return failure;
        const passkey = await client.queryOne<{ id: string }>(
          "SELECT id FROM user_passkeys WHERE id = ? AND user_id = ? FOR UPDATE",
          [id, lockedUser.id]
        );
        if (!passkey) throw new ApiError(404, "PASSKEY_NOT_FOUND", "Passkey not found");
        await client.execute(
          "UPDATE user_passkeys SET name = ? WHERE id = ? AND user_id = ?",
          [name, id, lockedUser.id]
        );
        return { ok: true as const };
      });
      if (!outcome.ok) throw outcome.error;
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  }
);

mfaRouter.delete(
  "/passkeys/:id",
  requireAuth,
  accountReauthenticationRateLimit,
  validate({ params: passkeyIdParamsSchema, body: currentPasswordSchema }),
  async (req, res, next) => {
    try {
      const user = requireUser(req.user);
      const authScope = requireRequestAuthScope(req);
      const expectedAuthVersion = authScope.authVersion;
      const { id } = req.params as z.infer<typeof passkeyIdParamsSchema>;
      const { currentPassword, stepUpToken } = req.body as z.infer<typeof currentPasswordSchema>;
      const precheck = await precheckMfaReauthenticationPassword(user.id, currentPassword, stepUpToken);
      const outcome = await transaction(async (client) => {
        await assertCurrentAuthSession(user.id, authScope, client);
        const lockedUser = await getAuthenticationUserForUpdate(client, user.id, expectedAuthVersion);
        await consumeMfaStepUpIfRequired(client, lockedUser.id, authScope, stepUpToken, "passkey-delete", id);
        const failure = await mfaReauthenticationFailure(client, lockedUser, precheck, req);
        if (failure) return failure;
        const result = await client.execute<{ affectedRows: number }>(
          "DELETE FROM user_passkeys WHERE id = ? AND user_id = ?",
          [id, lockedUser.id]
        );
        if (Number(result.affectedRows) !== 1) {
          throw new ApiError(404, "PASSKEY_NOT_FOUND", "Passkey not found");
        }
        await usableMfaMethods(client, lockedUser.id, "removal");
        return { ok: true as const, session: await rotateAuthenticationCredentials(client, lockedUser, req) };
      });
      if (!outcome.ok) throw outcome.error;

      issueRotatedAuthenticationSession(res, outcome.session);
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  }
);

mfaRouter.post(
  "/login/totp",
  requireSameOriginBrowserRequest,
  requireJsonRequestBody,
  mfaLoginIpRateLimit,
  mfaLoginTokenRateLimit,
  validate({ body: mfaLoginTotpSchema }),
  requireActiveMfaLoginSession,
  mfaLoginAccountRateLimit,
  async (req, res, next) => {
    const { mfaToken, code } = req.body as z.infer<typeof mfaLoginTotpSchema>;
    try {
      const sourceIp = getClientIpAddress(req);
      const binding = requireMfaCeremonyBinding(req);
      const pendingSession = res.locals.mfaLoginSession as MfaSessionRow;
      await enforceMfaLoginCountryAccess(pendingSession);
      // Fast rejection is only an optimization. The authoritative gate below
      // holds the account lock through code evaluation AND failure persistence.
      if (await isPermanentlyBlockedTotpIp(pendingSession.source_ip, pendingSession.user_id)) {
        throw new ApiError(403, "TOTP_IP_PERMANENTLY_BLOCKED", "TOTP verification from this IP address is temporarily blocked for this account");
      }
      const result = await transaction(async (client) => {
        // A common user-row lock serializes all sessions and application nodes.
        // Lock it before session/credential/block rows to retain lock ordering.
        const loginUser = await getLoginUserForUpdate(client, pendingSession.user_id);
        if (await isPermanentlyBlockedTotpIp(pendingSession.source_ip, pendingSession.user_id, client)) {
          throw new ApiError(403, "TOTP_IP_PERMANENTLY_BLOCKED", "TOTP verification from this IP address is temporarily blocked for this account");
        }
        const activeSession = await reserveMfaAttempt(mfaToken, sourceIp, binding, client);
        if (activeSession.user_id !== loginUser.id) {
          throw new ApiError(401, "MFA_SESSION_EXPIRED", "The two-step verification session expired");
        }
        const credential = await client.queryOne<TotpCredentialRow>(
          `SELECT user_id, secret_ciphertext, secret_iv, secret_tag, last_used_step
           FROM user_totp_credentials WHERE user_id = ? FOR UPDATE`,
          [activeSession.user_id]
        );
        if (!credential) {
          await recordLoginAttempt(activeSession.user_id, activeSession.source_ip, "FAILURE", client);
          return { error: new ApiError(400, "MFA_METHOD_UNAVAILABLE", "TOTP is not available for this account") };
        }

        // Return expected failures from the transaction, rather than throwing:
        // throwing would roll back both the attempt reservation and IP block.
        const failVerification = async (error: ApiError) => {
          const attempt = await recordTotpIpFailure(activeSession.user_id, activeSession.source_ip, client);
          await recordLoginAttempt(activeSession.user_id, activeSession.source_ip, attempt.blocked ? "LOCKED" : "FAILURE", client);
          return {
            error: attempt.blocked
              ? new ApiError(403, "TOTP_IP_PERMANENTLY_BLOCKED", "TOTP verification from this IP address is temporarily blocked after too many invalid codes", {
                attempts: attempt.attempts, maxAttempts: attempt.maxAttempts
              })
              : error
          };
        };
        const secret = decryptMfaSecret({
          ciphertext: credential.secret_ciphertext,
          iv: credential.secret_iv,
          tag: credential.secret_tag
        }, activeSession.user_id, "credential");
        const matchedStep = findMatchingTotpStep(secret, code);
        if (matchedStep === null) {
          return failVerification(new ApiError(401, "INVALID_MFA_CODE", "The verification code is invalid"));
        }
        if (credential.last_used_step !== null && Number(credential.last_used_step) >= matchedStep) {
          return failVerification(new ApiError(401, "MFA_CODE_REUSED", "The verification code was already used"));
        }

        const updated = await client.execute<{ affectedRows: number }>(
          `UPDATE user_totp_credentials
           SET last_used_step = ?
           WHERE user_id = ? AND (last_used_step IS NULL OR last_used_step < ?)`,
          [matchedStep, activeSession.user_id, matchedStep]
        );
        if (Number(updated.affectedRows) !== 1) {
          return failVerification(new ApiError(401, "MFA_CODE_REUSED", "The verification code was already used"));
        }
        await upgradeTotpCredential(client, activeSession.user_id, secret, credential);
        await clearTotpIpFailures(activeSession.user_id, activeSession.source_ip, client);
        await recordLoginAttempt(activeSession.user_id, activeSession.source_ip, "SUCCESS", client);
        await completeMfaSession(client, mfaToken, activeSession.user_id, binding);
        return createMfaLoginResult(loginUser, req, client);
      });

      if ("error" in result) throw result.error;
      await clearPasswordLoginAccountLimit(result.user.username);
      clearMfaCeremonyBinding(res);
      setAuthSessionCookie(res, result.token);
      res.json({ user: result.user });
    } catch (error) {
      next(error);
    }
  }
);

mfaRouter.post(
  "/login/passkey/options",
  requireSameOriginBrowserRequest,
  requireJsonRequestBody,
  mfaLoginOptionsIpRateLimit,
  mfaLoginTokenRateLimit,
  validate({ body: mfaTokenSchema }),
  requireActiveMfaLoginSession,
  mfaLoginOptionsAccountRateLimit,
  async (req, res, next) => {
    try {
      const { mfaToken } = req.body as z.infer<typeof mfaTokenSchema>;
      const binding = requireMfaCeremonyBinding(req);
      const session = res.locals.mfaLoginSession as MfaSessionRow;
      await enforceCountryLoginPolicy(session.user_id, undefined, session.source_ip);
      const options = await passkeyAuthenticationOptions(db, session.user_id);
      const contextHash = hashOpaqueToken(mfaToken);
      const challengeToken = await createChallenge(
        db,
        session.user_id,
        "authentication",
        options.challenge,
        contextHash,
        null
      );
      res.json({ options, challengeToken });
    } catch (error) {
      next(error);
    }
  }
);

mfaRouter.post(
  "/login/passkey/verify",
  requireSameOriginBrowserRequest,
  requireJsonRequestBody,
  mfaLoginIpRateLimit,
  mfaLoginTokenRateLimit,
  validate({ body: passkeyLoginVerifySchema }),
  requireActiveMfaLoginSession,
  mfaLoginAccountRateLimit,
  async (req, res, next) => {
    const { mfaToken, challengeToken, response } = req.body as z.infer<typeof passkeyLoginVerifySchema>;
    let session: MfaSessionRow | undefined;
    try {
      const sourceIp = getClientIpAddress(req);
      const binding = requireMfaCeremonyBinding(req);
      const pendingSession = res.locals.mfaLoginSession as MfaSessionRow;
      await enforceMfaLoginCountryAccess(pendingSession);
      const activeSession = await reserveMfaAttempt(mfaToken, sourceIp, binding);
      session = activeSession;
      const contextHash = hashOpaqueToken(mfaToken);
      const challenge = await consumeChallenge(challengeToken, activeSession.user_id, "authentication", contextHash);
      const authenticationFailure = () =>
        new ApiError(401, "PASSKEY_AUTHENTICATION_FAILED", "The passkey could not be verified");
      const credentialId = assertMatchingCredentialIds(response, authenticationFailure);
      const passkey = await db.queryOne<PasskeyRow>(
        `SELECT id, user_id, credential_id, webauthn_user_id, public_key, counter, transports,
                device_type, backed_up, aaguid, name, created_at, updated_at, last_used_at
         FROM user_passkeys WHERE user_id = ? AND credential_id = ?`,
        [activeSession.user_id, credentialId]
      );
      if (!passkey) {
        throw new ApiError(401, "PASSKEY_NOT_FOUND", "The passkey is not registered for this account");
      }
      if (response.response.userHandle) {
        const userHandle = decodeBase64UrlStrict(
          response.response.userHandle,
          maxUserHandleBytes,
          authenticationFailure
        );
        if (!equalBytes(userHandle, passkey.webauthn_user_id)) throw authenticationFailure();
      }

      let verification;
      try {
        verification = await verifyMlDsaAssertion({
          response: response as AuthenticationResponseJSON,
          expectedChallenge: challenge.challenge,
          expectedOrigin: webAuthnConfig.origins,
          expectedRPID: webAuthnConfig.rpID,
          credential: {
            id: toBase64Url(passkey.credential_id),
            publicKey: new Uint8Array(passkey.public_key),
            counter: Number(passkey.counter),
            transports: parseTransports(passkey.transports)
          },
          requireUserVerification: true
        });
      } catch {
        throw new ApiError(401, "PASSKEY_AUTHENTICATION_FAILED", "The passkey could not be verified");
      }
      if (!verification.verified) {
        throw new ApiError(401, "PASSKEY_AUTHENTICATION_FAILED", "The passkey could not be verified");
      }

      const previousCounter = Number(passkey.counter);
      const newCounter = Number(verification.authenticationInfo.newCounter);
      if (!Number.isSafeInteger(previousCounter) || previousCounter < 0) throw authenticationFailure();
      if (!Number.isSafeInteger(newCounter) || newCounter < 0) throw authenticationFailure();
      if (previousCounter > 0 && newCounter <= previousCounter) {
        throw new ApiError(401, "PASSKEY_COUNTER_REGRESSION", "The passkey counter did not advance");
      }

      const result = await transaction(async (client) => {
        const loginUser = await getLoginUserForUpdate(client, activeSession.user_id);
        const updated = await client.execute<{ affectedRows: number }>(
          `UPDATE user_passkeys
           SET counter = ?, device_type = ?, backed_up = ?, last_used_at = CURRENT_TIMESTAMP(3)
           WHERE id = ? AND user_id = ? AND counter = ?`,
          [
            newCounter,
            verification.authenticationInfo.credentialDeviceType,
            verification.authenticationInfo.credentialBackedUp,
            passkey.id,
            activeSession.user_id,
            previousCounter
          ]
        );
        if (Number(updated.affectedRows) !== 1) {
          throw new ApiError(401, "PASSKEY_AUTHENTICATION_FAILED", "The passkey state changed during verification");
        }
        await recordLoginAttempt(activeSession.user_id, activeSession.source_ip, "SUCCESS", client);
        await completeMfaSession(client, mfaToken, activeSession.user_id, binding);
        return createMfaLoginResult(loginUser, req, client);
      });

      await clearPasswordLoginAccountLimit(result.user.username);
      clearMfaCeremonyBinding(res);
      setAuthSessionCookie(res, result.token);
      res.json({ user: result.user });
    } catch (error) {
      if (
        session
        && error instanceof ApiError
        && [
          "WEBAUTHN_CHALLENGE_EXPIRED",
          "PASSKEY_NOT_FOUND",
          "PASSKEY_AUTHENTICATION_FAILED",
          "PASSKEY_COUNTER_REGRESSION"
        ].includes(error.code)
      ) {
        await recordReservedMfaFailure(session);
      }
      next(error);
    }
  }
);
