import { auditDependencies } from "#dependency-audit";
import { checkNodeSecurityUpdate } from "./node-security-updates.js";

const checkIntervalMs = 6 * 60 * 60_000;
const retryIntervalMs = 15 * 60_000;
type CheckState<T> = T & { checkedAt: number | null; failed: boolean };

// Each source has its own clock and last successful result. A registry outage
// must not delay the Node.js check or clear a warning from the other source.
class PeriodicMonitor<T extends object> {
  private timer?: NodeJS.Timeout;
  private controller?: AbortController;
  private readonly check: (signal: AbortSignal) => Promise<T>;
  private readonly label: string;
  protected status: CheckState<T>;

  constructor(label: string, initial: T, check: (signal: AbortSignal) => Promise<T>) {
    this.label = label;
    this.check = check;
    this.status = { ...initial, checkedAt: null, failed: false };
  }

  getStatus(): Readonly<CheckState<T>> {
    return this.status;
  }

  start() {
    if (this.controller) return;
    this.controller = new AbortController();
    const delay = this.status.checkedAt ? this.status.checkedAt + checkIntervalMs - Date.now() : 0;
    this.schedule(this.controller.signal, Math.max(0, delay));
  }

  stop() {
    clearTimeout(this.timer);
    this.controller?.abort();
    this.controller = undefined;
  }

  private schedule(signal: AbortSignal, delay: number) {
    this.timer = setTimeout(() => void this.refresh(signal), delay);
    this.timer.unref();
  }

  private async refresh(signal: AbortSignal) {
    try {
      const result = await this.check(signal);
      if (signal.aborted) return;
      this.status = { ...result, checkedAt: Date.now(), failed: false };
    } catch {
      if (signal.aborted) return;
      this.status = { ...this.status, failed: true };
      console.warn(`[${this.label}] Check failed. Keeping the last result and retrying in 15 minutes.`);
    }
    this.schedule(signal, this.status.failed ? retryIntervalMs : checkIntervalMs);
  }
}

export class DependencyMonitor extends PeriodicMonitor<{ fixable: number; unpatched: number }> {
  constructor(audit = auditDependencies) {
    super("dependencies", { fixable: 0, unpatched: 0 }, async (signal) => {
      const { fixable, unpatched } = await audit(signal);
      if (!signal.aborted && (fixable.length || unpatched.length)) {
        console.warn(`[dependencies] Packages with known vulnerabilities: ${[...fixable, ...unpatched].join(", ")}.`);
      }
      return { fixable: fixable.length, unpatched: unpatched.length };
    });
  }

  override start(initial?: string) {
    // A development watcher may restart the server hours after its initial audit.
    if (initial && !this.status.checkedAt) {
      try {
        const { checkedAt, unpatched } = JSON.parse(initial);
        if (Number.isSafeInteger(checkedAt) && checkedAt > 0 && checkedAt <= Date.now()
            && Number.isSafeInteger(unpatched) && unpatched >= 0) {
          this.status = { checkedAt, unpatched, fixable: 0, failed: false };
        }
      } catch {
        // Missing or invalid startup data requires an immediate read-only check.
      }
    }
    super.start();
  }
}

export const dependencyMonitor = new DependencyMonitor();
export const runtimeMonitor = new PeriodicMonitor<{ updateVersion: string | null }>(
  "node-runtime", { updateVersion: null }, async (signal) => {
    const updateVersion = await checkNodeSecurityUpdate(signal);
    if (updateVersion) console.warn(`[node-runtime] Node.js ${process.versions.node} has a security update. Install ${updateVersion} and restart.`);
    return { updateVersion };
  }
);
