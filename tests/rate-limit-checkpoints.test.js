import { afterEach, expect, it, vi } from "vitest";
import { BoundedRateLimitStore } from "../src/lib/bounded-rate-limit-store.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it("restarts with remaining windows, keeps keys private and separates limiter scopes", async () => {
  vi.useFakeTimers();
  vi.stubEnv("JWT_SECRET", "rate-limit-test-secret".repeat(3));
  vi.stubEnv("HMAC_ROOT_KEY", "independent-test-key".repeat(3));
  const saved = new Map();
  const db = {
    queryOne: async (_, [scope]) => saved.has(scope) ? { counters: saved.get(scope) } : undefined,
    execute: vi.fn(async (_, [scope, json]) => saved.set(scope, json))
  };
  async function boot() {
    vi.resetModules();
    const { checkpointedRateLimitStore, startRateLimitCheckpoints } = await import("../src/lib/rate-limit-checkpoints.js");
    const auth = checkpointedRateLimitStore("login");
    const upload = checkpointedRateLimitStore("upload");
    expect(() => checkpointedRateLimitStore("login")).toThrow(/Duplicate/);
    for (const store of [auth, upload]) store.init({ windowMs: 60_000 });
    return { auth, upload, stop: await startRateLimitCheckpoints(db) };
  }
  const key = "192.0.2.1";
  const original = await boot();
  const first = await original.auth.increment(key);
  await original.auth.increment(key);
  await original.upload.increment(key);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(db.execute).toHaveBeenCalledTimes(2);
  expect(saved.get("login")).not.toContain(key);
  expect(JSON.parse(saved.get("login"))[0][0]).not.toEqual(JSON.parse(saved.get("upload"))[0][0]);
  await original.upload.resetKey(key);
  await original.stop(false);
  vi.stubEnv("JWT_SECRET", "rotated-jwt-test-secret".repeat(3));
  const restarted = await boot();
  expect(await restarted.auth.get(key)).toEqual({ totalHits: 2, resetTime: first.resetTime });
  expect(await restarted.upload.get(key)).toBeUndefined();
  await vi.advanceTimersByTimeAsync(55_000);
  expect(await restarted.auth.get(key)).toBeUndefined();
  expect(saved.get("login")).toBe("[]");
  await restarted.auth.increment(key);
  await restarted.stop(true);
  expect(saved.get("login")).toBe("[]");
});

it("registers sharing, previews, exports and both automatic snapshot budgets before startup", async () => {
  vi.resetModules();
  vi.doMock("../src/lib/db.js", () => ({ db: {}, transaction: vi.fn(), TransactionCommitOutcomeUnknownError: class extends Error {} }));
  try {
    await import("../src/middleware/auth-rate-limit.js");
    await import("../src/middleware/bookmark-rate-limit.js");
    await import("../src/middleware/data-rate-limit.js");
    await import("../src/lib/workspace-snapshots.js");
    const { startRateLimitCheckpoints } = await import("../src/lib/rate-limit-checkpoints.js");
    const queryOne = vi.fn();
    const stop = await startRateLimitCheckpoints({ queryOne });
    await stop(true);
    expect(queryOne.mock.calls.map(([, [scope]]) => scope)).toEqual(expect.arrayContaining([
      "collaborationShareIp", "collaborationShareAccount", "bookmarkPreview", "dataExport",
      "automaticSnapshotOwner", "automaticSnapshotDelegate"
    ]));
  } finally {
    vi.doUnmock("../src/lib/db.js");
    vi.resetModules();
  }
});

it("retries failed writes and saves changes made during a checkpoint", async () => {
  const store = new BoundedRateLimitStore();
  const key = "a".repeat(64);
  await store.increment(key);
  await expect(store.checkpoint(async () => { throw new Error("busy"); })).rejects.toThrow("busy");
  await store.checkpoint(async () => { await store.increment(key); });
  let saved;
  await store.checkpoint(async (json) => { saved = json; });
  const restarted = new BoundedRateLimitStore();
  restarted.restore(saved);
  expect((await restarted.get(key)).totalHits).toBe(2);
});

it("restores only live entries and caps them to a shorter configured window", async () => {
  const store = new BoundedRateLimitStore(2, () => 10_000);
  store.init({ windowMs: 1_000 });
  const key = "a".repeat(64);
  const other = "b".repeat(64);
  store.restore(JSON.stringify([
    [key, { totalHits: 1, expiresAt: 10_000 }],
    [other, { totalHits: 2, expiresAt: 30_000 }]
  ]));
  expect(await store.get(key)).toBeUndefined();
  expect(await store.get(other)).toEqual({ totalHits: 2, resetTime: new Date(11_000) });
  const write = vi.fn();
  await store.checkpoint(write);
  expect(JSON.parse(write.mock.calls[0][0])).toEqual([[other, { totalHits: 2, expiresAt: 11_000 }]]);
});

it("refuses invalid or oversized checkpoints", () => {
  const valid = ["d".repeat(64), { totalHits: 2, expiresAt: 3_000 }];
  for (const input of [null, [valid, valid], [["raw", valid[1]]], [[valid[0], { ...valid[1], totalHits: -1 }]]]) {
    expect(() => new BoundedRateLimitStore(1).restore(JSON.stringify(input))).toThrow();
  }
});
