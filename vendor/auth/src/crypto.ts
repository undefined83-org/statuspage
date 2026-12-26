import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';

/** `bytes` random bytes as base64url. 32 bytes gives a 43-character, 256-bit token. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function sha256(value: string | Buffer, encoding: 'base64url' | 'hex' = 'base64url'): string {
  return createHash('sha256').update(value).digest(encoding);
}

/** Constant-time string comparison. Hashing first hides the length of either input. */
export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

export function hmac(secret: string, value: string): string {
  return createHmac('sha256', secret).update(value).digest('base64url');
}

/** `value.signature`, where the signature is HMAC-SHA256 over `value`. */
export function sign(secret: string, value: string): string {
  return `${value}.${hmac(secret, value)}`;
}

/** The signed value, or null when the signature does not match. */
export function unsign(secret: string, signed: string): string | null {
  const dot = signed.lastIndexOf('.');
  if (dot <= 0) return null;
  const value = signed.slice(0, dot);
  return safeEqual(signed.slice(dot + 1), hmac(secret, value)) ? value : null;
}

const IV_BYTES = 12;
const TAG_BYTES = 16;

/**
 * AES-256-GCM sealing, encoded as base64url of `iv | tag | ciphertext`.
 * A label derives a purpose-specific key with HKDF-SHA256. Without a label,
 * the key is SHA-256(secret), preserving NextAO's existing cookies.
 * Calling without a label is deprecated; use a short lowercase purpose for new values.
 */
export function sealer(secret: string, label?: string) {
  if (label !== undefined && !/^[a-z0-9][a-z0-9/_.-]{0,63}$/.test(label)) throw new TypeError('seal label must be lowercase and short');
  const key = label === undefined
    ? createHash('sha256').update(secret).digest()
    : Buffer.from(hkdfSync('sha256', secret, '', `undefined83-auth/seal:${label}`, 32));
  return {
    seal(value: unknown): string {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
    },
    open(sealed: string): unknown {
      try {
        const bytes = Buffer.from(sealed, 'base64url');
        // Refuse non-canonical encodings: Buffer ignores stray trailing characters.
        if (bytes.length <= IV_BYTES + TAG_BYTES || bytes.toString('base64url') !== sealed) return null;
        const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, IV_BYTES));
        decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
        const plain = Buffer.concat([decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
        return JSON.parse(plain.toString('utf8'));
      } catch {
        return null;
      }
    },
  };
}
