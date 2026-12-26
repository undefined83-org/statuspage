import { randomToken, sha256 } from './crypto.ts';
import { ensure } from './errors.ts';

/**
 * One-time hand-off of a signed-in session from the system browser to a
 * native app. The app sends a PKCE-style challenge when it starts sign-in and
 * redeems the returned code with the matching verifier.
 */
export interface HandoffStore {
  /** Keep `value` under `codeHash` for `ttlSeconds`, bound to `challenge`. */
  put(codeHash: string, challenge: string, value: string, ttlSeconds: number): Promise<void>;
  /** Atomically consume the entry matching both hashes if unexpired and unused; return its value or null. */
  take(codeHash: string, verifierHash: string): Promise<string | null>;
}

const PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function isHandoffChallenge(value: unknown): value is string {
  return typeof value === 'string' && PATTERN.test(value);
}

export function mobileHandoff(store: HandoffStore, options: { ttlSeconds?: number } = {}) {
  const ttlSeconds = options.ttlSeconds ?? 300;
  return {
    async issue(challenge: string, value: string): Promise<string> {
      ensure(isHandoffChallenge(challenge), 400, 'invalid_mobile_challenge');
      const code = randomToken(32);
      await store.put(sha256(code), challenge, value, ttlSeconds);
      return code;
    },
    async redeem(code: unknown, verifier: unknown): Promise<string> {
      ensure(isHandoffChallenge(code) && isHandoffChallenge(verifier), 400, 'invalid_mobile_code');
      const value = await store.take(sha256(code), sha256(verifier));
      ensure(value !== null, 401, 'mobile_code_expired_or_used');
      return value;
    },
  };
}
