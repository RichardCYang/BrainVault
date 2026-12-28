import { spawnSync } from "node:child_process";
import { isMainThread } from "node:worker_threads";
import { auditDependencies, auditOptions } from "./dependency-audit.mjs";

const npm = process.env.npm_execpath;

async function checkDependencies() {
  if (!npm) throw new Error("Start BrainVault using npm start or npm run dev.");
  if (process.env.npm_config_offline === "true") {
    throw new Error("npm audit requires registry access. Disable npm offline mode.");
  }
  console.log("[dependencies] Checking the lockfile and npm advisories...");
  let report = await auditDependencies();
  if (report.fixable.length) {
    console.log(`[dependencies] Applying compatible updates for ${report.fixable.join(", ")}...`);
    // Separate installer failures from remaining advisories. The fresh audit
    // below decides whether the remaining findings permit startup.
    const fix = spawnSync(process.execPath, [
      npm, "audit", "fix", ...auditOptions, "--audit-level=none",
      "--no-force", "--ignore-scripts", "--no-package-lock-only"
    ], { cwd: new URL("../", import.meta.url), stdio: "inherit" });
    if (fix.status !== 0) throw new Error("npm audit fix failed. Check the installation and retry.");
    report = await auditDependencies();
    if (report.fixable.length) {
      throw new Error(`Updates still required for ${report.fixable.join(", ")}. Review npm audit and update manually.`);
    }
  }
  // The development watcher launches the server in a child process.
  process.env.BRAINVAULT_INITIAL_DEPENDENCY_AUDIT = JSON.stringify({
    checkedAt: Date.now(), unpatched: report.unpatched.length
  });
  if (report.unpatched.length) {
    console.warn(`[dependencies] No fix available for ${report.unpatched.join(", ")}. Starting with known vulnerabilities.`);
  } else {
    console.log("[dependencies] npm audit passed.");
  }
}

try {
  // Node also preloads --import modules in collaboration worker threads.
  if (isMainThread) await checkDependencies();
} catch (error) {
  console.error("[dependencies] Refusing to start BrainVault.", error.message);
  process.exit(1);
}
