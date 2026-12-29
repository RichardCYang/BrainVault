import { createHash, randomBytes } from "node:crypto";
import { SettingsService } from "@simplewebauthn/server";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import QRCode from "qrcode";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { env } from "../src/config/env.js";
import { hashPassword, signAuthToken } from "../src/lib/auth.js";
import { webAuthnConfig } from "../src/lib/mfa.js";
import { authSessionCookieName } from "../src/lib/session-cookie.js";
import { createPasskeyFixture } from "./helpers/passkey.js";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("../src/lib/db.js", () => ({
  db,
  transaction: (run: (client: typeof db) => unknown) => run(db)
}));

const origin = "http://localhost:4000";
const currentPassword = "correct-password-123";
const user = {
  id: "usr_enroll", username: "enroll", auth_version: 1, country_login_mode: "OFF",
  password_hash: await hashPassword(currentPassword)
};
const cookie = `${authSessionCookieName}=${signAuthToken({ sub: user.id, username: user.username, authVersion: 1 })}`;
const base = "/api/auth/mfa/passkeys";
const post = (url: string) => request(createApp()).post(url).set("Origin", origin).set("Cookie", cookie);

function registration(challenge: string, publicKey: Buffer) {
  const credentialId = randomBytes(32);
  const id = credentialId.toString("base64url");
  const client = JSON.stringify({ type: "webauthn.create", origin, challenge, crossOrigin: false });
  const authData = Buffer.concat([
    createHash("sha256").update("localhost").digest(),
    Buffer.from([0x45]), // UP, UV and attested credential data
    Buffer.alloc(4 + 16), // counter and AAGUID
    Buffer.from([0, credentialId.length]), credentialId, publicKey
  ]);
  const attestation = isoCBOR.encode(new Map<string, string | Buffer | Map<never, never>>([
    ["fmt", "none"], ["attStmt", new Map<never, never>()], ["authData", authData]
  ]));
  return {
    id, rawId: id, type: "public-key", clientExtensionResults: {},
    response: {
      clientDataJSON: Buffer.from(client).toString("base64url"),
      attestationObject: Buffer.from(attestation).toString("base64url")
    }
  };
}

let existingKeys: { credential_id: Buffer; public_key: Buffer; transports: string }[];

beforeEach(() => {
  let challenge: { challenge: unknown; metadata: unknown; context: unknown } | undefined;
  let saved: unknown;
  existingKeys = [];
  db.query.mockReset().mockResolvedValue(existingKeys);
  db.queryOne.mockReset().mockImplementation(async (sql: string, params: unknown[]) => {
    if (sql.includes("FROM users WHERE id")) return user;
    if (sql.includes("FROM user_auth_sessions")) return { id: params[0] };
    if (sql.includes("FROM webauthn_challenges")) return challenge?.context === params[3] ? challenge : undefined;
    if (sql.includes("FROM mfa_step_up_sessions")) return { token_hash: params[0] };
    if (sql.includes("AS passkey_count")) return { totp_enabled: 0, passkey_count: existingKeys.length };
    if (sql.includes("COUNT(*) AS total")) return { total: existingKeys.length };
    if (sql.includes("FROM user_passkeys")) return saved;
  });
  db.execute.mockReset().mockImplementation(async (sql: string, params: unknown[]) => {
    if (sql.includes("INSERT INTO webauthn_challenges")) challenge = { challenge: params[3], metadata: params[5], context: params[4] };
    if (sql.includes("INSERT INTO user_passkeys")) saved = { id: params[0], public_key: params[4] };
    return { affectedRows: 1 };
  });
});

afterEach(() => vi.restoreAllMocks());

it("only accepts a registration challenge in its originating session", async () => {
  const { body } = await post(base + "/options").send({ currentPassword, name: "Key" }).expect(200);
  const response = registration(body.options.challenge, createPasskeyFixture("ec").publicKey);
  const data = { challengeToken: body.challengeToken, response };
  const other = signAuthToken({ sub: user.id, username: user.username, authVersion: 1, sessionId: "ses_second" });
  const rejected = await request(createApp()).post(base).set("Origin", origin)
    .set("Cookie", `${authSessionCookieName}=${other}`).send(data).expect(400);
  expect(rejected.body.error.code).toBe("WEBAUTHN_CHALLENGE_EXPIRED");
  await post(base).send(data).expect(201);
});

it("only offers a phone setup link for an authenticated HTTPS WebAuthn site", async () => {
  const path = base + "/phone-setup.png";
  await request(createApp()).get(path).expect(401);
  await request(createApp()).get(path).set("Cookie", cookie).expect(404);
  const site = "https://notes.example.com";
  const previousOrigin = env.PUBLIC_ORIGIN;
  const previousOrigins = webAuthnConfig.origins;
  try {
    env.PUBLIC_ORIGIN = site;
    await request(createApp()).get(path).set("Cookie", cookie).expect(404);
    webAuthnConfig.origins = [site];
    const result = await request(createApp()).get(path).set("Cookie", cookie)
      .expect("Content-Type", /image\/png/).expect("Cache-Control", /no-store/).expect(200);
    const expected = await QRCode.toBuffer(site + "/#passkey-setup", {
      type: "png", width: 256, margin: 4, errorCorrectionLevel: "M"
    });
    expect(result.body.equals(expected)).toBe(true);
    expect(db.execute).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO webauthn_challenges"), expect.anything());
  } finally {
    env.PUBLIC_ORIGIN = previousOrigin;
    webAuthnConfig.origins = previousOrigins;
  }
});

it("supports existing security keys and new ceremonies without ML-DSA runtime support", async () => {
  vi.spyOn(SettingsService, "runtimeSupportsPQC").mockReturnValue(false);
  const credentialId = randomBytes(32);
  existingKeys.push({
    credential_id: credentialId, public_key: createPasskeyFixture("ec").publicKey, transports: "usb,nfc"
  });
  const status = await request(createApp()).get("/api/auth/mfa/status").set("Cookie", cookie).expect(200);
  expect(status.body).toMatchObject({ webAuthnAvailable: true, passkeys: [{ algorithm: "ES256" }] });
  await post(base + "/options").send({ currentPassword, name: "Key" }).expect(403);
  const stepUpToken = randomBytes(32).toString("base64url");
  const { body } = await post(base + "/options").send({ currentPassword, name: "Key", stepUpToken }).expect(200);
  expect(body.options.excludeCredentials).toEqual([
    { id: credentialId.toString("base64url"), type: "public-key", transports: ["usb", "nfc"] }
  ]);
  const response = registration(body.options.challenge, createPasskeyFixture("ec").publicKey);
  Object.assign(response.response, { publicKeyAlgorithm: -7, transports: ["usb", "nfc"] });
  await post(base).send({ challengeToken: body.challengeToken, response }).expect(201);
  await post("/api/auth/passkey/options").send({}).expect(200);
});

describe("WebAuthn registration", () => {
  it.each([
    ["automatic", "ec", "ES256"],
    ["automatic", "ed25519", "EdDSA"],
    ["automatic", "rsa", "RS256"],
    ["remote", "ec", "ES256"]
  ] as const)("registers a %s %s credential", async (registrationTarget, keyType, algorithm) => {
    const { body } = await post(base + "/options").send({ currentPassword, name: "Key", registrationTarget }).expect(200);
    const remote = registrationTarget === "remote";
    expect(body.options.pubKeyCredParams.map((p: { alg: number }) => p.alg)).toEqual(
      remote ? [-7, -257] : [-8, -7, -257]
    );
    expect(body.options.authenticatorSelection).toMatchObject({ residentKey: "required", userVerification: "required" });
    const { publicKey } = createPasskeyFixture(keyType);
    const response = registration(body.options.challenge, publicKey);
    if (remote) {
      expect(body.options).toMatchObject({
        hints: ["hybrid"], timeout: 240_000, attestation: "none",
        authenticatorSelection: { authenticatorAttachment: "cross-platform" }
      });
      Object.assign(response, { authenticatorAttachment: "cross-platform", clientExtensionResults: { credProps: { rk: true } } });
      Object.assign(response.response, { transports: ["hybrid"] });
    } else {
      expect(body.options.authenticatorSelection.authenticatorAttachment).toBeUndefined();
      Object.assign(response.response, { transports: ["usb", "nfc"] });
    }
    const result = await post(base).send({ challengeToken: body.challengeToken, response }).expect(201);
    expect(result.body.passkey.algorithm).toBe(algorithm);
    expect(db.execute).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO user_passkeys"),
      expect.arrayContaining([publicKey, remote ? "hybrid" : "usb,nfc"]));
  });

  it.each([
    ["a reported algorithm that differs from the attested key", "ec", -257],
    ["an algorithm absent from the QR options", "ed25519", -8]
  ] as const)("rejects %s", async (_, keyType, publicKeyAlgorithm) => {
    const { body } = await post(base + "/options").send({ currentPassword, name: "Key", registrationTarget: "remote" }).expect(200);
    const response = registration(body.options.challenge, createPasskeyFixture(keyType).publicKey);
    Object.assign(response.response, { publicKeyAlgorithm, transports: ["hybrid"] });
    const result = await post(base).send({ challengeToken: body.challengeToken, response }).expect(400);
    expect(result.body.error.code).toBe("PASSKEY_REGISTRATION_FAILED");
    expect(db.execute).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO user_passkeys"), expect.anything());
  });

  it.each([
    ["wrong key type", 1, 32],
    ["truncated coordinate", 2, 31]
  ] as const)("rejects an ES256 key with a %s", async (_, type, length) => {
    const { body } = await post(base + "/options").send({ currentPassword, name: "Key" }).expect(200);
    const key = isoCBOR.encode(new Map<number, number | Buffer>([
      [1, type], [3, -7], [-1, 1], [-2, randomBytes(length)], [-3, randomBytes(32)]
    ]));
    const response = registration(body.options.challenge, Buffer.from(key));
    const result = await post(base).send({ challengeToken: body.challengeToken, response }).expect(400);
    expect(result.body.error.code).toBe("PASSKEY_REGISTRATION_FAILED");
    expect(db.execute).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO user_passkeys"), expect.anything());
  });
});
