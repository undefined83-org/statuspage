/**
 * Coalesce concurrent calls with the same key into one. A successful result is
 * reused for `holdMs` after it started, so a second caller holding the same
 * rotating refresh token gets the same answer instead of a rejected reuse.
 * Failures are forgotten at once. Per process only.
 */
export function singleFlight<T>(options: { holdMs?: number; now?: () => number } = {}) {
  const holdMs = options.holdMs ?? 30_000;
  const now = options.now ?? (() => Date.now());
  const flights = new Map<string, { promise: Promise<T>; until: number }>();

  return function run(key: string, task: () => Promise<T>): Promise<T> {
    const at = now();
    for (const [old, flight] of flights) if (flight.until < at) flights.delete(old);
    const existing = flights.get(key);
    if (existing) return existing.promise;
    const promise = task();
    flights.set(key, { promise, until: at + holdMs });
    promise.catch(() => flights.delete(key));
    return promise;
  };
}
