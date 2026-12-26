import { countOutcome, type AuthCounters } from './counters.ts';
import { clearCookie, readCookie, serializeCookie } from './cookies.ts';
import { sealer } from './crypto.ts';
import type { RequestLike } from './request.ts';

export interface SealedValue {
  /** Epoch milliseconds after which the value is no longer accepted. */
  expires: number;
}

export interface SealedSessionOptions {
  cookieName: string;
  /** At least 32 characters. The cookie is AES-256-GCM sealed with a key derived from this value. */
  secret: string;
  /** Short lowercase purpose, e.g. `nextao/session`. Omitting it is deprecated: it uses the legacy SHA-256 key. */
  label?: string;
  /** With a label, also read legacy unlabeled values during migration. Default false; reissue to re-seal. */
  acceptUnlabeled?: boolean;
  maxLength?: number;
  now?: () => number;
  counters?: AuthCounters;
}

/**
 * A stateless session carried entirely in an encrypted cookie. It cannot be
 * revoked before `expires`; prefer `serverSessions` for new products.
 * Calling without `label` is deprecated; use a purpose label for new cookies.
 */
export function sealedSession<T extends SealedValue>(options: SealedSessionOptions) {
  if (options.secret.length < 32) throw new TypeError('sealedSession secret must be at least 32 characters');
  const box = sealer(options.secret, options.label);
  const legacy = options.label !== undefined && options.acceptUnlabeled ? sealer(options.secret) : undefined;
  const maxLength = options.maxLength ?? 12000;
  const now = options.now ?? (() => Date.now());

  function open(sealed: string | null): T | null {
    if (!sealed || sealed.length > maxLength) {
      if (options.counters) countOutcome(options.counters, !sealed ? 'session.missing' : 'session.invalid');
      return null;
    }
    const value = (box.open(sealed) ?? legacy?.open(sealed)) as T | null;
    const valid = value && typeof value === 'object' && typeof value.expires === 'number' && value.expires > now();
    if (options.counters) countOutcome(options.counters, valid ? 'session.valid' : value && typeof value === 'object' && typeof value.expires === 'number' ? 'session.expired' : 'session.invalid');
    return valid ? value : null;
  }

  function cookie(sealed: string, maxAgeSeconds: number): string {
    const result = serializeCookie(options.cookieName, sealed, maxAgeSeconds);
    if (options.counters) countOutcome(options.counters, 'session.issued');
    return result;
  }

  return {
    seal: (value: T): string => box.seal(value),
    open,
    read: (request: RequestLike): T | null => open(readCookie(request, options.cookieName)),
    cookie,
    issue: (value: T, maxAgeSeconds: number): string => cookie(box.seal(value), maxAgeSeconds),
    clearCookie: clearCookie(options.cookieName),
  };
}
