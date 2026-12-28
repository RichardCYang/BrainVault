import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
// In offline mode npm can return an empty report without contacting the registry.
export const auditOptions = [
  "--no-offline", "--package-lock",
  "--include=prod", "--include=dev", "--include=optional", "--include=peer"
];

// Called by both startup and the running server. This function never installs packages.
export async function auditDependencies(signal) {
  const options = { cwd: root, signal, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 };
  const lock = await execute(process.execPath, ["scripts/lockfile-registry.mjs"], options);
  if (!signal) process.stdout.write(lock.stdout);

  const cli = process.env.npm_execpath || (process.platform === "win32"
    ? join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")
    : null);
  const args = ["audit", "--json", "--audit-level=info", ...auditOptions];
  let status = 0;
  let stdout;
  try {
    ({ stdout } = await execute(cli ? process.execPath : "npm", cli ? [cli, ...args] : args, options));
  } catch (error) {
    // npm also returns 1 for registry errors. Validate the complete report below.
    if (error.code !== 1 || error.killed) throw error;
    status = error.code;
    stdout = error.stdout;
  }
  let report;
  try {
    report = JSON.parse(stdout);
  } catch {
    throw new Error("npm audit did not return a JSON report.");
  }
  const total = report?.metadata?.vulnerabilities?.total;
  const packages = report?.metadata?.dependencies?.total;
  const findings = report?.vulnerabilities;
  if (report?.error || !Number.isSafeInteger(packages) || packages <= 0 ||
      !findings || typeof findings !== "object" || Array.isArray(findings) ||
      Object.keys(findings).length !== total || status !== (total ? 1 : 0)) {
    throw new Error("npm audit failed. Check registry access and run npm audit for details.");
  }

  const fixable = [];
  const unpatched = [];
  for (const [name, finding] of Object.entries(findings)) {
    // Only an explicit false means npm has no patched version to offer.
    if (finding?.fixAvailable === false) unpatched.push(name);
    else if (finding?.fixAvailable === true || finding?.fixAvailable?.version) fixable.push(name);
    else throw new Error(`Missing npm fix information for ${name}.`);
  }
  return { fixable, unpatched };
}
