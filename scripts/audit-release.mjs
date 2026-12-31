import { z } from "zod";
import { readLimitedJson } from "../src/lib/limited-json.ts";
import { assertCurrentNodeSecurityFloors, checkNodeSecurityUpdate } from "../src/lib/node-security-updates.ts";
import { assertSupportedNodeRuntime } from "../src/lib/runtime-security.ts";
import { MERMAID_VERSION } from "./vendor-mermaid.mjs";

// The browser bundle comes from a verified tarball outside package-lock.json.
// OSV's batch endpoint returns only advisory IDs and timestamps. A clean
// response must still have exactly one result for our one package.
const osvReport = z.strictObject({
  results: z.tuple([z.strictObject({
    vulns: z.array(z.object({ id: z.string().min(1) })).optional()
  })])
});

export async function auditMermaid() {
  const response = await fetch("https://api.osv.dev/v1/querybatch", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      queries: [{ package: { ecosystem: "npm", name: "mermaid" }, version: MERMAID_VERSION }]
    }),
    redirect: "error",
    signal: AbortSignal.timeout(15_000)
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Mermaid advisory check returned HTTP ${response.status}`);
  }
  const { results: [result] } = osvReport.parse(await readLimitedJson(response, 256 * 1024));
  if (result.vulns?.length) {
    throw new Error(`mermaid@${MERMAID_VERSION} requires review: ${result.vulns.map(v => v.id).join(", ")}`);
  }
}

if (import.meta.main) {
  assertSupportedNodeRuntime();
  const signal = AbortSignal.timeout(45_000);
  await assertCurrentNodeSecurityFloors(signal);
  const update = await checkNodeSecurityUpdate(signal);
  if (update) throw new Error(`Update the running Node.js ${process.versions.node} to ${update} before release.`);
  await auditMermaid();
  console.log(`Node.js security checks and OSV check for mermaid@${MERMAID_VERSION} passed.`);
}
