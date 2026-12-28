import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { checkNodeSecurityUpdate } from "../src/lib/node-security-updates.ts";
import { runtimeMonitor } from "../src/lib/dependency-monitor.ts";

const advisory = {
  vulnerable: "22.x || 24.x",
  patched: "^22.25.0 || ^24.21.2",
  affectedEnvironments: ["linux"]
};
const releases = ["v24.21.1", "v24.21.2", "v26.0.1", "v24.23.0-rc.1", "v24.22.0", "v24.19.0"];
const signal = new AbortController().signal;

function feeds(t, index, versions = releases) {
  return t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.redirect, "error");
    assert.ok(options.signal instanceof AbortSignal);
    if (url === "https://raw.githubusercontent.com/nodejs/security-wg/main/vuln/core/index.json") {
      return Response.json(index);
    }
    assert.equal(url, "https://nodejs.org/dist/index.json");
    return Response.json(versions.map(version => ({ version })));
  });
}

test("recommends the newest published stable patch on the running major line", async (t) => {
  feeds(t, { 1: advisory });
  assert.equal(await checkNodeSecurityUpdate(signal, "24.20.0", "linux"), "24.22.0");
});

test("ordinary upgrades, patched versions and unrelated platforms do not trigger notices", async (t) => {
  const fetch = feeds(t, { 1: advisory });
  assert.equal(await checkNodeSecurityUpdate(signal, "24.21.2", "linux"), null);
  assert.equal(await checkNodeSecurityUpdate(signal, "24.20.0", "win32"), null);
  assert.equal(await checkNodeSecurityUpdate(signal, "26.0.0", "linux"), null);
  assert.equal(fetch.mock.callCount(), 3);
});

test("an announcement without an available patch on this release line is insufficient", async (t) => {
  feeds(t, { 1: advisory }, ["v24.21.1", "v24.21.2-rc.1", "v22.25.0"]);
  assert.equal(await checkNodeSecurityUpdate(signal, "24.20.0", "linux"), null);
});

test("invalid, empty and oversized feeds are failures, never a clean result", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch");
  for (const response of [
    new Response("error", { status: 503 }),
    Response.json({}),
    Response.json({ 1: { ...advisory, patched: "not-a-version" } }),
    Response.json({ 1: advisory }, { headers: { "content-length": "3000000" } })
  ]) {
    fetch.mock.mockImplementationOnce(async () => response);
    await assert.rejects(checkNodeSecurityUpdate(signal, "24.20.0", "linux"));
  }
});

test("the runtime check starts immediately, retains an alert on failure and retries independently", async (t) => {
  const interval = 6 * 60 * 60_000;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: interval });
  const [major, minor, patch] = process.versions.node.split(".").map(Number);
  const update = `${major}.${minor}.${patch + 1}`;
  const feed = { 1: { vulnerable: `${major}.x`, patched: `^${update}`, affectedEnvironments: ["all"] } };
  const fetch = feeds(t, feed, [`v${update}`]);
  t.after(() => runtimeMonitor.stop());
  runtimeMonitor.start();
  t.mock.timers.tick(0);
  await setImmediate();
  assert.deepEqual(runtimeMonitor.getStatus(), { updateVersion: update, checkedAt: interval, failed: false });
  fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 503 }));
  t.mock.timers.tick(interval);
  await setImmediate();
  assert.deepEqual(runtimeMonitor.getStatus(), { updateVersion: update, checkedAt: interval, failed: true });
  feed[1].patched = `^${process.versions.node}`;
  t.mock.timers.tick(15 * 60_000);
  await setImmediate();
  assert.equal(runtimeMonitor.getStatus().updateVersion, null);
  assert.equal(runtimeMonitor.getStatus().failed, false);
});
