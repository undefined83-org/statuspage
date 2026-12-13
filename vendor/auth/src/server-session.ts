import { countOutcome, type AuthCounters } from './counters.ts';
import { clearCookie, readCookie, serializeCookie } from './cookies.ts';
import { randomUUID } from 'node:crypto';
import { randomToken, sign, unsign } from './crypto.ts';
import type { RequestLike } from './request.ts';

export interface SessionRecord<D> {
  id: string;
  data: D;
  createdAt: number;
  lastSeenAt: number;
  revokedAt?: number;
}

/** Where a product keeps its session records. Implement it over the product's own database. */
export interface SessionStore<D> {
  create(record: SessionRecord<D>): Promise<void>;
  get(id: string): Promise<SessionRecord<D> | null>;
  touch(id: string, lastSeenAt: number): Promise<void>;
  revoke(id: string, revokedAt: number): Promise<void>;
}

export interface ServerSessionOptions<D> {
  cookieName: string;
  /** HMAC key for the cookie, at least 32 characters. */
  secret: string;
  store: SessionStore<D>;
  idleSeconds: number;
  absoluteSeconds: number;
  /** Write `lastSeenAt` at most this often. Default 60 s. */
  touchIntervalSeconds?: number;
  /**
   * Session id format. `token` (default) is 43-character base64url, 256 bits.
   * `uuid` is a v4 UUID, for products whose existing session records are keyed by UUID.
   */
  idFormat?: 'token' | 'uuid';
  now?: () => number;
  counters?: AuthCounters;
}

const ID_FORMATS = {
  token: { pattern: /^[A-Za-z0-9_-]{43}$/, create: () => randomToken(32) },
  uuid: { pattern: /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, create: () => randomUUID() },
} as const;

/**
 * Revocable server-side sessions. The cookie holds only a random id and its
 * HMAC-SHA256 (`id.base64url(hmac)`); the record lives in `store`.
 */
export function serverSessions<D>(options: ServerSessionOptions<D>) {
  if (options.secret.length < 32) throw new TypeError('serverSessions secret must be at least 32 characters');
  if (!(options.idleSeconds > 0 && options.absoluteSeconds >= options.idleSeconds)) throw new TypeError('need 0 < idleSeconds <= absoluteSeconds');
  const now = options.now ?? (() => Date.now());
  const touchMs = (options.touchIntervalSeconds ?? 60) * 1000;
  const ids = ID_FORMATS[options.idFormat ?? 'token'];

  function live(record: SessionRecord<D> | null, at: number): boolean {
    return record !== null
      && record.revokedAt === undefined
      && at - record.createdAt < options.absoluteSeconds * 1000
      && at - record.lastSeenAt < options.idleSeconds * 1000;
  }

  function cookieFor(record: SessionRecord<D>): string {
    const remaining = Math.max(1, Math.floor((record.createdAt + options.absoluteSeconds * 1000 - now()) / 1000));
    return serializeCookie(options.cookieName, sign(options.secret, record.id), remaining);
  }

  function idFrom(request: RequestLike): string | null {
    const raw = readCookie(request, options.cookieName);
    const id = raw === null ? null : unsign(options.secret, raw);
    return id !== null && ids.pattern.test(id) ? id : null;
  }

  async function create(data: D) {
    const at = now();
    const record: SessionRecord<D> = { id: ids.create(), data, createdAt: at, lastSeenAt: at };
    await options.store.create(record);
    const result = { session: record, setCookie: cookieFor(record) };
    if (options.counters) countOutcome(options.counters, 'session.issued');
    return result;
  }

  async function read(request: RequestLike): Promise<SessionRecord<D> | null> {
    const id = idFrom(request);
    if (id === null) {
      if (options.counters) countOutcome(options.counters, readCookie(request, options.cookieName) === null ? 'session.missing' : 'session.invalid');
      return null;
    }
    const record = await options.store.get(id);
    const at = now();
    if (record === null || !live(record, at)) {
      if (options.counters) countOutcome(options.counters, record === null ? 'session.invalid' : record.revokedAt !== undefined ? 'session.revoked' : 'session.expired');
      return null;
    }
    if (at - record.lastSeenAt >= touchMs) {
      await options.store.touch(id, at);
      record.lastSeenAt = at;
    }
    if (options.counters) countOutcome(options.counters, 'session.valid');
    return record;
  }

  async function revoke(request: RequestLike): Promise<void> {
    const id = idFrom(request);
    if (id !== null) {
      await options.store.revoke(id, now());
      if (options.counters) countOutcome(options.counters, 'session.revoke.success');
    }
  }

  return {
    create,
    read,
    revoke,
    /** Replace the session with a new id (on privilege change). The old record is revoked first. */
    async rotate(request: RequestLike, data: D) {
      await revoke(request);
      return create(data);
    },
    clearCookie: clearCookie(options.cookieName),
  };
}

/** In-process store for tests and single-replica development only. */
export function memorySessionStore<D>(): SessionStore<D> & { size(): number } {
  const records = new Map<string, SessionRecord<D>>();
  return {
    async create(record) { records.set(record.id, { ...record }); },
    async get(id) { const record = records.get(id); return record ? { ...record } : null; },
    async touch(id, lastSeenAt) { const record = records.get(id); if (record) record.lastSeenAt = lastSeenAt; },
    async revoke(id, revokedAt) { const record = records.get(id); if (record) record.revokedAt = revokedAt; },
    size: () => records.size,
  };
}

