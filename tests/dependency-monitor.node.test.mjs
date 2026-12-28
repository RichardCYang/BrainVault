import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { DependencyMonitor } from "../src/lib/dependency-monitor.ts";

const interval = 6 * 60 * 60_000;
const retry = 15 * 60_000;

function monitorFixture(t, audit) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 2 * interval });
  const monitor = new DependencyMonitor(audit);
  t.after(() => monitor.stop());
  return monitor;
}

test("startup findings are immediately visible, then refreshed six hours after the original check", async (t) => {
  const audit = t.mock.fn(async () => ({ fixable: ["one"], unpatched: ["two"] }));
  const monitor = monitorFixture(t, audit);
  const checkedAt = Date.now() - 100;
  monitor.start(JSON.stringify({ checkedAt, unpatched: 1 }));
  monitor.start();
  assert.deepEqual(monitor.getStatus(), { checkedAt, fixable: 0, unpatched: 1, failed: false });
  t.mock.timers.tick(interval - 101);
  assert.equal(audit.mock.callCount(), 0);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(audit.mock.callCount(), 1);
  assert.deepEqual(monitor.getStatus(), { checkedAt: Date.now(), fixable: 1, unpatched: 1, failed: false });
});

test("failed checks retain the last warning, then a successful retry clears it", async (t) => {
  let attempts = 0;
  const monitor = monitorFixture(t, async () => {
    if (++attempts === 1) throw new Error("registry offline");
    return { fixable: [], unpatched: [] };
  });
  const checkedAt = Date.now() - interval;
  monitor.start(JSON.stringify({ checkedAt, unpatched: 2 }));
  t.mock.timers.tick(0);
  await setImmediate();
  assert.deepEqual(monitor.getStatus(), { checkedAt, fixable: 0, unpatched: 2, failed: true });
  t.mock.timers.tick(retry - 1);
  assert.equal(attempts, 1);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(monitor.getStatus(), { checkedAt: Date.now(), fixable: 0, unpatched: 0, failed: false });
});

test("checks cannot overlap and shutdown cancels the running command and future checks", async (t) => {
  const pending = Promise.withResolvers();
  const audit = t.mock.fn(() => pending.promise);
  const monitor = monitorFixture(t, audit);
  monitor.start();
  t.mock.timers.tick(0);
  t.mock.timers.tick(interval * 2);
  assert.equal(audit.mock.callCount(), 1);
  monitor.stop();
  assert.equal(audit.mock.calls[0].arguments[0].aborted, true);
  pending.resolve({ fixable: ["late"], unpatched: [] });
  await setImmediate();
  t.mock.timers.tick(interval);
  assert.equal(audit.mock.callCount(), 1);
  assert.equal(monitor.getStatus().checkedAt, null);
});

test("only authenticated callers can read the cached summary and requests cannot run npm", () => {
  const routes = readFileSync(new URL("../src/routes/auth.routes.ts", import.meta.url), "utf8");
  const handler = routes.match(/authRouter\.get\("\/dependency-status", requireAuth, [\s\S]*?\n\}\);/)?.[0];
  assert.ok(handler);
  assert.match(handler, /private, no-store/);
  assert.match(handler, /\.\.\.dependencyMonitor\.getStatus\(\)/);
  assert.match(handler, /runtime: runtimeMonitor\.getStatus\(\)/);
  assert.doesNotMatch(handler, /auditDependencies|\.start\(|execFile|spawn/);
});
