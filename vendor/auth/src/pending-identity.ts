import { countOutcome, type AuthCounters } from './counters.ts';
import type { Identity } from './providers/oauth.ts';
import type { RequestLike } from './request.ts';
import { sealedSession } from './sealed-session.ts';

export interface PendingIdentityOptions {
  cookieName: string;
  secret: string;
  ttlSeconds?: number;
  counters?: AuthCounters;
}

/**
 * For a callback identity with no linked user: offer “create an account with this
 * identity” or “sign in another way, then connect it”. Never match by email.
 */
export function pendingIdentity(options: PendingIdentityOptions) {
  const ttl = options.ttlSeconds ?? 600;
  if (!Number.isFinite(ttl) || ttl <= 0) throw new TypeError('pending identity ttlSeconds must be positive');
  const session = sealedSession<{ identity: Identity; expires: number }>({ cookieName: options.cookieName, secret: options.secret, label: 'pending-identity' });
  return {
    issue(identity: Identity): string {
      const cookie = session.issue({ identity, expires: Date.now() + ttl * 1000 }, ttl);
      if (options.counters) countOutcome(options.counters, 'pending.issued');
      return cookie;
    },
    read(request: RequestLike): Identity | null {
      const identity = session.read(request)?.identity;
      if (options.counters) countOutcome(options.counters, 'pending.read');
      return identity && typeof identity.issuer === 'string' && identity.issuer.length > 0
        && typeof identity.subject === 'string' && identity.subject.length > 0
        && [identity.username, identity.email, identity.name].every(value => value === undefined || typeof value === 'string') ? identity : null;
    },
    clearCookie: session.clearCookie,
  };
}
