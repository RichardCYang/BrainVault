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

beforeEach(() => {
  let challenge: unknown;
  let saved: unknown;
  db.query.mockReset().mockResolvedValue([]);
  db.queryOne.mockReset().mockImplementation(async (sql: string, params: unknown[]) => {
    if (sql.includes("FROM users WHERE id")) return user;
    if (sql.includes("FROM user_auth_sessions")) return { id: params[0] };
    if (sql.includes("FROM webauthn_challenges")) return challenge;
    if (sql.includes("AS passkey_count")) return { totp_enabled: 0, passkey_count: 0 };
    if (sql.includes("COUNT(*) AS total")) return { total: 0 };
    if (sql.includes("FROM user_passkeys")) return saved;
  });
  db.execute.mockReset().mockImplementation(async (sql: string, params: unknown[]) => {
    if (sql.includes("INSERT INTO webauthn_challenges")) challenge = { challenge: params[3], metadata: params[5] };
    if (sql.includes("INSERT INTO user_passkeys")) saved = { id: params[0], public_key: params[4] };
    return { affectedRows: 1 };
  });
});

afterEach(() => vi.restoreAllMocks());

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

it("does not begin registration or direct login without ML-DSA runtime support", async () => {
  vi.spyOn(SettingsService, "runtimeSupportsPQC").mockReturnValue(false);
  await post(base + "/options").send({ currentPassword, name: "Key" }).expect(503);
  await post("/api/auth/passkey/options").send({}).expect(503);
  expect(db.execute).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO webauthn_challenges"), expect.anything());
});

describe.skipIf(!SettingsService.runtimeSupportsPQC())("ML-DSA registration", () => {
  it.each(["totp", "passkeys/active"])("prevents removing %s when only inactive keys would remain", async path => {
    const legacy = { public_key: createPasskeyFixture("ec").publicKey };
    let removed = false;
    db.query.mockResolvedValue([legacy]);
    db.queryOne.mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.includes("FROM users WHERE id")) return user;
      if (sql.includes("FROM user_auth_sessions")) return { id: params[0] };
      if (sql.includes("FROM mfa_step_up_sessions")) return { token_hash: params[0] };
      if (sql.includes("AS passkey_count")) {
        return { totp_enabled: Number(path === "totp" && !removed), passkey_count: removed ? 1 : 2 };
      }
    });
    db.execute.mockImplementation(async (sql: string) => {
      if (/DELETE FROM user_(totp_credentials|passkeys)/.test(sql)) removed = true;
      return { affectedRows: 1 };
    });
    const { body } = await request(createApp()).delete("/api/auth/mfa/" + path)
      .set("Origin", origin).set("Cookie", cookie)
      .send({ currentPassword, stepUpToken: randomBytes(32).toString("base64url") }).expect(409);
    expect(body.error.code).toBe("PASSKEY_REENROLLMENT_REQUIRED");
    expect(removed).toBe(true);
    expect(db.execute).not.toHaveBeenCalledWith(expect.stringContaining("UPDATE users SET auth_version"), expect.anything());
  });

  it.each(["automatic", "remote"])("offers only ML-DSA for %s and saves an AKP credential", async registrationTarget => {
    const { body } = await post(base + "/options").send({ currentPassword, name: "Key", registrationTarget }).expect(200);
    expect(body.options.pubKeyCredParams.map((p: { alg: number }) => p.alg)).toEqual([-50, -49, -48]);
    const response = registration(body.options.challenge, createPasskeyFixture("ml-dsa-65").publicKey);
    if (registrationTarget === "remote") {
      expect(body.options).toMatchObject({
        hints: ["hybrid"], timeout: 240_000, attestation: "none",
        authenticatorSelection: {
          authenticatorAttachment: "cross-platform", residentKey: "required", userVerification: "required"
        }
      });
      Object.assign(response, { authenticatorAttachment: "cross-platform", clientExtensionResults: { credProps: { rk: true } } });
      Object.assign(response.response, { transports: ["hybrid"] });
    }
    const result = await post(base).send({ challengeToken: body.challengeToken, response }).expect(201);
    expect(result.body.passkey.algorithm).toBe("ML-DSA-65");
  });

  it("rejects a hybrid response when the reported ML-DSA algorithm differs from the attested key", async () => {
    const { body } = await post(base + "/options").send({ currentPassword, name: "Key", registrationTarget: "remote" }).expect(200);
    const response = registration(body.options.challenge, createPasskeyFixture("ml-dsa-65").publicKey);
    Object.assign(response.response, { publicKeyAlgorithm: -48, transports: ["hybrid"] });
    const result = await post(base).send({ challengeToken: body.challengeToken, response }).expect(400);
    expect(result.body.error.code).toBe("PASSKEY_REGISTRATION_FAILED");
    expect(db.execute).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO user_passkeys"), expect.anything());
  });

  it.each([
    ["ES256", () => createPasskeyFixture("ec").publicKey],
    ["wrong key type", () => malformedKey(2, 1312)],
    ["wrong key length", () => malformedKey(7, 32)]
  ] as const)("rejects %s even when the client reports ML-DSA-44", async (_, key) => {
    const { body } = await post(base + "/options").send({ currentPassword, name: "Key" }).expect(200);
    const response = registration(body.options.challenge, key());
    Object.assign(response.response, { publicKeyAlgorithm: -48 });
    const result = await post(base).send({ challengeToken: body.challengeToken, response }).expect(400);
    expect(result.body.error.code).toBe("PASSKEY_REGISTRATION_FAILED");
    expect(db.execute).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO user_passkeys"), expect.anything());
  });
});

function malformedKey(kty: number, size: number) {
  return Buffer.from(isoCBOR.encode(new Map<number, number | Buffer>([
    [1, kty], [3, -48], [-1, randomBytes(size)]
  ])));
}
