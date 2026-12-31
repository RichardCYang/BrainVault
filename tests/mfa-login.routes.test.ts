import request from "supertest";
import bcrypt from "bcryptjs";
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
import { env } from "../src/config/env.js";
import { getAuthTokenExpiresAt, hashPassword, needsPasswordRehash, verifyAuthToken } from "../src/lib/auth.js";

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

function login(totp: boolean, passkeyCount: number, failedAttempts = 0, password = "correct-password-123") {
  database.queryOne.mockImplementation(async (sql: string) => {
    if (sql.includes("FROM users WHERE")) return user;
    if (sql.includes("EXISTS(SELECT 1 FROM user_totp_credentials")) {
      return { totp_enabled: Number(totp), passkey_count: passkeyCount };
    }
    if (sql.includes("MAX(failed_attempts)")) return { failed_attempts: failedAttempts };
    return undefined;
  });
  return request(createApp())
    .post("/api/auth/login")
    .set("Origin", "http://localhost:4000")
    .send({ username: "mfa-user", password });
}

describe("MFA login gate", () => {
  it.each([false, true])("recommends a change and upgrades a verified legacy credential (MFA %s)", async (mfa) => {
    const oldHash = await bcrypt.hash("short", 4);
    user.password_hash = oldHash;
    const response = await login(mfa, 0, 0, "short").expect(200);
    expect(response.body.passwordChangeRecommended).toBe(true);
    expect(Boolean(response.body.mfaRequired)).toBe(mfa);
    if (mfa) expect(response.body.user).toBeUndefined();
    const update = database.execute.mock.calls.find(([sql]) => sql.includes("SET password_hash"));
    expect(update?.[0]).toContain("WHERE id = ? AND auth_version = ? AND BINARY password_hash = ?");
    expect(update?.[1].slice(1)).toEqual([user.id, user.auth_version, oldHash]);
    const upgraded = update![1][0];
    expect(bcrypt.getRounds(upgraded)).toBe(12);
    expect(await bcrypt.compare("short", upgraded)).toBe(true);
    expect(needsPasswordRehash(upgraded.replace("$12$", "$13$"))).toBe(false);
  });

  it("never upgrades a rejected credential or returns a policy hint on failure", async () => {
    user.password_hash = await bcrypt.hash("short", 4);
    const response = await login(false, 0, 0, "different").expect(401);
    expect(response.body.passwordChangeRecommended).toBeUndefined();
    expect(database.execute.mock.calls.some(([sql]) => sql.includes("SET password_hash"))).toBe(false);
  });

  it("does not start a session if the credential changed during the bcrypt upgrade", async () => {
    user.password_hash = await bcrypt.hash("short", 4);
    database.execute.mockImplementation(async (sql: string) => ({
      affectedRows: sql.includes("SET password_hash") ? 0 : 1
    }));
    const response = await login(false, 0, 0, "short").expect(401);
    expect(response.body.error.code).toBe("INVALID_CREDENTIALS");
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(database.execute.mock.calls.some(([sql]) => sql.includes("INTO user_auth_sessions"))).toBe(false);
  });

  it("uses the validated proxy address for the MFA session and rejects scoped headers", async () => {
    const { HTTPS_MODE, TRUST_PROXY_ADDRESSES } = env;
    try {
      env.HTTPS_MODE = "proxy";
      env.TRUST_PROXY_ADDRESSES = ["loopback"];
      const forwarded = (value: string) => login(true, 0)
        .set("X-Forwarded-Proto", "https").set("X-Forwarded-For", value);
      const invalid = await forwarded("fe80::1%eth0").expect(400);
      expect(invalid.body.error.code).toBe("INVALID_CLIENT_IP");
      expect(database.queryOne).not.toHaveBeenCalled();
      await forwarded("::ffff:198.51.100.2").expect(200);
      const session = database.execute.mock.calls.find(([sql]) => sql.includes("INSERT INTO mfa_login_sessions"));
      expect(session?.[1][2]).toBe("198.51.100.2");
    } finally {
      Object.assign(env, { HTTPS_MODE, TRUST_PROXY_ADDRESSES });
    }
  });

  it("applies country restrictions without changing password counters or starting an MFA ceremony", async () => {
    const previous = env.COUNTRY_POLICY_ALLOW_LOCAL_NETWORK;
    try {
      env.COUNTRY_POLICY_ALLOW_LOCAL_NETWORK = false;
      user.country_login_mode = "ALLOWLIST";
      database.query.mockResolvedValue([{ country_code: "KR" }]);
      for (const password of ["wrong-password-123", "correct-password-123"]) {
        const result = await login(true, 1, 100, password).expect(401);
        expect(result.body.error.code).toBe("INVALID_CREDENTIALS");
        expect(result.headers["set-cookie"]).toBeUndefined();
      }
      expect(database.execute.mock.calls.some(([sql]) => sql.includes("user_country_login_blocks"))).toBe(true);
      expect(database.execute.mock.calls.some(([sql]) => /failed_login_attempts|mfa_login_sessions/.test(sql))).toBe(false);
    } finally {
      env.COUNTRY_POLICY_ALLOW_LOCAL_NETWORK = previous;
    }
  });

  it("does not issue a ceremony cookie when MFA is locked", async () => {
    const result = await login(true, 1, 100).expect(429);
    expect(result.body.error.code).toBe("MFA_TEMPORARILY_LOCKED");
    expect(result.headers["set-cookie"]).toBeUndefined();
  });
  it("offers a registered passkey alongside TOTP", async () => {
    const response = await login(true, 1).expect(200);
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

  it("offers only TOTP when no passkey is registered", async () => {
    const response = await login(true, 0).expect(200);
    expect(response.body).toMatchObject({ mfaRequired: true, methods: { totp: true, passkey: false } });
    expect(database.execute).not.toHaveBeenCalledWith(expect.stringContaining("INTO user_auth_sessions"), expect.anything());
  });

  it("requires a registered passkey when it is the only second factor", async () => {
    const response = await login(false, 1).expect(200);
    expect(response.body).toMatchObject({ mfaRequired: true, methods: { totp: false, passkey: true } });
    expect(response.body.user).toBeUndefined();
    expect(database.execute).not.toHaveBeenCalledWith(expect.stringContaining("INTO user_auth_sessions"), expect.anything());
  });

  it("withholds the cookie if the new device session could not be registered", async () => {
    database.execute.mockImplementation(async (sql: string) => ({
      affectedRows: sql.includes("INTO user_auth_sessions") ? 0 : 1
    }));
    const response = await login(false, 0).expect(500);
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(response.body.user).toBeUndefined();
  });

  it("issues a cookie-only session when no MFA method is configured", async () => {
    const response = await login(false, 0).expect(200);
    expect(response.body.passwordChangeRecommended).toBe(false);
    expect(database.execute.mock.calls.some(([sql]) => sql.includes("SET password_hash"))).toBe(false);
    expect(response.body.mfaRequired).toBeUndefined();
    expect(response.body.token).toBeUndefined();
    expect(response.body.user.username).toBe("mfa-user");
    const setCookie = response.headers["set-cookie"];
    const joinedSetCookie = Array.isArray(setCookie) ? setCookie.join(";") : setCookie;
    expect(joinedSetCookie).toContain("brainvault_session=");
    expect(joinedSetCookie).toContain("HttpOnly");
    expect(joinedSetCookie).toContain("SameSite=Strict");
    const token = joinedSetCookie.match(/brainvault_session=([^;]+)/)![1];
    const payload = verifyAuthToken(token);
    const inserts = database.execute.mock.calls.filter(([sql]) => sql.includes("INTO user_auth_sessions"));
    expect(inserts).toHaveLength(1);
    expect(inserts[0][1].slice(0, 3)).toEqual([payload.sessionId, user.id, user.auth_version]);
    expect(inserts[0][1][9]).toEqual(getAuthTokenExpiresAt(token));
  });
});
