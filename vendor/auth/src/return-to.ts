export interface ReturnToOptions {
  /** The product's public origin, e.g. `https://design.undefined83.org`. */
  publicUrl: string;
  /** Paths that are never a destination, such as the auth routes themselves. */
  exclude?: readonly string[];
  maxLength?: number;
  /**
   * Also refuse percent-encoded `/` and `\` (`%2f`, `%5c`). They are harmless
   * here (the SDK never decodes), but a proxy or later decode downstream could
   * turn `%2f%2f` into `//`. For products whose routes never need them.
   */
  rejectEncodedSeparators?: boolean;
  /** Keep a `#fragment` (returned as part of the path). Refused by default. */
  allowFragment?: boolean;
}

const ALLOWED = /^[A-Za-z0-9\-._~!$&'()*+,;=:@/?%]*$/;
const ALLOWED_WITH_FRAGMENT = /^[A-Za-z0-9\-._~!$&'()*+,;=:@/?%#]*$/;
const ENCODED_CONTROL = /%(?:[01][0-9a-f]|7f)/i;
const ENCODED_SEPARATOR = /%(?:2f|5c)/i;

/**
 * A same-origin path to send the user to after sign-in, or null.
 *
 * Only a single-slash absolute path is accepted. `//`, backslashes, spaces,
 * control characters, fragments and percent-encoded control characters are
 * refused. The value is re-parsed against `publicUrl` and must stay on that
 * origin; the re-serialized path is returned. The SDK never decodes it:
 * encoded characters such as `%2f` or `%23` stay literal inside one segment,
 * so emit the result into `Location` as-is and never decode it again.
 */
export function safeReturnTo(value: unknown, options: ReturnToOptions): string | null {
  const maxLength = options.maxLength ?? 1024;
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) return null;
  if (!value.startsWith('/') || value.startsWith('//')) return null;
  if (!(options.allowFragment ? ALLOWED_WITH_FRAGMENT : ALLOWED).test(value) || ENCODED_CONTROL.test(value)) return null;
  if (options.rejectEncodedSeparators && ENCODED_SEPARATOR.test(value)) return null;

  let base: URL;
  try {
    base = new URL(options.publicUrl);
  } catch {
    return null;
  }
  if (base.protocol !== 'https:' && base.protocol !== 'http:') return null;

  let resolved: URL;
  try {
    resolved = new URL(value, base.origin);
  } catch {
    return null;
  }
  if (resolved.origin !== base.origin) return null;

  const path = resolved.pathname + resolved.search + (options.allowFragment ? resolved.hash : '');
  if (!path.startsWith('/') || path.startsWith('//')) return null;
  for (const prefix of options.exclude ?? []) {
    const bare = prefix.replace(/\/+$/, '');
    if (resolved.pathname === bare || resolved.pathname.startsWith(bare + '/')) return null;
  }
  return path;
}
