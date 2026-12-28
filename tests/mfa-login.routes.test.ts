import { SettingsService } from "@simplewebauthn/server";
import { createPasskeyFixture } from "./helpers/passkey.js";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const database = vi.hoisted(() => ({
  query: vi.fn(),
  queryOne: vi.fn(),
  execute: vi.fn()
}));

vi.mock("../src/lib/db.js", () => ({
  db: database,
  transaction: async (fn: (client: unknown) => unknown) => fn(database)
}));

import { createApp } from "../src/app.js";
import { hashPassword } from "../src/lib/auth.js";

let user: Record<string, unknown>;

beforeEach(async () => {
  user = {
    id: "usr_mfa_login",
    username: "mfa-user",
    country_login_mode: "OFF",
    name: "MFA User",
    avatar_data: null,
    preferred_language: "ko",
    default_collection_icon: null,
    password_hash: await hashPassword("correct-password-123"),
    auth_version: 1,
    created_at: "2026-07-17T00:00:00.000Z",
    updated_at: "2026-07-17T00:00:00.000Z"
  };
  database.query.mockReset().mockResolvedValue([]);
  database.queryOne.mockReset();
  database.execute.mockReset().mockResolvedValue({ affectedRows: 1 });
});

function login(totp: boolean, keys: Buffer[]) {
  database.query.mockImplementation(async (sql: string) =>
    sql.includes("FROM user_passkeys") ? keys.map(public_key => ({ public_key })) : []
  );
  database.queryOne.mockImplementation(async (sql: string) => {
    if (sql.includes("FROM users WHERE")) return user;
    if (sql.includes("EXISTS(SELECT 1 FROM user_totp_credentials")) {
      return { totp_enabled: Number(totp), passkey_count: keys.length };
    }
    if (sql.includes("MAX(failed_attempts)")) return { failed_attempts: 0 };
    return undefined;
  });
  return request(createApp())
    .post("/api/auth/login")
    .set("Origin", "http://localhost:4000")
    .send({ username: "mfa-user", password: "correct-password-123" });
}

describe("MFA login gate", () => {
  it.skipIf(!SettingsService.runtimeSupportsPQC())("offers a registered ML-DSA factor alongside TOTP", async () => {
    const response = await login(true, [createPasskeyFixture().publicKey]).expect(200);
    expect(response.body).toMatchObject({
      mfaRequired: true,
      methods: { totp: true, passkey: true },
      expiresInSeconds: 300
    });
    expect(response.body.mfaToken).toEqual(expect.any(String));
    expect(response.body.token).toBeUndefined();
    expect(database.execute).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO mfa_login_sessions"),
      expect.any(Array)
    );
  });

  it("keeps TOTP available when only legacy passkeys are registered", async () => {
    const response = await login(true, [createPasskeyFixture("ec").publicKey]).expect(200);
    expect(response.body).toMatchObject({ mfaRequired: true, methods: { totp: true, passkey: false } });
  });

  it("never turns legacy-only MFA into password-only access", async () => {
    const response = await login(false, [createPasskeyFixture("ec").publicKey])
      .expect(SettingsService.runtimeSupportsPQC() ? 403 : 503);
    expect(response.body.error.code).toBe(SettingsService.runtimeSupportsPQC()
      ? "PASSKEY_REENROLLMENT_REQUIRED" : "PASSKEY_ML_DSA_UNAVAILABLE");
    expect(response.body.user).toBeUndefined();
    expect(response.headers["set-cookie"]).toBeUndefined();
  });

  it("issues a cookie-only session when no MFA method is configured", async () => {
    const response = await login(false, []).expect(200);
    expect(response.body.mfaRequired).toBeUndefined();
    expect(response.body.token).toBeUndefined();
    expect(response.body.user.username).toBe("mfa-user");
    const setCookie = response.headers["set-cookie"];
    const joinedSetCookie = Array.isArray(setCookie) ? setCookie.join(";") : setCookie;
    expect(joinedSetCookie).toContain("brainvault_session=");
    expect(joinedSetCookie).toContain("HttpOnly");
    expect(joinedSetCookie).toContain("SameSite=Strict");
  });
});
