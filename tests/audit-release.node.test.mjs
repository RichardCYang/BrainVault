import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { auditMermaid } from "../scripts/audit-release.mjs";
import { MERMAID_VERSION } from "../scripts/vendor-mermaid.mjs";
import { assertCurrentNodeSecurityFloors } from "../src/lib/node-security-updates.ts";
import { nodeSecurityFloors } from "../src/lib/runtime-security.ts";

const read = name => readFileSync(new URL("../" + name, import.meta.url), "utf8");
const releases = nodeSecurityFloors.map(floor => ({ version: "v" + floor, security: true }));

test("security verification includes the lockfile and release checks without the unused ws packages", () => {
  const pkg = JSON.parse(read("package.json"));
  const lock = JSON.parse(read("package-lock.json"));
  assert.equal(pkg.scripts["preverify:security"], "npm run audit:dependencies && npm run audit:release");
  for (const name of ["ws", "@types/ws"]) {
    for (const root of [pkg, lock.packages[""]]) {
      assert.equal(root.dependencies[name], undefined);
      assert.equal(root.devDependencies[name], undefined);
    }
    assert.equal(lock.packages["node_modules/" + name], undefined);
  }
});

test("a security release on any supported line requires a new minimum, unlike routine or preview releases", async t => {
  const index = [...releases, { version: "v26.15.1", security: false }, { version: "v22.99.0-rc.1", security: true }];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://nodejs.org/dist/index.json");
    assert.equal(options.redirect, "error");
    return Response.json(index);
  });
  await assertCurrentNodeSecurityFloors(t.signal);
  for (const major of [22, 24, 26]) {
    index.unshift({ version: "v" + major + ".99.0", security: true });
    await assert.rejects(assertCurrentNodeSecurityFloors(t.signal), /Raise the Node.js .*99\.0/);
    index.shift();
  }
  index.shift();
  await assert.rejects(assertCurrentNodeSecurityFloors(t.signal), /Incomplete Node.js release index/);
});

test("OSV checks the exact Mermaid version used by the browser and build", async t => {
  assert.ok(read("public/mermaid-block.js").includes(`export const MERMAID_VERSION = "${MERMAID_VERSION}";`));
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://api.osv.dev/v1/querybatch");
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    assert.deepEqual(JSON.parse(options.body), {
      queries: [{ package: { ecosystem: "npm", name: "mermaid" }, version: MERMAID_VERSION }]
    });
    return Response.json({ results: [{}] });
  });
  await auditMermaid();
});

test("Mermaid advisories and inconclusive checks both stop release verification", async t => {
  const fetch = t.mock.method(globalThis, "fetch");
  fetch.mock.mockImplementationOnce(async () => Response.json({ results: [{ vulns: [{ id: "GHSA-test" }] }] }));
  await assert.rejects(auditMermaid(), /GHSA-test/);
  for (const response of [
    new Response(null, { status: 503 }), Response.json({ results: [] }),
    Response.json({ results: [{ error: "unavailable" }] }),
    Response.json({ error: "unavailable", results: [{}] }),
    Response.json({ results: [{}] }, { headers: { "content-length": "300000" } })
  ]) {
    fetch.mock.mockImplementationOnce(async () => response);
    await assert.rejects(auditMermaid());
  }
});
