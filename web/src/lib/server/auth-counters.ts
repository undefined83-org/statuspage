import { authCounters, type AuthCounterName } from "@undefined83/auth";

// One process-local sink shared by login, product sessions and the health route.
export const counters = authCounters();
const resolved = new WeakSet<Request>();

export function countAuth(name: AuthCounterName): void {
  try {
    counters.count(name);
  } catch {
    // Observability must never change an authentication result.
  }
}

export function countSession(request: Request, name: AuthCounterName): void {
  if (resolved.has(request)) return;
  resolved.add(request);
  countAuth(name);
}
