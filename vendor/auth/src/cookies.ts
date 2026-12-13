import { header, type RequestLike } from './request.ts';

/** Largest `Cookie` header the SDK parses. Beyond it, no cookie is trusted. */
export const MAX_COOKIE_HEADER = 16384;

const NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const VALUE = /^[!#$%&'()*+\-./0-9:<=>?@A-Z[\]^_`a-z{|}~]*$/;

/**
 * Every auth cookie gets the same attributes, decided once:
 * HttpOnly, Secure, SameSite=Lax, Path=/, and never a Domain.
 */
export function serializeCookie(name: string, value: string, maxAgeSeconds: number): string {
  if (!NAME.test(name)) throw new TypeError(`invalid cookie name: ${name}`);
  if (!VALUE.test(value)) throw new TypeError(`invalid cookie value for ${name}`);
  if (!Number.isInteger(maxAgeSeconds) || maxAgeSeconds < 0) throw new TypeError('maxAgeSeconds must be a non-negative integer');
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

export function clearCookie(name: string): string {
  return serializeCookie(name, '', 0);
}

/**
 * The value of cookie `name`, or null. A name sent more than once is treated
 * as absent: a sibling subdomain could have planted the extra copy.
 */
export function readCookie(request: RequestLike, name: string): string | null {
  const raw = header(request, 'cookie');
  if (!raw || raw.length > MAX_COOKIE_HEADER) return null;
  let found: string | null = null;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0 || part.slice(0, eq).trim() !== name) continue;
    if (found !== null) return null;
    found = part.slice(eq + 1).trim();
  }
  return found === '' ? null : found;
}
