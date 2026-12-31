import { satisfies } from "semver";

export const nodeSecurityFloors = ["22.24.0", "24.24.0", "26.15.0"] as const;
const [minimumNode22, minimumNode24, minimumNode26] = nodeSecurityFloors;
export const nodeRuntimeSecurityFloor = `^${minimumNode22} || ^${minimumNode24} || >=${minimumNode26}`;

export function isNodeRuntimeSupported(version: string) {
  // process.versions.node must be a bare stable version, even where npm
  // would also accept a prefix, build metadata or surrounding whitespace.
  return /^\d+\.\d+\.\d+$/.test(version) && satisfies(version, nodeRuntimeSecurityFloor);
}

export function assertSupportedNodeRuntime(version = process.versions.node): void {
  if (isNodeRuntimeSupported(version)) return;

  throw new Error(
    `Unsupported Node.js runtime ${JSON.stringify(version)}. ` +
    `BrainVault requires a patched runtime satisfying ${nodeRuntimeSecurityFloor}. Refusing to start.`
  );
}
