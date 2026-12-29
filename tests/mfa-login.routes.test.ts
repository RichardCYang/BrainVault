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
import { getAuthTokenExpiresAt, hashPassword, verifyAuthToken } from "../src/lib/auth.js";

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

function login(totp: boolean, passkeyCount: number) {
  database.queryOne.mockImplementation(async (sql: string) => {
    if (sql.includes("FROM users WHERE")) return user;
    if (sql.includes("EXISTS(SELECT 1 FROM user_totp_credentials")) {
      return { totp_enabled: Number(totp), passkey_count: passkeyCount };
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
