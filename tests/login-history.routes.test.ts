import request, { type Response } from "supertest";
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
import { authSessionCookieName } from "../src/lib/session-cookie.js";

function loginCookie(response: Response) {
  const cookies = [response.headers["set-cookie"]].flat();
  const auth = cookies.find((cookie) => cookie?.startsWith(`${authSessionCookieName}=`));
  if (!auth) throw new Error("Missing session cookie");
  return auth.split(";")[0];
}

type Attempt = {
  id: string;
  user_id: string;
  ip_address: string;
  country_code: string | null;
  country_dataset_updated_at: string | null;
  outcome: "SUCCESS" | "FAILURE" | "LOCKED";
  attempted_at: string;
};

let user: Record<string, unknown>;
let attempts: Attempt[];
const sessions = new Map<string, { id: string; ip_address: string; revoked: boolean }>();

beforeEach(async () => {
  attempts = [];
  sessions.clear();
  user = {
    id: "usr_login_history",
    username: "history-user",
    name: "History User",
    avatar_data: null,
    preferred_language: "ko",
    default_collection_icon: null,
    password_hash: await hashPassword("correct-password-123"),
    auth_version: 1,
    created_at: "2026-07-31T00:00:00.000Z",
    updated_at: "2026-07-31T00:00:00.000Z"
  };

  database.query.mockReset().mockImplementation(async (sql: string) => {
    if (sql.includes("FROM user_auth_sessions")) return [...sessions.values()].filter((row) => !row.revoked);
    if (sql.includes("FROM user_login_attempts")) {
      return [...attempts].sort((left, right) =>
        right.attempted_at.localeCompare(left.attempted_at) || right.id.localeCompare(left.id)
      );
    }
    return [];
  });
  database.queryOne.mockReset().mockImplementation(async (sql: string, params: readonly unknown[] = []) => {
    if (sql.includes("FROM user_auth_sessions")) {
      const session = sessions.get(String(params[0]));
      return session && !session.revoked ? { id: session.id, needs_touch: 0 } : undefined;
    }
    if (sql.includes("FROM users WHERE username = ?")) return { ...user };
    if (sql.includes("EXISTS(SELECT 1 FROM user_totp_credentials")) {
      return { totp_enabled: 0, passkey_count: 0 };
    }
    if (sql.includes("FROM users WHERE id = ?")) return { ...user };
    return undefined;
  });
  database.execute.mockReset().mockImplementation(async (sql: string, params: readonly unknown[] = []) => {
    if (sql.includes("INTO user_auth_sessions")) {
      const id = String(params[0]);
      if (sessions.has(id)) return { affectedRows: 0 };
      sessions.set(id, { id, ip_address: String(params[3]), revoked: false });
    }
    if (sql.includes("UPDATE user_auth_sessions") && sql.includes("SET revoked_at")) {
      const session = sessions.get(String(params[0]));
      if (!session || session.revoked) return { affectedRows: 0 };
      session.revoked = true;
    }
    if (sql.includes("INSERT INTO user_login_attempts")) {
      attempts.push({
        id: String(params[0]),
        user_id: String(params[3]),
        ip_address: String(params[1]),
        country_code: null,
        country_dataset_updated_at: null,
        outcome: params[2] as Attempt["outcome"],
        attempted_at: new Date(Date.now() + attempts.length).toISOString()
      });
    }
    return { affectedRows: 1 };
  });
});

describe("Login history", () => {
  it("lists and revokes a second device before its first authenticated request", async () => {
    const app = createApp();
    const signIn = async () => {
      const response = await request(app).post("/api/auth/login")
        .set("Origin", "http://localhost:4000")
        .send({ username: "history-user", password: "correct-password-123" }).expect(200);
      return loginCookie(response);
    };
    const first = await signIn();
    const second = await signIn();
    const list = await request(app).get("/api/auth/sessions").set("Cookie", first).expect(200);
    expect(list.body.sessions).toHaveLength(2);
    const other = list.body.sessions.find((session: { isCurrent: boolean }) => !session.isCurrent);
    await request(app).delete(`/api/auth/sessions/${other.id}`)
      .set("Origin", "http://localhost:4000").set("Cookie", first).expect(200);
    await request(app).get("/api/auth/me").set("Cookie", second).expect(401);
    await request(app).get("/api/auth/me").set("Cookie", first).expect(200);
  });

  it("records failed and successful sign-in attempts with the normalized client IP", async () => {
    await request(createApp())
      .post("/api/auth/login")
      .set("Origin", "http://localhost:4000")
      .send({ username: "history-user", password: "wrong-password" })
      .expect(401);

    const login = await request(createApp())
      .post("/api/auth/login")
      .set("Origin", "http://localhost:4000")
      .send({ username: "history-user", password: "correct-password-123" })
      .expect(200);

    expect(attempts.map((attempt) => attempt.outcome)).toEqual(["FAILURE", "SUCCESS"]);
    expect(attempts.every((attempt) => attempt.ip_address === "127.0.0.1")).toBe(true);

    const sessionCookie = loginCookie(login);
    const history = await request(createApp())
      .get("/api/auth/login-history")
      .set("Cookie", sessionCookie)
      .expect(200);

    expect(history.body.months).toBe(3);
    expect(history.body.truncated).toBe(false);
    expect(history.body.attempts).toHaveLength(2);
    expect(history.body.attempts[0]).toMatchObject({ outcome: "SUCCESS", ipAddress: "127.0.0.1", countryCode: null });
    expect(history.body.attempts[1]).toMatchObject({ outcome: "FAILURE", ipAddress: "127.0.0.1", countryCode: null });
  });

  it("accepts a month-based period from 1 through 12", async () => {
    const login = await request(createApp())
      .post("/api/auth/login")
      .set("Origin", "http://localhost:4000")
      .send({ username: "history-user", password: "correct-password-123" })
      .expect(200);
    const sessionCookie = loginCookie(login);

    const history = await request(createApp())
      .get("/api/auth/login-history?months=6")
      .set("Cookie", sessionCookie)
      .expect(200);

    expect(history.body.months).toBe(6);
    expect(database.query).toHaveBeenCalledWith(
      expect.stringContaining("INTERVAL 6 MONTH"),
      ["usr_login_history"]
    );

    await request(createApp())
      .get("/api/auth/login-history?months=13")
      .set("Cookie", sessionCookie)
      .expect(400);
  });
});
