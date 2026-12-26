import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt) as (password: string, salt: Buffer, keylen: number, options: ScryptOptions) => Promise<Buffer>;

export interface PasswordHashOptions {
  /** Scrypt log2(N). Default 17; lower costs are for tests only. */
  ln?: number;
}

function cost(options: PasswordHashOptions): number {
  const ln = options.ln ?? 17;
  if (!Number.isInteger(ln) || ln < 10 || ln > 20) throw new TypeError('scrypt ln must be 10..20');
  return ln;
}

function parse(hash: string) {
  const match = /^\$scrypt\$ln=(1[0-9]|20),r=8,p=1\$([A-Za-z0-9_-]{22})\$([A-Za-z0-9_-]{43})$/.exec(hash);
  if (!match || match[0] !== hash) return null;
  const salt = Buffer.from(match[2]!, 'base64url');
  const key = Buffer.from(match[3]!, 'base64url');
  if (salt.toString('base64url') !== match[2] || key.toString('base64url') !== match[3]) return null;
  return { ln: Number(match[1]), salt, key };
}

async function keyFor(password: string, salt: Buffer, ln: number): Promise<Buffer> {
  const N = 2 ** ln;
  return derive(password.normalize('NFKC'), salt, 32, { N, r: 8, p: 1, maxmem: Math.max(256 * 1024 * 1024, 128 * N * 8 + 1024 * 1024) });
}

/** Salted scrypt, with NFKC-normalised passwords. */
export async function hashPassword(password: string, options: PasswordHashOptions = {}): Promise<string> {
  const ln = cost(options);
  const salt = randomBytes(16);
  const key = await keyFor(password, salt, ln);
  return `$scrypt$ln=${ln},r=8,p=1$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

/** Malformed hashes are refused before scrypt runs. */
export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  const parsed = parse(hash);
  return parsed !== null && timingSafeEqual(parsed.key, await keyFor(password, parsed.salt, parsed.ln));
}

/** True for malformed hashes or costs below the requested one. Never downgrade. */
export function needsRehash(hash: string, options: PasswordHashOptions = {}): boolean {
  const ln = cost(options);
  const parsed = parse(hash);
  return parsed === null || parsed.ln < ln;
}
