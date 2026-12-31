import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual
} from "node:crypto";
import { env, webAuthnOrigins } from "../config/env.js";
import { hmacKeys } from "./hmac-keys.js";

const base32Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const totpDigits = 6;
const totpPeriodSeconds = 30;

export type EncryptedSecret = {
  ciphertext: string;
  iv: string;
  tag: string;
};

function getEncryptionKey() {
  return createHash("sha256")
    .update("brainvault:mfa:encryption:v1\0")
    .update(env.MFA_ENCRYPTION_KEY)
    .digest();
}

type SecretPurpose = "setup" | "credential";

function secretContext(userId: string, purpose: SecretPurpose) {
  return Buffer.from(JSON.stringify(["brainvault:totp:v2", userId, purpose]));
}

export function encryptMfaSecret(secret: string, userId: string, purpose: SecretPurpose): EncryptedSecret {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", getEncryptionKey(), iv, { authTagLength: 16 });
  cipher.setAAD(secretContext(userId, purpose));
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return {
    ciphertext: "v2." + ciphertext.toString("base64url"),
    iv: iv.toString("base64url"),
    tag: cipher.getAuthTag().toString("base64url")
  };
}

export function decryptMfaSecret(encrypted: EncryptedSecret, userId: string, purpose: SecretPurpose) {
  // Unversioned rows are upgraded on successful verification. Never
  // retry a failed v2 authentication with legacy parameters.
  const bound = encrypted.ciphertext.startsWith("v2.");
  const body = bound ? encrypted.ciphertext.slice(3) : encrypted.ciphertext;
  if (!/^[A-Za-z0-9_-]+$/.test(body)) throw new Error("Invalid TOTP ciphertext");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    getEncryptionKey(),
    Buffer.from(encrypted.iv, "base64url"),
    { authTagLength: 16 }
  );
  if (bound) decipher.setAAD(secretContext(userId, purpose));
  decipher.setAuthTag(Buffer.from(encrypted.tag, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(body, "base64url")),
    decipher.final()
  ]).toString("utf8");
}

export function encodeBase32(bytes: Uint8Array) {
  let bits = 0;
  let value = 0;
  let result = "";

  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      result += base32Alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }

  if (bits > 0) result += base32Alphabet[(value << (5 - bits)) & 31];
  return result;
}

export function decodeBase32(value: string) {
  const normalized = value.toUpperCase().replace(/[\s=-]/g, "");
  let bits = 0;
  let buffer = 0;
  const bytes: number[] = [];

  for (const character of normalized) {
    const index = base32Alphabet.indexOf(character);
    if (index < 0) throw new Error("Invalid Base32 secret");
    buffer = (buffer << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((buffer >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }

  return Buffer.from(bytes);
}

export function generateTotpSecret() {
  return encodeBase32(randomBytes(20));
}

export function generateTotpCode(secret: string, timestampMs = Date.now()) {
  const step = Math.floor(timestampMs / 1000 / totpPeriodSeconds);
  return generateTotpCodeForStep(secret, step);
}

function generateTotpCodeForStep(secret: string, step: number) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac("sha1", decodeBase32(secret)).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(binary % 10 ** totpDigits).padStart(totpDigits, "0");
}

export function findMatchingTotpStep(
  secret: string,
  code: string,
  { timestampMs = Date.now(), window = env.MFA_TOTP_WINDOW_STEPS }: { timestampMs?: number; window?: number } = {}
) {
  const normalizedCode = code.trim();
  if (!/^\d{6}$/.test(normalizedCode)) return null;
  const currentStep = Math.floor(timestampMs / 1000 / totpPeriodSeconds);
  const supplied = Buffer.from(normalizedCode, "utf8");

  for (let offset = -window; offset <= window; offset += 1) {
    const step = currentStep + offset;
    const expected = Buffer.from(generateTotpCodeForStep(secret, step), "utf8");
    if (expected.length === supplied.length && timingSafeEqual(expected, supplied)) return step;
  }

  return null;
}

export function buildTotpUri(username: string, secret: string) {
  const issuer = env.WEBAUTHN_RP_NAME;
  const label = `${issuer}:${username}`;
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: "SHA1",
    digits: String(totpDigits),
    period: String(totpPeriodSeconds)
  });
  return `otpauth://totp/${encodeURIComponent(label)}?${params.toString()}`;
}

export function createOpaqueToken() {
  return randomBytes(32).toString("base64url");
}

export function signCeremonyBinding(name: string, token: string) {
  const signature = createHmac("sha256", hmacKeys.ceremony)
    .update(`brainvault:ceremony:v1\0${name}\0${token}`).digest("base64url");
  return `${token}.${signature}`;
}

export function verifyCeremonyBinding(name: string, value: string | null | undefined) {
  if (!value || !/^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/.test(value)) return null;
  const token = value.slice(0, 43);
  return timingSafeEqual(Buffer.from(value), Buffer.from(signCeremonyBinding(name, token))) ? token : null;
}

export function hashOpaqueToken(token: string) {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function toBase64Url(value: Buffer | Uint8Array) {
  return Buffer.from(value).toString("base64url");
}

export function fromBase64Url(value: string) {
  return Buffer.from(value, "base64url");
}

export const webAuthnConfig = {
  rpName: env.WEBAUTHN_RP_NAME,
  rpID: env.WEBAUTHN_RP_ID,
  origins: webAuthnOrigins
};
