import { hmac, sign, unsign } from './crypto.ts';

export interface CapabilityTokenOptions<T> {
  /** The product's secret. Each `label` derives its own key from it, so no two uses share a key. */
  secret: string;
  /** What these tokens are for, e.g. `open-design/frame-pass`. */
  label: string;
  ttlSeconds: number;
  /** Type guard for the claims; anything it rejects is not a token. */
  validate: (claims: unknown) => claims is T;
  maxLength?: number;
  now?: () => number;
}

/**
 * Signed, expiring capability tokens for URLs: `base64url(JSON).base64url(HMAC)`.
 * The claims are readable by whoever holds the token (signed, not encrypted);
 * put only ids in them. A token in a URL is a bearer credential: keep lifetimes
 * short, re-check access on every use, and redact it from logs.
 */
export function capabilityTokens<T extends Record<string, unknown>>(options: CapabilityTokenOptions<T>) {
  if (options.secret.length < 16) throw new TypeError('capability secret too short');
  if (!/^[a-z0-9][a-z0-9/_.-]{0,63}$/.test(options.label)) throw new TypeError('capability label must be lowercase and short');
  if (!(options.ttlSeconds > 0)) throw new TypeError('ttlSeconds must be positive');
  const key = hmac(options.secret, `undefined83-auth/capability:${options.label}`);
  const maxLength = options.maxLength ?? 2048;
  const now = options.now ?? (() => Date.now());

  return {
    issue(claims: T): string {
      if (!options.validate(claims)) throw new TypeError('claims rejected by validate');
      const exp = now() + options.ttlSeconds * 1000;
      return sign(key, Buffer.from(JSON.stringify({ ...claims, exp })).toString('base64url'));
    },
    /** The claims (with `exp`, epoch ms) of a genuine, unexpired token, or null. */
    read(token: string | null | undefined): (T & { exp: number }) | null {
      if (typeof token !== 'string' || token.length === 0 || token.length > maxLength) return null;
      const payload = unsign(key, token);
      if (payload === null || !/^[A-Za-z0-9_-]+$/.test(payload)) return null;
      let parsed: unknown;
      try {
        const bytes = Buffer.from(payload, 'base64url');
        if (bytes.toString('base64url') !== payload) return null;
        parsed = JSON.parse(bytes.toString('utf8'));
      } catch {
        return null;
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
      const { exp, ...claims } = parsed as Record<string, unknown>;
      if (typeof exp !== 'number' || !Number.isFinite(exp) || exp <= now()) return null;
      return options.validate(claims) ? { ...(claims as T), exp } : null;
    },
  };
}
