import { BlockList, isIP } from "node:net";
import type { createPool, Queryable } from "@status-page/core/db";
import {
  RateLimiterAbstract,
  RateLimiterMemory,
  RateLimiterPostgres,
  RateLimiterRes,
} from "rate-limiter-flexible";
import { HttpError } from "./http";
export const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";
export function securityHeaders(response: Response): Response {
  // A fresh header set also handles immutable fetch/static responses.
  const headers = new Headers(response.headers);
  if (!headers.has("content-security-policy"))
    headers.set("content-security-policy", CSP);
  if (!headers.has("referrer-policy"))
    headers.set("referrer-policy", "strict-origin-when-cross-origin");
  for (const [k, v] of Object.entries({
    "strict-transport-security": "max-age=31536000; includeSubDomains",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "permissions-policy": "geolocation=(), microphone=(), camera=()",
  }))
    headers.set(k, v);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
export class TrustedProxyIpExtractor {
  private blocks = new BlockList();
  constructor(value = process.env.STATUS_PAGE_TRUSTED_PROXIES) {
    let valid = 0;
    for (const spec of (value ?? "").split(",")) {
      const [address, prefix] = spec.trim().split("/");
      const family = isIP(address);
      if (!family || (prefix !== undefined && !/^\d+$/.test(prefix))) continue;
      const bits =
        prefix === undefined ? (family === 4 ? 32 : 128) : Number(prefix);
      if (bits > (family === 4 ? 32 : 128)) continue;
      try {
        this.blocks.addSubnet(address, bits, family === 4 ? "ipv4" : "ipv6");
        valid++;
      } catch {
        /* invalid CIDR */
      }
    }
    if (!valid) {
      this.blocks.addSubnet("127.0.0.0", 8);
      this.blocks.addAddress("::1", "ipv6");
    }
  }
  private normalize(ip: string) {
    return /^::ffff:/i.test(ip) && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
  }
  trusted(ip: string) {
    const normalized = this.normalize(ip);
    const family = isIP(normalized);
    return (
      Boolean(family) &&
      this.blocks.check(normalized, family === 4 ? "ipv4" : "ipv6")
    );
  }
  extract(peer: string, xff: string | null): string {
    // adapter-node must retain its socket-based getClientAddress: do not set ADDRESS_HEADER.
    peer = this.normalize(peer);
    if (!isIP(peer)) throw new HttpError(500);
    if (!this.trusted(peer)) return peer;
    return (
      (xff ?? "")
        .split(",")
        .reverse()
        .map((s) => this.normalize(s.trim()))
        .find((s) => isIP(s) && !this.trusted(s)) ?? peer
    );
  }
}
/**
 * Rate limits (status-page#69), on rate-limiter-flexible: every address 60
 * requests per 30 s, the admin and integration API 60 per 10 s on a budget of
 * its own, subscribe and confirm 5 per minute. Opening the admin takes about
 * ten API requests and each action a few more, so 10 per 10 s refused the
 * first click (status-page#82).
 *
 * The global limit is a per-pod shield in memory. The admin and subscriber
 * limits are kept in Postgres (table rate_limits, migration 0033), so every
 * pod counts against one budget and a flood of other addresses cannot push a
 * limited address out.
 *
 * If Postgres does not answer within STORE_DEADLINE_MS, each pod decides with
 * an in-memory limiter of the same capacity, so during an outage the shared
 * budget becomes a per-pod one. An address Postgres refused stays refused in
 * that pod's memory until its window ends (inMemoryBlockOnConsumed), store
 * outage or not, and its further requests do not reach Postgres at all.
 * Ended windows are deleted by the service's rate-limits-prune job.
 */
type Pool = ReturnType<typeof createPool>;
type PoolClient = Extract<Queryable, { release: unknown }>;
export const LIMITS = {
  global: { points: 60, duration: 30 },
  admin: { points: 60, duration: 10 },
  subscriber: { points: 5, duration: 60 },
} as const;
export const RATE_LIMIT_TABLE = "rate_limits";
/** One deadline for a limiter query, from waiting for a connection to the answer. */
export const STORE_DEADLINE_MS = 1000;
/**
 * The pool as the limiter sees it: every query settles within the deadline.
 * A connection whose query misses the deadline is destroyed, not returned to
 * the pool, so a reply lost on the network cannot keep it checked out. A
 * connection that arrives after the deadline goes back unused.
 */
function withDeadline(pool: Pool, ms: number) {
  return {
    query(query: unknown) {
      return new Promise((resolve, reject) => {
        let settled = false;
        let client: PoolClient | undefined;
        const finish = (fn: () => void) => {
          if (settled) return false;
          settled = true;
          clearTimeout(timer);
          fn();
          return true;
        };
        const timer = setTimeout(
          () =>
            finish(() => {
              client?.release(true);
              reject(new Error("rate_limit_store_deadline"));
            }),
          ms,
        );
        pool.connect().then(
          (c: PoolClient) => {
            if (settled) return c.release();
            client = c;
            c.query(query as { text: string; values?: unknown[] }).then(
              (result) => finish(() => (c.release(), resolve(result))),
              (err: Error) => finish(() => (c.release(true), reject(err))),
            );
          },
          (err: Error) => finish(() => reject(err)),
        );
      });
    },
  };
}
/** Seconds to wait, at least 1, or 0 when the request may go ahead. */
async function take(limiter: RateLimiterAbstract, key: string): Promise<number> {
  try {
    await limiter.consume(key);
    return 0;
  } catch (refused) {
    if (refused instanceof RateLimiterRes)
      return Math.max(1, Math.ceil(refused.msBeforeNext / 1000));
    throw refused;
  }
}
function stored(pool: Pool, keyPrefix: string, limit: { points: number; duration: number }, deadlineMs: number) {
  return new RateLimiterPostgres({
    storeClient: withDeadline(pool, deadlineMs),
    storeType: "pool",
    tableName: RATE_LIMIT_TABLE,
    tableCreated: true,
    clearExpiredByTimeout: false,
    keyPrefix,
    ...limit,
    inMemoryBlockOnConsumed: limit.points + 1,
    insuranceLimiter: new RateLimiterMemory({ keyPrefix, ...limit }),
  });
}
export class RateLimits {
  proxy = new TrustedProxyIpExtractor();
  global: RateLimiterAbstract = new RateLimiterMemory({ keyPrefix: "global", ...LIMITS.global });
  private stores?: { admin: RateLimiterAbstract; subscriber: RateLimiterAbstract };
  /** pool is called on the first admin or subscribe request, never at start-up. */
  constructor(
    private pool: () => Pool,
    private deadlineMs = STORE_DEADLINE_MS,
  ) {}
  private get store() {
    return (this.stores ??= {
      admin: stored(this.pool(), "admin", LIMITS.admin, this.deadlineMs),
      subscriber: stored(this.pool(), "subscriber", LIMITS.subscriber, this.deadlineMs),
    });
  }
  async check(path: string, peer: string, xff: string | null): Promise<number> {
    // The page's own scripts and styles: one visit loads many, so counting them locked out
    // people who share an address. SvelteKit answers a wrong name here without the database.
    if (path.startsWith("/_pub/immutable/")) return 0;
    const ip = this.proxy.extract(peer, xff);
    // Subscribing is public; the rest of these APIs has its own budget.
    const subscribing = path === "/api/v1/subscribe" || path.startsWith("/api/v1/subscribe/");
    const adminApi = !subscribing &&
      (path === "/api/v1" || path.startsWith("/api/v1/") || path.startsWith("/api/nextao/v1/"));
    if (adminApi) return take(this.store.admin, ip);
    const global = await take(this.global, ip);
    if (global) return global;
    return subscribing && !path.startsWith("/api/v1/subscribe/unsubscribe/")
      ? take(this.store.subscriber, ip)
      : 0;
  }
}
