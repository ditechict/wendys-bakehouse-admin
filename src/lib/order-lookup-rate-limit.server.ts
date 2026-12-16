/**
 * Small in-memory failure limiter for the public order-status lookup. It slows
 * repeated guessing of order references and access tokens. Serverless
 * instances keep their own counters, so this is a deterrent, not a global
 * quota.
 */
export type LookupRateLimiter = {
  isLimited(key: string): boolean;
  recordFailure(key: string): void;
};

export function createLookupRateLimiter(options: {
  maxFailures?: number;
  windowMs?: number;
  now?: () => number;
} = {}): LookupRateLimiter {
  const maxFailures = options.maxFailures ?? 10;
  const windowMs = options.windowMs ?? 15 * 60 * 1000;
  const now = options.now ?? Date.now;
  const failures = new Map<string, number[]>();

  function recentFailures(key: string): number[] {
    const cutoff = now() - windowMs;
    const recent = (failures.get(key) ?? []).filter((time) => time > cutoff);
    if (recent.length === 0) failures.delete(key);
    else failures.set(key, recent);
    return recent;
  }

  return {
    isLimited(key: string): boolean {
      return recentFailures(key).length >= maxFailures;
    },
    recordFailure(key: string): void {
      const recent = recentFailures(key);
      recent.push(now());
      failures.set(key, recent);
      if (failures.size > 10_000) {
        for (const candidate of [...failures.keys()]) recentFailures(candidate);
      }
    },
  };
}

/** Use the first forwarded client address as the limiter key. */
export function lookupClientKey(headers: Headers): string {
  const forwarded = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  const address =
    forwarded || headers.get("x-real-ip")?.trim() || headers.get("cf-connecting-ip")?.trim();
  return address || "unknown";
}

export const orderLookupRateLimiter = createLookupRateLimiter();
