import { createHmac } from "node:crypto";
import { hmacKeys } from "./hmac-keys.js";
import type { DbClient } from "./db.js";
import { BoundedRateLimitStore } from "./bounded-rate-limit-store.js";

const stores = new Map<string, BoundedRateLimitStore>();

// Keep request admission in memory. Never persist usernames, addresses,
// tokens or in-flight upload leases. The instance lease protects the writer.
export function checkpointedRateLimitStore(scope: string) {
  if (stores.has(scope)) throw new Error(`Duplicate rate limit scope: ${scope}`);
  const counters = new BoundedRateLimitStore();
  const digest = (key: string) => createHmac("sha256", hmacKeys.rateLimit)
    .update(`brainvault:rate-limit:\0${scope}\0${key}`).digest("hex");
  stores.set(scope, counters);
  return {
    localKeys: true,
    init: (options: { windowMs: number }) => counters.init(options),
    get: (key: string) => counters.get(digest(key)),
    increment: (key: string, amount?: number) => counters.increment(digest(key), amount),
    decrement: (key: string) => counters.decrement(digest(key)),
    resetKey: (key: string) => counters.resetKey(digest(key)),
    resetAll: () => counters.resetAll()
  };
}

export async function startRateLimitCheckpoints(client: DbClient) {
  for (const [scope, store] of stores) {
    const row = await client.queryOne<{ counters: string }>(
      "SELECT counters FROM rate_limit_checkpoints WHERE scope = ?", [scope]
    );
    if (row) store.restore(row.counters);
  }

  let running: Promise<void> | undefined;
  let lostLease = false;
  async function flush() {
    for (const [scope, store] of stores) {
      if (lostLease) return;
      await store.checkpoint(async (json) => {
        await client.execute(
          `INSERT INTO rate_limit_checkpoints (scope, counters) VALUES (?, ?)
           ON DUPLICATE KEY UPDATE counters = VALUES(counters)`,
          [scope, json]
        );
      }).catch(() => console.warn(`[rate-limit] Could not save ${scope} counters.`));
    }
  }
  const timer = setInterval(() => {
    if (!running) running = flush().finally(() => { running = undefined; });
  }, 5_000);
  timer.unref();

  return async (leaseLost: boolean) => {
    clearInterval(timer);
    lostLease = leaseLost;
    await running;
    if (!lostLease) await flush();
  };
}
