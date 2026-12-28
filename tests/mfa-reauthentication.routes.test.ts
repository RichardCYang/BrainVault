import { randomBytes } from "node:crypto";
import { SettingsService } from "@simplewebauthn/server";
import bcrypt from "bcryptjs";
import request from "supertest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { env } from "../src/config/env.js";
import { signAuthToken } from "../src/lib/auth.js";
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
let state: {
  used: boolean;
  failed_login_attempts: number;
  last_failed_login_at: Date;
  login_locked_until: Date | null;
  history: string[];
};

beforeEach(() => {
  vi.spyOn(SettingsService, "runtimeSupportsPQC").mockReturnValue(true);
  const user = { id: randomBytes(8).toString("hex"), username: "test", auth_version: 1, country_login_mode: "OFF", password_hash };
  cookie = `${authSessionCookieName}=${signAuthToken({ sub: user.id, username: user.username, authVersion: 1 })}`;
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
  db.queryOne.mockImplementation(async (sql: string, params: unknown[]) => {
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
