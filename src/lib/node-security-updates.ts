import { gt, satisfies, valid, validRange } from "semver";
import { z } from "zod";
import { readLimitedJson } from "./limited-json.js";

const advisoryUrl = "https://raw.githubusercontent.com/nodejs/security-wg/main/vuln/core/index.json";
const releaseUrl = "https://nodejs.org/dist/index.json";
const versionRange = z.string().trim().min(1).max(512).refine(range => validRange(range) !== null);
const advisoryIndex = z.record(z.string(), z.object({
  vulnerable: versionRange,
  patched: versionRange,
  affectedEnvironments: z.array(z.string()).optional()
}));
const releaseIndex = z.array(z.object({ version: z.string() })).min(1);

async function fetchIndex(url: string, signal: AbortSignal) {
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    headers: { accept: "application/json, text/plain" }
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Node.js update source returned HTTP ${response.status}`);
  }
  return readLimitedJson(response, 2 * 1024 * 1024);
}

// Match locally. Neither feed needs the server's Node version or platform.
export async function checkNodeSecurityUpdate(
  signal: AbortSignal,
  current = process.versions.node,
  platform = process.platform
): Promise<string | null> {
  const advisories = Object.values(advisoryIndex.parse(await fetchIndex(advisoryUrl, signal)));
  if (!advisories.length) throw new Error("Empty Node.js security index");

  const applicable = advisories.filter(({ affectedEnvironments, vulnerable, patched }) =>
    (!affectedEnvironments || affectedEnvironments.includes("all") || affectedEnvironments.includes(platform)) &&
    satisfies(current, vulnerable) && !satisfies(current, patched)
  );
  if (!applicable.length) return null;

  // A published advisory can precede the binaries. Only suggest an available
  // stable release on the running major line that includes a relevant fix.
  const releases = releaseIndex.parse(await fetchIndex(releaseUrl, signal));
  const major = current.split(".")[0];
  let update: string | null = null;
  let foundMajor = false;
  for (const { version } of releases) {
    if (!/^v\d+\.\d+\.\d+$/.test(version) || !valid(version)) continue;
    const candidate = version.slice(1);
    if (!candidate.startsWith(`${major}.`)) continue;
    foundMajor = true;
    if (!gt(candidate, update ?? current)) continue;
    if (applicable.some(({ patched }) => satisfies(candidate, patched))) update = candidate;
  }
  if (!foundMajor) throw new Error("Missing Node.js release line");
  return update;
}
