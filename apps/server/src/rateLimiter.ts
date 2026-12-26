export const RATE_LIMITS = {
  PRESENCE_MAX_EVENTS: 10,
  PRESENCE_WINDOW_MS: 1_000,
  CREATE_MAX_EVENTS: 10,
  CREATE_WINDOW_MS: 60_000,
  JOIN_MAX_EVENTS: 20,
  JOIN_WINDOW_MS: 60_000,
  JOIN_FAILURE_COST: 2,
} as const;

const LAZY_PRUNE_KEY_THRESHOLD = 1_000;

export interface RateLimiterOptions {
  maxEvents: number;
  windowMs: number;
}

/**
 * Normalizes socket handshake IP addresses (strips IPv6-mapped IPv4 prefix).
 * Intentionally ignores x-forwarded-for so clients cannot spoof their IP.
 */
export function normalizeClientIp(rawAddress: string | undefined): string {
  const trimmed = rawAddress?.trim().toLowerCase();
  if (!trimmed) {
    return "unknown";
  }
  if (trimmed.startsWith("::ffff:")) {
    return trimmed.slice(7);
  }
  return trimmed;
}

/**
 * Sliding-window rate limiter with weighted cost and stale-key pruning
 * so tracking per-IP keys never grows memory without bound.
 */
export class SlidingWindowRateLimiter {
  private readonly timestamps = new Map<string, number[]>();
  private readonly maxEvents: number;
  private readonly windowMs: number;
  private lastPruneAt = 0;

  constructor(
    options: RateLimiterOptions = {
      maxEvents: RATE_LIMITS.PRESENCE_MAX_EVENTS,
      windowMs: RATE_LIMITS.PRESENCE_WINDOW_MS,
    },
  ) {
    this.maxEvents = options.maxEvents;
    this.windowMs = options.windowMs;
  }

  private pruneHistory(key: string, cutoff: number): number[] | undefined {
    const history = this.timestamps.get(key);
    if (!history) return undefined;

    let firstValidIndex = 0;
    while (firstValidIndex < history.length && history[firstValidIndex]! <= cutoff) {
      firstValidIndex++;
    }
    if (firstValidIndex === history.length) {
      this.timestamps.delete(key);
      return undefined;
    }
    if (firstValidIndex > 0) {
      history.splice(0, firstValidIndex);
    }
    return history;
  }

  private maybeLazyPrune(now: number): void {
    if (
      this.timestamps.size >= LAZY_PRUNE_KEY_THRESHOLD &&
      now - this.lastPruneAt >= this.windowMs
    ) {
      this.prune(now);
    }
  }

  canAllow(key: string, now: number = Date.now()): boolean {
    const cutoff = now - this.windowMs;
    const history = this.pruneHistory(key, cutoff);
    return !history || history.length < this.maxEvents;
  }

  record(key: string, now: number = Date.now(), cost = 1): void {
    if (cost <= 0) return;
    this.maybeLazyPrune(now);
    const cutoff = now - this.windowMs;
    const history = this.pruneHistory(key, cutoff) ?? [];
    for (let i = 0; i < cost; i++) {
      history.push(now);
    }
    this.timestamps.set(key, history);
  }

  allow(key: string, now: number = Date.now(), cost = 1): boolean {
    if (!this.canAllow(key, now)) {
      return false;
    }
    this.record(key, now, cost);
    return true;
  }

  /**
   * Checks two keys atomically (e.g. per-socket and per-IP). Only consumes
   * quota if both keys are under the limit.
   */
  allowBoth(keyA: string, keyB: string, now: number = Date.now(), cost = 1): boolean {
    if (!this.canAllow(keyA, now) || !this.canAllow(keyB, now)) {
      return false;
    }
    this.record(keyA, now, cost);
    this.record(keyB, now, cost);
    return true;
  }

  clear(key: string): void {
    this.timestamps.delete(key);
  }

  /**
   * Removes keys with no remaining timestamps inside the active window.
   */
  prune(now: number = Date.now()): number {
    this.lastPruneAt = now;
    const cutoff = now - this.windowMs;
    let removed = 0;
    for (const key of this.timestamps.keys()) {
      const before = this.timestamps.get(key);
      if (!before) continue;
      const latest = before[before.length - 1];
      if (latest === undefined || latest <= cutoff) {
        this.timestamps.delete(key);
        removed++;
      } else {
        this.pruneHistory(key, cutoff);
      }
    }
    return removed;
  }

  /** Exposed for tests/diagnostics to verify bounded memory usage. */
  get trackedKeys(): number {
    return this.timestamps.size;
  }
}

export { SlidingWindowRateLimiter as PresenceRateLimiter };
