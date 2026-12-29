import type { Store, Options, ClientRateLimitInfo, IncrementResponse } from "express-rate-limit";

export const defaultRateLimitMaxKeys = 10_000;
type Counter = { totalHits: number; expiresAt: number };

/** A bounded, process-local fixed-window store. Never evict a live counter:
 * doing so would let key churn reset a victim's brute-force budget. At capacity,
 * new keys fail closed through the normal 429 handler without allocating state.
 */
export class BoundedRateLimitStore implements Store {
  readonly localKeys = true;
  private readonly counters = new Map<string, Counter>();
  private readonly maxKeys: number;
  private readonly clock: () => number;
  private windowMs = 60_000;
  private lastNow = 0;
  private changed = false;

  constructor(maxKeys = defaultRateLimitMaxKeys, clock: () => number = Date.now) {
    if (!Number.isSafeInteger(maxKeys) || maxKeys < 1) throw new RangeError("Invalid rate-limit key capacity");
    this.maxKeys = maxKeys;
    this.clock = clock;
  }

  init(options: Pick<Options, "windowMs">): void {
    if (!Number.isSafeInteger(options.windowMs) || options.windowMs < 1) {
      throw new RangeError("Invalid rate-limit window");
    }
    this.windowMs = options.windowMs;
  }

  get size(): number { return this.counters.size; }

  private now(): number {
    // Preserve expiry ordering even when the wall clock moves backwards.
    this.lastNow = Math.max(this.lastNow, this.clock());
    return this.lastNow;
  }

  private prune(now: number): void {
    // Fixed windows and insertion order make this amortized O(1), rather than
    // scanning all live keys for each hostile request at the capacity boundary.
    for (const [key, counter] of this.counters) {
      if (counter.expiresAt > now) break;
      this.counters.delete(key);
      this.changed = true;
    }
  }

  private info(counter: Counter): ClientRateLimitInfo {
    return { totalHits: counter.totalHits, resetTime: new Date(counter.expiresAt) };
  }

  async get(key: string): Promise<ClientRateLimitInfo | undefined> {
    this.prune(this.now());
    const counter = this.counters.get(key);
    return counter ? this.info(counter) : undefined;
  }

  async increment(key: string, amount = 1): Promise<IncrementResponse> {
    if (!Number.isSafeInteger(amount) || amount < 1) throw new RangeError("Invalid rate-limit charge");
    const now = this.now();
    this.prune(now);
    let counter = this.counters.get(key);
    if (!counter) {
      if (this.counters.size >= this.maxKeys) {
        const oldest = this.counters.values().next().value as Counter;
        return { totalHits: Number.MAX_SAFE_INTEGER, resetTime: new Date(oldest.expiresAt) };
      }
      counter = { totalHits: 0, expiresAt: now + this.windowMs };
      this.counters.set(key, counter);
    }
    this.changed = true;
    counter.totalHits = Math.min(Number.MAX_SAFE_INTEGER, counter.totalHits + amount);
    return this.info(counter);
  }

  async decrement(key: string): Promise<void> {
    this.prune(this.now());
    const counter = this.counters.get(key);
    if (counter && counter.totalHits > 0) {
      counter.totalHits -= 1;
      this.changed = true;
    }
    // Retain zero-count entries until expiry: late completion callbacks must
    // not refund a newly-admitted counter for the same key within this window.
  }

  async resetKey(key: string): Promise<void> {
    if (this.counters.delete(key)) this.changed = true;
  }
  async resetAll(): Promise<void> {
    this.counters.clear();
    this.changed = true;
  }

  // A snapshot is taken synchronously. Edits made while the write is in
  // flight remain dirty for the next checkpoint.
  async checkpoint(write: (json: string) => Promise<void>) {
    this.prune(this.now());
    if (!this.changed) return;
    const json = JSON.stringify([...this.counters]);
    this.changed = false;
    try {
      await write(json);
    } catch (error) {
      this.changed = true;
      throw error;
    }
  }

  restore(json: string) {
    const rows = JSON.parse(json);
    if (!Array.isArray(rows) || rows.length > this.maxKeys || this.counters.size) {
      throw new Error("Invalid rate-limit snapshot");
    }
    const now = this.now();
    let lastExpiry = 0;
    for (const [key, counter] of rows) {
      if (typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key)
        || !Number.isSafeInteger(counter.totalHits) || counter.totalHits < 0
        || !Number.isSafeInteger(counter.expiresAt) || counter.expiresAt < lastExpiry) {
        throw new Error("Invalid rate-limit counter");
      }
      lastExpiry = counter.expiresAt;
      // A shorter configured window must preserve the Map's expiry order.
      const expiresAt = Math.min(now + this.windowMs, counter.expiresAt);
      if (expiresAt > now) this.counters.set(key, { totalHits: counter.totalHits, expiresAt });
      if (expiresAt <= now || expiresAt !== counter.expiresAt) this.changed = true;
    }
  }
  shutdown(): void { this.counters.clear(); }
}
