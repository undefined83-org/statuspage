import { randomToken, sha256 } from './crypto.ts';

export interface Pkce {
  verifier: string;
  challenge: string;
  method: 'S256';
}

/** A fresh PKCE pair: a 256-bit verifier and its S256 challenge. */
export function createPkce(): Pkce {
  const verifier = randomToken(32);
  return { verifier, challenge: sha256(verifier), method: 'S256' };
}
