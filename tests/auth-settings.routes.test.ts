import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const database = vi.hoisted(() => ({
  queryOne: vi.fn(),
  execute: vi.fn()
}));

vi.mock("../src/lib/db.js", () => ({
  db: {
    query: vi.fn(async () => []),
    queryOne: database.queryOne,
    execute: database.execute
  },
  transaction: async (fn: (client: unknown) => unknown) => fn({ queryOne: database.queryOne, execute: database.execute })
}));

import { createApp } from "../src/app.js";
import { env } from "../src/config/env.js";
import { authSessionCookieName } from "../src/lib/session-cookie.js";
import { hashPassword, signAuthToken, verifyAuthToken, verifyPassword } from "../src/lib/auth.js";
import { dependencyMonitor, runtimeMonitor } from "../src/lib/dependency-monitor.js";

let user: Record<string, unknown>;
let token: string;
let revokedSessionIds: Set<string>;

beforeEach(async () => {
  user = {
    id: "usr_account_settings",
    username: "settings-user",
    name: "Settings User",
    avatar_data: null,
    preferred_language: null,
    default_collection_icon: null,
    theme: "light",
    password_hash: await hashPassword("old-password-123"),
    auth_version: 1,
    created_at: "2026-07-16T00:00:00.000Z",
    updated_at: "2026-07-16T00:00:00.000Z"
  };
  token = signAuthToken({ sub: String(user.id), username: String(user.username), authVersion: Number(user.auth_version) });
  revokedSessionIds = new Set();
  database.queryOne.mockReset();
  database.execute.mockReset();

  database.queryOne.mockImplementation(async (sql: string, params: readonly unknown[] = []) => {
    if (sql.includes("FROM user_auth_sessions")) return revokedSessionIds.has(String(params[0])) ? undefined : { id: params[0] };
    if (sql.includes("FROM users WHERE id = ?") || sql.includes("SELECT * FROM users WHERE id = ?")) return { ...user };
    return undefined;
  });

  database.execute.mockImplementation(async (sql: string, params: readonly unknown[] = []) => {
    if (sql.includes("SET revoked_at = CURRENT_TIMESTAMP(3)")) {
      revokedSessionIds.add(String(params[0]));
    } else if (sql.startsWith("UPDATE users SET password_hash = ?, auth_version = ?")) {
      user.password_hash = params[0];
      user.auth_version = params[1];
    } else if (sql.startsWith("UPDATE users SET ")) {
      const assignments = sql.slice("UPDATE users SET ".length, sql.indexOf(" WHERE id = ?")).split(", ");
      assignments.forEach((assignment, index) => {
        const column = assignment.replace(" = ?", "");
        user[column] = params[index];
      });
    }
    return { affectedRows: 1 };
  });
});

describe("Account settings routes", () => {
  it("binds browser requests to the intended sign-in and leaves a replacement cookie intact", async () => {
    const app = request(createApp());
    const cookie = `${authSessionCookieName}=${token}`;
    const first = await app.get("/api/auth/me").set("Cookie", cookie).set("Sec-Fetch-Dest", "empty").expect(200);
    const binding = first.headers["x-brainvault-session"];
    expect(binding).toMatch(/^[a-f0-9]{64}$/);
    await app.get("/api/auth/me").set("Cookie", cookie).set("X-BrainVault-Session", binding).expect(200);
    const missing = await app.get("/api/auth/dependency-status").set("Cookie", cookie).set("Sec-Fetch-Dest", "empty").expect(401);
    expect(missing.body.error.code).toBe("SESSION_CHANGED");
    expect(missing.headers["set-cookie"]).toBeUndefined();
    for (const sub of [String(user.id), "usr_other"]) {
      const replacement = signAuthToken({ sub, username: String(user.username), authVersion: 1 });
      const result = await app.post("/api/auth/logout")
        .set("Cookie", `${authSessionCookieName}=${replacement}`)
        .set("Origin", env.PUBLIC_ORIGIN)
        .set("X-BrainVault-Workspace-Generation", "1")
        .set("X-BrainVault-Session", binding)
        .expect(401);
      expect(result.body.error.code).toBe("SESSION_CHANGED");
      expect(result.headers["set-cookie"]).toBeUndefined();
    }
    expect(revokedSessionIds.size).toBe(0);
  });

  it("only exposes an aggregate security notice to authenticated users", async () => {
    const app = createApp();
    const packages = vi.spyOn(dependencyMonitor, "getStatus");
    const runtime = vi.spyOn(runtimeMonitor, "getStatus");
    const clean = { fixable: 0, unpatched: 0, checkedAt: 123, failed: false };
    const current = { updateVersion: null, checkedAt: 456, failed: false };
    const read = async (needsAttention: boolean | null) => {
      const response = await request(app).get("/api/auth/dependency-status")
        .set("Authorization", `Bearer ${token}`).expect("Cache-Control", "private, no-store").expect(200);
      expect(response.body).toStrictEqual({ needsAttention });
    };
    try {
      await request(app).get("/api/auth/dependency-status").expect(401);
      expect(packages).not.toHaveBeenCalled();
      expect(runtime).not.toHaveBeenCalled();
      packages.mockReturnValue(clean);
      runtime.mockReturnValue({ ...current, checkedAt: null });
      await read(null);
      runtime.mockReturnValue(current);
      await read(false);
      packages.mockReturnValue({ ...clean, failed: true });
      await read(null);
      packages.mockReturnValue({ ...clean, fixable: 5 });
      await read(true);
      packages.mockReturnValue({ ...clean, unpatched: 2, failed: true });
      await read(true);
      packages.mockReturnValue(clean);
      runtime.mockReturnValue({ ...current, updateVersion: "24.23.0" });
      await read(true);
    } finally {
      packages.mockRestore();
      runtime.mockRestore();
    }
  });

  it("does not contact the GeoIP provider just to display a disabled policy", async () => {
    user.country_login_mode = "OFF";
    const app = createApp();
    app.set("trust proxy", "loopback");
    const provider = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected lookup"));
    try {
      const response = await request(app).get("/api/auth/country-login-policy")
        .set("X-Forwarded-For", "8.8.8.8").set("Authorization", `Bearer ${token}`).expect(200);
      expect(response.body).toMatchObject({ mode: "OFF", currentIp: "8.8.8.8", currentCountryCode: null });
      expect(provider).not.toHaveBeenCalled();
    } finally {
      provider.mockRestore();
    }
  });

  it("rejects a revoked account version at the final session lookup, including the legacy retry", async () => {
    const query = database.queryOne.getMockImplementation()!;
    database.queryOne.mockImplementation(async (sql: string, params: readonly unknown[] = []) => {
      if (sql.includes("FROM user_auth_sessions")) {
        user.auth_version = 2;
        if (sql.includes("u.auth_version = user_auth_sessions.auth_version") && params[2] !== user.auth_version) return undefined;
      }
      return query(sql, params);
    });
    const response = await request(createApp()).get("/api/auth/me").set("Authorization", `Bearer ${token}`).expect(401);
    expect(response.body.error.code).toBe("SESSION_REVOKED");
    expect(database.queryOne.mock.calls.filter(([sql]) => sql.includes("FROM user_auth_sessions"))).toHaveLength(2);
  });

  it("updates profile identity, avatar, and preferred language", async () => {
    const avatarData = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlR0y8AAAAASUVORK5CYII=";
    const response = await request(createApp())
      .patch("/api/auth/profile")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "Updated User", avatarData, preferredLanguage: "ko" })
      .expect(200);

    expect(response.body.user).toMatchObject({
      username: "settings-user",
      name: "Updated User",
      avatarData,
      preferredLanguage: "ko"
    });
  });

  it("persists the built-in collection emoji in the user profile", async () => {
    const response = await request(createApp())
      .patch("/api/auth/profile")
      .set("Authorization", `Bearer ${token}`)
      .send({ defaultCollectionIcon: "🧠" })
      .expect(200);

    expect(response.body.user.defaultCollectionIcon).toBe("🧠");
    expect(user.default_collection_icon).toBe("🧠");
  });

  it("persists the workspace theme in the user profile", async () => {
    const response = await request(createApp())
      .patch("/api/auth/profile")
      .set("Authorization", `Bearer ${token}`)
      .send({ theme: "dark" })
      .expect(200);

    expect(response.body.user.theme).toBe("dark");
    expect(user.theme).toBe("dark");

    await request(createApp())
      .patch("/api/auth/profile")
      .set("Authorization", `Bearer ${token}`)
      .send({ theme: "sepia" })
      .expect(400);
  });

  it("persists built-in collection icons and rejects inline images that bypass the upload boundary", async () => {
    const builtIn = await request(createApp())
      .patch("/api/auth/profile")
      .set("Authorization", `Bearer ${token}`)
      .send({ defaultCollectionIcon: "icon:folder" })
      .expect(200);

    expect(builtIn.body.user.defaultCollectionIcon).toBe("icon:folder");
    expect(user.default_collection_icon).toBe("icon:folder");

    const imageData = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlR0y8AAAAASUVORK5CYII=";
    const custom = await request(createApp())
      .patch("/api/auth/profile")
      .set("Authorization", `Bearer ${token}`)
      .send({ defaultCollectionIcon: `image:${imageData}` })
      .expect(400);

    expect(custom.body.error.code).toBe("VALIDATION_ERROR");
    expect(user.default_collection_icon).toBe("icon:folder");
  });

  it("rejects an invalid profile image", async () => {
    const response = await request(createApp())
      .patch("/api/auth/profile")
      .set("Authorization", `Bearer ${token}`)
      .send({ avatarData: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" })
      .expect(400);

    expect(response.body.error.code).toBe("INVALID_AVATAR");
  });

  it("verifies the current password before replacing its hash", async () => {
    const rejected = await request(createApp())
      .post("/api/auth/password")
      .set("Authorization", `Bearer ${token}`)
      .send({ currentPassword: "wrong-password", newPassword: "new-password-456" })
      .expect(400);
    expect(rejected.body.error.code).toBe("CURRENT_PASSWORD_INCORRECT");

    const changed = await request(createApp())
      .post("/api/auth/password")
      .set("Authorization", `Bearer ${token}`)
      .send({ currentPassword: "old-password-123", newPassword: "new-password-456" })
      .expect(200);

    expect(changed.body).toMatchObject({ ok: true });
    expect(changed.body.token).toBeUndefined();
    await expect(verifyPassword("new-password-456", String(user.password_hash))).resolves.toBe(true);

    const revoked = await request(createApp())
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${token}`)
      .expect(401);
    expect(revoked.body.error.code).toBe("SESSION_REVOKED");

    const sessionCookie = changed.headers["set-cookie"]?.[0]?.split(";")[0];
    expect(sessionCookie).toContain("brainvault_session=");
    const replacement = verifyAuthToken(sessionCookie!.split("=")[1]);
    expect(changed.headers["x-brainvault-session"]).toMatch(/^[a-f0-9]{64}$/);
    const registrations = database.execute.mock.calls.filter(([sql]) => sql.includes("INTO user_auth_sessions"));
    expect(registrations).toHaveLength(1);
    expect(registrations[0][1].slice(0, 3)).toEqual([replacement.sessionId, user.id, 2]);
    await request(createApp())
      .get("/api/auth/me")
      .set("Cookie", sessionCookie as string)
      .set("X-BrainVault-Session", changed.headers["x-brainvault-session"])
      .expect(200);
  });

  it("revokes the current token on logout", async () => {
    const otherToken = signAuthToken({ sub: String(user.id), username: String(user.username), authVersion: 1, sessionId: "ses_other_device" });
    await request(createApp())
      .post("/api/auth/logout")
      .set("Authorization", `Bearer ${token}`)
      .expect(204);

    const revoked = await request(createApp())
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${token}`)
      .expect(401);
    expect(revoked.body.error.code).toBe("SESSION_REVOKED");
    const setup = database.execute.mock.calls.find(([sql]) => sql.includes("DELETE FROM mfa_totp_setups"));
    expect(setup?.[0]).toContain("context_hash = ?");
    expect(setup?.[1]).toEqual([user.id, expect.stringMatching(/^[a-f0-9]{64}$/)]);
    expect(database.execute).toHaveBeenCalledWith(expect.stringContaining("kind = 'registration' AND context_hash = ?"), setup?.[1]);
    await request(createApp()).get("/api/auth/me").set("Authorization", `Bearer ${otherToken}`).expect(200);
  });

  it("requires recent sign-in for global logout and display name changes", async () => {
    const staleToken = signAuthToken({
      sub: String(user.id), username: String(user.username), authVersion: 1,
      sessionId: "ses_older_device", authenticatedAt: Math.floor(Date.now() / 1000) - 901
    });
    const app = request(createApp());
    await app.post("/api/auth/logout-all").set("Authorization", `Bearer ${staleToken}`).expect(403);
    await app.patch("/api/auth/profile").set("Authorization", `Bearer ${staleToken}`).send({ name: "Changed" }).expect(403);
    await app.patch("/api/auth/profile").set("Authorization", `Bearer ${staleToken}`).send({ theme: "dark" }).expect(200);
    await app.post("/api/auth/logout-all").set("Authorization", `Bearer ${token}`).expect(204);
    await app.get("/api/auth/me").set("Authorization", `Bearer ${staleToken}`).expect(401);
  });
});
