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
function check(t, replies, { startup = false, badLock = false } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "brainvault-dependencies-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "scripts"));
  for (const file of ["scripts/dependency-audit.mjs", "scripts/lockfile-registry.mjs"]) {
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
  const args = startup ? ["scripts/lockfile-registry.mjs"] : ["--input-type=module", "--eval",
    'import { auditDependencies } from "./scripts/dependency-audit.mjs"; console.log(JSON.stringify(await auditDependencies()))'];
  const result = spawnSync(process.execPath, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, npm_execpath: cli, npm_config_offline: String(startup) }
  });
  assert.ifError(result.error);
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

test("dev and start validate the local lockfile without invoking npm or requiring registry access", (t) => {
  assert.equal(scripts.start, "node scripts/lockfile-registry.mjs && node dist/src/server.js");
  assert.equal(scripts.dev, "node scripts/lockfile-registry.mjs && node scripts/dev.mjs");
  for (const badLock of [true, false]) {
    const result = check(t, [], { startup: true, badLock });
    assert.equal(result.status, badLock ? 1 : 0);
    assert.deepEqual(result.calls, []);
  }
});

test("a clean background audit runs without modifying dependencies", (t) => {
  const result = check(t, [report()]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls.length, 1);
  assert.deepEqual(result.calls[0].slice(0, 2), ["audit", "--json"]);
  assert.ok(result.calls[0].includes("--audit-level=info"));
  assert.ok(result.calls[0].includes("--include=dev"));
});

test("the background audit reports fixes without installing them", (t) => {
  const result = check(t, [report(false, true)]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { unpatched: ["pkg-0"], fixable: ["pkg-1"] });
  assert.equal(result.calls.length, 1);
  assert.deepEqual(result.calls[0].slice(0, 2), ["audit", "--json"]);
  assert.deepEqual(check(t, [], { badLock: true }).calls, []);
});

test("registry errors and invalid reports fail the background check without attempting updates", (t) => {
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
