import { afterEach, expect, it, vi } from "vitest";
import { authRouter } from "../src/routes/auth.routes.js";
import { enforceCountryLoginPolicy, resetCountryLoginLocationCacheForTests, resolveCountryLoginLocation } from "../src/lib/country-login-policy.js";
import { newPasswordSchema } from "../src/utils/schemas.js";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("../src/lib/db.js", () => ({ db, transaction: (callback) => callback(db) }));
vi.mock("../src/lib/auth.js", async (original) => ({
  ...await original(),
  hashPassword: async () => "dummy",
  verifyPassword: vi.fn(() => new Promise((resolve) => setTimeout(() => resolve(false), 350)))
}));
import { verifyPassword } from "../src/lib/auth.js";

afterEach(() => {
  resetCountryLoginLocationCacheForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("admits an allowed result before the deadline and clears its timer", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const ip = "8.8.8.8";
  db.query.mockResolvedValue([{ country_code: "KR" }]);
  const provider = vi.fn(async () => Response.json([{ ip, country: "KR" }]));
  vi.stubGlobal("fetch", provider);
  await expect(enforceCountryLoginPolicy("usr_fixture", "ALLOWLIST", ip, db, 250))
    .resolves.toMatchObject({ allowed: true });
  expect(vi.getTimerCount()).toBe(0);
  await expect(enforceCountryLoginPolicy("usr_fixture", "BLOCKLIST", ip, db, 250))
    .rejects.toMatchObject({ code: "COUNTRY_LOGIN_BLOCKED" });
  expect(provider).toHaveBeenCalledTimes(1);
});

it.each(["ALLOWLIST", "OFF", "unapproved", "absent"])("keeps %s in the same padded failure window with a slow provider", async (mode) => {
  // Isolate the decision handler from sockets and scheduler load. A simulated
  // 350 ms password check and an unresolved lookup must overlap.
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const request = { ip: "8.8.8.8", body: { username: "fixture", password: "fixture" } };
  const account = mode === "absent" ? undefined : {
    id: "usr_fixture", registration_approved: Number(mode !== "unapproved"),
    password_hash: "stored", country_login_mode: mode === "OFF" ? mode : "ALLOWLIST"
  };
  db.queryOne.mockImplementation(async (sql) => sql.includes("username = ?") ? account : undefined);
  db.query.mockResolvedValue([{ country_code: "KR" }]);
  let finishLookup;
  const provider = vi.fn(() => new Promise((resolve) => { finishLookup = resolve; }));
  vi.stubGlobal("fetch", provider);
  const handler = authRouter.stack.find((layer) => layer.route?.path === "/login").route.stack.at(-1).handle;
  const next = vi.fn();
  const result = handler(request, {}, next);
  await vi.advanceTimersByTimeAsync(249);
  expect(db.execute).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  if (mode === "ALLOWLIST") {
    expect(db.execute).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO user_country_login_blocks"),
      [expect.any(String), account.id, request.ip, null, "COUNTRY_UNRESOLVED"]);
  } else {
    expect(provider).not.toHaveBeenCalled();
  }
  await vi.advanceTimersByTimeAsync(249);
  expect(next).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(101);
  expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 401, code: "INVALID_CREDENTIALS" }));
  expect(verifyPassword).toHaveBeenCalledTimes(1);
  await result;
  if (mode === "ALLOWLIST") {
    expect(db.execute.mock.calls.every(([sql]) => sql.includes("user_country_login_blocks"))).toBe(true);
    finishLookup(Response.json([{ ip: request.ip, country: "KR" }]));
    await expect(resolveCountryLoginLocation(request.ip)).resolves.toMatchObject({ countryCode: "KR", resolved: true });
    expect(provider).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledTimes(1);
  }
});

it("uses the same local dictionary and length rules for the recommendation and new passwords", () => {
  for (const value of ["short", "BrainVault2027!!", "비밀번호123456789", "ＡＤＭＩＮＩＳＴＲＡＴＯＲ2027"]) {
    expect(newPasswordSchema.safeParse(value).success).toBe(false);
  }
  expect(newPasswordSchema.safeParse("violet garden under starlight").success).toBe(true);
});
