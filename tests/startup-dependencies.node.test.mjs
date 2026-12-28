import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const project = new URL("../", import.meta.url);
const { scripts } = JSON.parse(readFileSync(new URL("package.json", project), "utf8"));

// Use a disposable project and an npm CLI stub. Tests must never update the
// working tree or depend on which advisories are currently published.
function check(t, replies, { offline = false, badLock = false } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "brainvault-dependencies-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "scripts"));
  for (const file of ["scripts/startup-dependencies.mjs", "scripts/dependency-audit.mjs", "scripts/lockfile-registry.mjs"]) {
    copyFileSync(new URL(file, project), join(cwd, file));
  }
  const invalid = { packages: { "node_modules/example": { resolved: "https://other.invalid/example.tgz" } } };
  writeFileSync(join(cwd, "package-lock.json"), JSON.stringify(badLock ? invalid : { packages: {} }));
  writeFileSync(join(cwd, "calls.json"), "[]");
  const cli = join(cwd, "npm-cli.mjs");
  writeFileSync(cli, `
    import { readFileSync, writeFileSync } from "node:fs";
    const calls = JSON.parse(readFileSync("calls.json", "utf8"));
    const reply = ${JSON.stringify(replies)}[calls.length];
    calls.push(process.argv.slice(2));
    writeFileSync("calls.json", JSON.stringify(calls));
    if (reply.badLock) writeFileSync("package-lock.json", '${JSON.stringify(invalid)}');
    console.log(reply.output ?? "");
    process.exitCode = reply.status;
  `);
  const result = spawnSync(process.execPath, ["--import=./scripts/startup-dependencies.mjs", "--eval",
    'console.log("server ready", process.env.BRAINVAULT_INITIAL_DEPENDENCY_AUDIT)'], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, npm_execpath: cli, npm_config_offline: String(offline) }
  });
  assert.ifError(result.error);
  assert.equal(result.stdout.includes("server ready"), result.status === 0);
  return { ...result, calls: JSON.parse(readFileSync(join(cwd, "calls.json"), "utf8")) };
}

function report(...fixes) {
  const vulnerabilities = Object.fromEntries(fixes.map((fixAvailable, i) => [`pkg-${i}`, { fixAvailable }]));
  const metadata = { dependencies: { total: 3 }, vulnerabilities: { total: fixes.length } };
  return {
    status: fixes.length ? 1 : 0,
    output: JSON.stringify({ metadata, vulnerabilities })
  };
}

test("both npm commands require a successful check even with lifecycle hooks disabled", () => {
  assert.equal(scripts.start, "node --import=./scripts/startup-dependencies.mjs dist/src/server.js");
  assert.equal(scripts.dev, "node --import=./scripts/startup-dependencies.mjs scripts/dev.mjs");
});

test("a clean audit starts without modifying dependencies", (t) => {
  const result = check(t, [report()]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls.length, 1);
  assert.deepEqual(result.calls[0].slice(0, 2), ["audit", "--json"]);
  assert.ok(result.calls[0].includes("--audit-level=info"));
  assert.ok(result.calls[0].includes("--include=dev"));
});

test("advisories trigger one compatible update and a fresh audit before startup", (t) => {
  const result = check(t, [report(true), { status: 0 }, report()]);
  assert.equal(result.status, 0, result.stderr);
  const [audit, fix, recheck] = result.calls;
  assert.equal(result.calls.length, 3);
  assert.deepEqual(fix.slice(0, 2), ["audit", "fix"]);
  assert.ok(fix.includes("--audit-level=none"));
  assert.ok(fix.includes("--no-force") && !fix.includes("--force"));
  assert.ok(fix.includes("--ignore-scripts") && !fix.includes("--package-lock-only"));
  assert.deepEqual(recheck, audit);
});

test("unpatched packages produce a warning and do not block startup or cause an install", (t) => {
  const result = check(t, [report(false)]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls.length, 1);
  assert.match(result.stderr, /No fix available for pkg-0/);
  assert.match(result.stdout, /server ready .*"unpatched":1/);
  assert.doesNotMatch(result.stdout, /npm audit passed/);
});

test("mixed results permit startup only after the available fixes are applied", (t) => {
  const result = check(t, [report(false, true), { status: 0 }, report(false)]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls.length, 3);
  assert.match(result.stderr, /No fix available for pkg-0/);
});

test("offline mode and unapproved registry URLs prevent any npm calls", (t) => {
  for (const options of [{ offline: true }, { badLock: true }]) {
    const result = check(t, [], options);
    assert.equal(result.status, 1);
    assert.deepEqual(result.calls, []);
  }
});

test("registry errors and invalid reports block startup without attempting updates", (t) => {
  for (const reply of [
    { status: 1, output: '{"error":{"code":"ENETUNREACH"}}' },
    { status: 0, output: "invalid JSON" },
    { ...report(), status: 1 },
    report(undefined)
  ]) {
    const result = check(t, [reply]);
    assert.equal(result.status, 1);
    assert.equal(result.calls.length, 1);
  }
});

test("a failed fix, unsafe lockfile, pending update or failed recheck blocks startup", (t) => {
  for (const replies of [
    [{ status: 1 }],
    [{ status: 0, badLock: true }],
    [{ status: 0 }, report(false, true)],
    [{ status: 0 }, report({ version: "2.0.0", isSemVerMajor: true })],
    [{ status: 0 }, { status: 1, output: "{}" }]
  ]) {
    const result = check(t, [report(true), ...replies]);
    assert.equal(result.status, 1);
    assert.equal(result.calls.length, replies.length + 1);
    assert.match(result.stderr, /Refusing to start/);
  }
});
