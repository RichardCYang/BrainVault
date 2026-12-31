import { createHmac } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const settings = {
  NODE_ENV: "production", HTTPS_MODE: "proxy", TRUST_PROXY_ADDRESSES: "loopback",
  PUBLIC_ORIGIN: "https://notes.example", WEBAUTHN_ORIGIN: "https://notes.example",
  CORS_ORIGIN: "https://notes.example", WEBAUTHN_RP_ID: "notes.example",
  JWT_SECRET: "fixture-jwt".repeat(4), MFA_ENCRYPTION_KEY: "fixture-mfa".repeat(4),
  HMAC_ROOT_KEY: "fixture-hmac".repeat(4), DATABASE_URL: "mariadb://app:fixture-only@127.0.0.1/test",
  AUTO_BOOTSTRAP_DATABASE: undefined, MARIADB_ADMIN_URL: undefined
};
const admin = "mariadb://setup:fixture-only@127.0.0.1:3306";

beforeEach(() => {
  for (const [key, value] of Object.entries(settings)) vi.stubEnv(key, value);
  vi.resetModules();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it.each([
  ["production", undefined, undefined, false, true],
  ["production", "false", undefined, false, true],
  ["production", "true", undefined, true, false],
  ["production", "true", admin, true, false],
  ["production", "false", admin, false, false],
  ["production", undefined, admin, false, false],
  ["development", undefined, admin, true, true],
  ["test", "false", undefined, false, true]
])("separates web and maintenance configuration in %s (bootstrap %s, admin %s)", async (mode, bootstrap, url, enabled, valid) => {
  vi.stubEnv("NODE_ENV", mode);
  vi.stubEnv("AUTO_BOOTSTRAP_DATABASE", bootstrap);
  vi.stubEnv("MARIADB_ADMIN_URL", url);
  const { env, assertExplicitRuntimeEnvironment } = await import("../src/config/env.js");
  expect(env.AUTO_BOOTSTRAP_DATABASE).toBe(enabled);
  expect(env.MARIADB_ADMIN_URL).toBe(url);
  if (valid) expect(assertExplicitRuntimeEnvironment).not.toThrow();
  else expect(assertExplicitRuntimeEnvironment).toThrow(/AUTO_BOOTSTRAP_DATABASE=false.*MARIADB_ADMIN_URL/);
});

it.each([settings.JWT_SECRET, settings.MFA_ENCRYPTION_KEY, "short"])("rejects a reused or short HMAC root", async (root) => {
  vi.stubEnv("HMAC_ROOT_KEY", root);
  await expect(import("../src/config/env.js")).rejects.toThrow(/HMAC_ROOT_KEY/);
});

it("separates every HMAC purpose and supports independent root rotation", async () => {
  const sign = (key) => createHmac("sha256", key).update("fixture").digest("hex");
  async function tags() {
    vi.resetModules();
    const { hmacKeys } = await import("../src/lib/hmac-keys.js");
    const values = Object.values(hmacKeys).map(sign);
    expect(new Set(values).size).toBe(5);
    expect(values).not.toContain(sign(process.env.JWT_SECRET));
    return values;
  }
  const original = await tags();
  expect(original).not.toContain(sign(settings.HMAC_ROOT_KEY));
  vi.stubEnv("JWT_SECRET", "new-fixture-jwt".repeat(3));
  expect(await tags()).toEqual(original);
  vi.stubEnv("HMAC_ROOT_KEY", "new-fixture-hmac".repeat(3));
  for (const value of await tags()) expect(original).not.toContain(value);
  vi.stubEnv("HMAC_ROOT_KEY", undefined);
  const legacy = await tags();
  expect(await tags()).toEqual(legacy);
});
