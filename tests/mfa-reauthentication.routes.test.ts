import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { env } from "../src/config/env.js";
import { signAuthToken } from "../src/lib/auth.js";
import { generateTotpCode } from "../src/lib/mfa.js";
import { authSessionCookieName } from "../src/lib/session-cookie.js";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
const transaction = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/db.js", () => ({ db, transaction }));

const password = "valid-password-123";
const password_hash = await bcrypt.hash(password, 4);
const app = createApp();
const routes = [
  ["post", "totp/setup", {}],
  ["delete", "totp", {}],
  ["post", "passkeys/options", { name: "Key" }],
  ["patch", "passkeys/active", { name: "Updated key" }],
  ["delete", "passkeys/active", {}]
] as const;

let cookie: string;
let otherCookie: string;
let state: {
  used: boolean;
  failed_login_attempts: number;
  last_failed_login_at: Date;
  login_locked_until: Date | null;
  history: string[];
};

beforeEach(() => {
  const user = { id: randomBytes(8).toString("hex"), username: "test", auth_version: 1, country_login_mode: "OFF", password_hash };
  cookie = `${authSessionCookieName}=${signAuthToken({ sub: user.id, username: user.username, authVersion: 1 })}`;
  otherCookie = `${authSessionCookieName}=${signAuthToken({
    sub: user.id, username: user.username, authVersion: 1, sessionId: "ses_other"
  })}`;
  state = {
    used: false,
    failed_login_attempts: env.AUTH_LOGIN_LOCK_THRESHOLD - 1,
    last_failed_login_at: new Date(),
    login_locked_until: null,
    history: []
  };
  transaction.mockImplementation(async (run: (client: typeof db) => Promise<unknown>) => {
    const before = structuredClone(state);
    try {
      return await run(db);
    } catch (error) {
      state = before;
      throw error;
    }
  });
  db.queryOne.mockReset().mockImplementation(async (sql: string, params: unknown[]) => {
    if (sql.includes("FROM users WHERE id")) return { ...user, ...state };
    if (sql.includes("FROM user_auth_sessions")) return { id: params[0], needs_touch: 0 };
    if (sql.includes("AS passkey_count")) return { totp_enabled: 1, passkey_count: 1 };
    if (sql.includes("FROM mfa_step_up_sessions") && !state.used) return { token_hash: params[0] };
  });
  db.execute.mockReset().mockImplementation(async (sql: string, params: unknown[]) => {
    if (sql.includes("UPDATE mfa_step_up_sessions")) state.used = true;
    if (sql.includes("SET failed_login_attempts = ?")) {
      state.failed_login_attempts = Number(params[0]);
      state.login_locked_until = params[2] as Date | null;
    }
    if (sql.includes("INSERT INTO user_login_attempts")) state.history.push(String(params[2]));
    return { affectedRows: 1 };
  });
});

afterEach(() => vi.restoreAllMocks());

it("binds TOTP setup to the initiating session until verification", async () => {
  const setup = await request(app).post("/api/auth/mfa/totp/setup").set("Origin", env.PUBLIC_ORIGIN)
    .set("Cookie", cookie).send({ currentPassword: password, stepUpToken: randomBytes(32).toString("base64url") }).expect(200);
  const [hash, userId, secret_ciphertext, secret_iv, secret_tag, , context] =
    db.execute.mock.calls.find(([sql]) => sql.includes("INSERT INTO mfa_totp_setups"))![1];
  expect(context).toMatch(/^[a-f0-9]{64}$/);
  const query = db.queryOne.getMockImplementation()!;
  db.queryOne.mockImplementation(async (sql: string, params: unknown[]) => {
    if (sql.includes("FROM mfa_totp_setups")) {
      expect(sql).toContain("context_hash = ?");
      return params[0] === hash && params[1] === userId && params[2] === context
        ? { secret_ciphertext, secret_iv, secret_tag } : undefined;
    }
    return query(sql, params);
  });
  const verify = (session: string) => request(app).post("/api/auth/mfa/totp/verify")
    .set("Origin", env.PUBLIC_ORIGIN).set("Cookie", session)
    .send({ setupToken: setup.body.setupToken, code: generateTotpCode(setup.body.secret) });
  expect((await verify(otherCookie).expect(400)).body.error.code).toBe("TOTP_SETUP_EXPIRED");
  await verify(cookie).expect(200);
});

describe("Password change with MFA", () => {
  const send = (stepUpToken?: string) => request(app).post("/api/auth/password")
    .set("Origin", "http://localhost:4000").set("Cookie", cookie)
    .send({ currentPassword: password, newPassword: "different-password-456", stepUpToken });

  it("rejects missing and expired password-change proofs before password work", async () => {
    const compare = vi.spyOn(bcrypt, "compare");
    const hash = vi.spyOn(bcrypt, "hash");
    expect((await send().expect(403)).body.error.code).toBe("MFA_STEP_UP_REQUIRED");
    state.used = true;
    expect((await send(randomBytes(32).toString("base64url")).expect(403)).body.error.code)
      .toBe("MFA_STEP_UP_EXPIRED");
    expect(compare).not.toHaveBeenCalled();
    expect(hash).not.toHaveBeenCalled();
  });

  it("rechecks the password-change proof under lock after the read-only precheck", async () => {
    transaction.mockImplementationOnce(async (run: (client: typeof db) => Promise<unknown>) => {
      expect(state.used).toBe(false);
      state.used = true;
      return run(db);
    });
    const response = await send(randomBytes(32).toString("base64url")).expect(403);
    expect(response.body.error.code).toBe("MFA_STEP_UP_EXPIRED");
    const reads = db.queryOne.mock.calls.filter(([sql]) => sql.includes("FROM mfa_step_up_sessions"));
    expect(reads).toHaveLength(2);
    expect(reads[0][0]).not.toContain("FOR UPDATE");
    expect(reads[1][0]).toContain("FOR UPDATE");
    expect(reads[0][1]).toEqual(reads[1][1]);
    expect(reads[0][1].slice(4)).toEqual(["password-change", null]);
    expect(db.execute).not.toHaveBeenCalledWith(expect.stringContaining("SET password_hash"), expect.anything());
  });

  it("consumes a current proof exactly once on a successful password change", async () => {
    await send(randomBytes(32).toString("base64url")).expect(200);
    const writes = db.execute.mock.calls.filter(([sql]) => sql.includes("UPDATE mfa_step_up_sessions"));
    expect(writes).toHaveLength(1);
    expect(state.used).toBe(true);
  });
});

it.each([
  ["put", "totp-ip-block-policy", { enabled: true, maxAttempts: 5 }, "totp-ip-policy", null],
  ["delete", "totp-ip-blocks/192.0.2.1", {}, "totp-ip-unblock", "192.0.2.1"],
  ["put", "country-login-policy", { mode: "OFF", countries: [] }, "country-policy", null]
] as const)("checks the proof scope before verifying a password on %s /%s", async (method, path, fields, action, resource) => {
  state.used = true;
  const compare = vi.spyOn(bcrypt, "compare");
  const response = await request(app)[method](`/api/auth/${path}`)
    .set("Origin", "http://localhost:4000").set("Cookie", cookie)
    .send({ ...fields, currentPassword: password, stepUpToken: randomBytes(32).toString("base64url") }).expect(403);
  expect(response.body.error.code).toBe("MFA_STEP_UP_EXPIRED");
  const read = db.queryOne.mock.calls.find(([sql]) => sql.includes("FROM mfa_step_up_sessions"));
  expect(read?.[1].slice(4)).toEqual([action, resource]);
  expect(compare).not.toHaveBeenCalled();
});

it.each(routes)("commits a rejected password and spends its proof on %s /%s", async (method, path, fields) => {
  const stepUpToken = randomBytes(32).toString("base64url");
  const send = (currentPassword: string) => request(app)[method](`/api/auth/mfa/${path}`)
    .set("Origin", "http://localhost:4000").set("Cookie", cookie)
    .send({ ...fields, stepUpToken, currentPassword });
  const rejected = await send("wrong-password").expect(400);
  expect(rejected.body.error.code).toBe("CURRENT_PASSWORD_INCORRECT");
  expect(state.used).toBe(true);
  expect(state.failed_login_attempts).toBe(env.AUTH_LOGIN_LOCK_THRESHOLD);
  expect(state.login_locked_until).toBeInstanceOf(Date);
  const replay = await send(password).expect(403);
  expect(replay.body.error.code).toBe("MFA_STEP_UP_EXPIRED");
  expect(state.history).toEqual(["FAILURE"]);
  expect(db.execute).not.toHaveBeenCalledWith(
    expect.stringMatching(/mfa_totp_setups|user_(totp_credentials|passkeys)|webauthn_challenges/),
    expect.anything()
  );
});

it("spends the proof while enforcing an existing password lock even for the correct password", async () => {
  state.login_locked_until = new Date(Date.now() + 60_000);
  const response = await request(app).delete("/api/auth/mfa/totp")
    .set("Origin", "http://localhost:4000").set("Cookie", cookie)
    .send({ currentPassword: password, stepUpToken: randomBytes(32).toString("base64url") }).expect(429);
  expect(response.body.error.code).toBe("ACCOUNT_TEMPORARILY_LOCKED");
  expect(state.used).toBe(true);
  expect(state.history).toEqual(["LOCKED"]);
  expect(db.execute).not.toHaveBeenCalledWith(expect.stringContaining("DELETE FROM user_totp_credentials"), expect.anything());
});
