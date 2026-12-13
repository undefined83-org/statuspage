import { counted, type AuthCounters } from './counters.ts';
import { randomBytes } from 'node:crypto';
import { randomToken, sha256 } from './crypto.ts';
import { ensure } from './errors.ts';
import { hashPassword, needsRehash, verifyPassword, type PasswordHashOptions } from './password-hash.ts';
import type { Identity } from './providers/oauth.ts';

export { hashPassword, needsRehash, verifyPassword, type PasswordHashOptions } from './password-hash.ts';
export { pendingIdentity, type PendingIdentityOptions } from './pending-identity.ts';

export const PASSWORD_ISSUER = 'urn:undefined83:password';

export interface PasswordAccount {
  id: string;
  username: string;
  usernameKey: string;
  passwordHash: string;
  recoveryCodeHashes: string[];
  createdAt: number;
  updatedAt: number;
}

/** Implement over the product's database. Hashes are private credential data. */
export interface PasswordStore {
  /** Atomic: false when usernameKey is already taken. */
  create(account: PasswordAccount): Promise<boolean>;
  get(id: string): Promise<PasswordAccount | null>;
  findByUsername(usernameKey: string): Promise<PasswordAccount | null>;
  /** Atomic compare-and-set: apply only if passwordHash still equals expectedPasswordHash. True if applied. */
  update(id: string, expectedPasswordHash: string, patch: { passwordHash?: string; recoveryCodeHashes?: string[]; updatedAt: number }): Promise<boolean>;
  /** Atomic: if codeHash is present, replace the password and full code set in the same write. True for exactly one caller. */
  redeemRecoveryCode(id: string, codeHash: string, patch: { passwordHash: string; recoveryCodeHashes: string[]; updatedAt: number }): Promise<boolean>;
}

export interface AttemptLimiter {
  /** Count this attempt; returns attempts in the current window. */
  hit(key: string, windowMs: number): Promise<number>;
  reset(key: string): Promise<void>;
}

export interface PasswordAccountOptions extends PasswordHashOptions {
  store: PasswordStore;
  limiter?: AttemptLimiter;
  maxAttempts?: number;
  windowSeconds?: number;
  minLength?: number;
  maxLength?: number;
  now?: () => number;
  counters?: AuthCounters;
}

interface Credentials { username: string; password: string }
interface Attempt { username: string; clientKey?: string }

function usernameFor(username: string) {
  const display = username.trim().normalize('NFKC');
  return { username: display, usernameKey: display.toLowerCase() };
}

function recoveryHash(code: string): string {
  return sha256(code.toUpperCase().replace(/[\s-]/g, ''));
}

/** Password identities use randomToken(16) account ids (128 bits), never usernames. */
export function passwordAccounts(options: PasswordAccountOptions) {
  const { store, limiter } = options;
  const ln = options.ln ?? 17;
  const maxAttempts = options.maxAttempts ?? 10;
  const windowSeconds = options.windowSeconds ?? 900;
  const minLength = options.minLength ?? 12;
  const maxLength = options.maxLength ?? 256;
  if (!Number.isInteger(ln) || ln < 10 || ln > 20) throw new TypeError('scrypt ln must be 10..20');
  if (![maxAttempts, windowSeconds, minLength, maxLength].every(n => Number.isSafeInteger(n) && n > 0) || minLength > maxLength) throw new TypeError('invalid password account limits');
  const now = options.now ?? (() => Date.now());
  // Fixed salt and key: an unknown account still pays the configured scrypt cost.
  const dummyHash = `$scrypt$ln=${ln},r=8,p=1$${Buffer.alloc(16).toString('base64url')}$${Buffer.alloc(32).toString('base64url')}`;

  function identity(account: PasswordAccount): Identity {
    return { issuer: PASSWORD_ISSUER, subject: account.id, username: account.username };
  }

  function passwordFor(password: string): string {
    const normal = password.normalize('NFKC');
    const length = [...normal].length;
    ensure(length >= minLength, 400, 'password_too_short');
    ensure(length <= maxLength, 400, 'password_too_long');
    return normal;
  }

  function newRecoveryKey() {
    const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    // Each masked byte selects uniformly from 32 characters: 20 × 5 = 100 bits.
    const raw = Array.from(randomBytes(20), byte => alphabet[byte & 31]).join('');
    const recoveryKey = `${raw.slice(0, 5)}-${raw.slice(5, 10)}-${raw.slice(10, 15)}-${raw.slice(15)}`;
    return { recoveryKey, recoveryCodeHashes: [recoveryHash(recoveryKey)] };
  }

  async function attempt(input: Attempt): Promise<string> {
    const { usernameKey } = usernameFor(input.username);
    if (limiter) {
      const user = await limiter.hit(`password:user:${usernameKey}`, windowSeconds * 1000);
      const client = input.clientKey === undefined ? 0 : await limiter.hit(`password:client:${input.clientKey}`, windowSeconds * 1000);
      ensure(user <= maxAttempts && client <= maxAttempts, 429, 'too_many_attempts');
    }
    return usernameKey;
  }

  async function reset(usernameKey: string): Promise<void> {
    await limiter?.reset(`password:user:${usernameKey}`);
  }

  async function get(accountId: string): Promise<PasswordAccount> {
    const account = await store.get(accountId);
    ensure(account, 401, 'invalid_credentials');
    return account;
  }

  async function signUp(input: Credentials) {
    const username = usernameFor(input.username);
    ensure(/^[a-z0-9][a-z0-9._-]{2,31}$/.test(username.usernameKey), 400, 'username_invalid');
    const password = passwordFor(input.password);
    const { recoveryKey, recoveryCodeHashes } = newRecoveryKey();
    const at = now();
    const account: PasswordAccount = { ...username, id: randomToken(16), passwordHash: await hashPassword(password, { ln }), recoveryCodeHashes, createdAt: at, updatedAt: at };
    ensure(await store.create(account), 409, 'username_taken');
    return { account, identity: identity(account), recoveryKey };
  }

  async function signIn(input: Credentials & { clientKey?: string }) {
    const usernameKey = await attempt(input);
    const password = input.password.normalize('NFKC');
    let length = 0;
    for (const _ of password) {
      if (++length > maxLength) {
        await verifyPassword(dummyHash, '');
        ensure(false, 401, 'invalid_credentials');
      }
    }
    const account = await store.findByUsername(usernameKey);
    const valid = await verifyPassword(account?.passwordHash ?? dummyHash, password);
    ensure(account && valid, 401, 'invalid_credentials');
    let rehashed = false;
    if (needsRehash(account.passwordHash, { ln })) {
      const patch = { passwordHash: await hashPassword(password, { ln }), updatedAt: now() };
      rehashed = await store.update(account.id, account.passwordHash, patch);
      if (rehashed) Object.assign(account, patch);
    }
    await reset(usernameKey);
    return { account, identity: identity(account), rehashed };
  }

  /** The product must revoke the account's other sessions after recovery. */
  async function recover(input: Attempt & { key: string; newPassword: string }) {
    const usernameKey = await attempt(input);
    const account = await store.findByUsername(usernameKey);
    const codeHash = recoveryHash(input.key);
    ensure(account && account.recoveryCodeHashes.includes(codeHash), 401, 'invalid_credentials');
    const passwordHash = await hashPassword(passwordFor(input.newPassword), { ln });
    const { recoveryKey, recoveryCodeHashes } = newRecoveryKey();
    const patch = { passwordHash, recoveryCodeHashes, updatedAt: now() };
    ensure(await store.redeemRecoveryCode(account.id, codeHash, patch), 401, 'invalid_credentials');
    Object.assign(account, patch);
    await reset(usernameKey);
    return { account, identity: identity(account), recoveryKey };
  }

  async function replacePassword(account: PasswordAccount, newPassword: string): Promise<void> {
    const patch = { passwordHash: await hashPassword(passwordFor(newPassword), { ln }), updatedAt: now() };
    ensure(await store.update(account.id, account.passwordHash, patch), 409, 'credentials_changed');
  }

  /** Only for an account whose owner the product has already authenticated. */
  async function setPassword(input: { accountId: string; newPassword: string }): Promise<void> {
    await replacePassword(await get(input.accountId), input.newPassword);
  }

  /** The product must revoke the account's other sessions after changing its password. */
  async function changePassword(input: { accountId: string; currentPassword: string; newPassword: string }): Promise<void> {
    const account = await get(input.accountId);
    ensure(await verifyPassword(account.passwordHash, input.currentPassword), 401, 'invalid_credentials');
    await replacePassword(account, input.newPassword);
  }

  /** Only for an authenticated account owner. Display the returned key once. */
  async function regenerateRecoveryKey(accountId: string): Promise<string> {
    const account = await get(accountId);
    const { recoveryKey, recoveryCodeHashes } = newRecoveryKey();
    ensure(await store.update(account.id, account.passwordHash, { recoveryCodeHashes, updatedAt: now() }), 409, 'credentials_changed');
    return recoveryKey;
  }

  const signup = counted(options.counters, 'password.signup.success', 'password', signUp);
  return {
    signUp: signup,
    addPasswordMethod: signup,
    signIn: counted(options.counters, 'password.signin.success', 'password', signIn),
    recover: counted(options.counters, 'password.recover.success', 'password', recover),
    changePassword: counted(options.counters, 'password.change.success', 'password', changePassword),
    setPassword: counted(options.counters, 'password.set.success', 'password', setPassword),
    regenerateRecoveryKey: counted(options.counters, 'password.recovery_key.success', 'password', regenerateRecoveryKey),
    identity,
  };
}

/** In-process store for tests and single-replica development only. */
export function memoryPasswordStore(): PasswordStore {
  const records = new Map<string, PasswordAccount>();
  const usernames = new Map<string, string>();
  const copy = (record: PasswordAccount): PasswordAccount => ({ ...record, recoveryCodeHashes: [...record.recoveryCodeHashes] });
  return {
    async create(account) {
      if (usernames.has(account.usernameKey)) return false;
      records.set(account.id, copy(account));
      usernames.set(account.usernameKey, account.id);
      return true;
    },
    async get(id) { const record = records.get(id); return record ? copy(record) : null; },
    async findByUsername(key) { const record = records.get(usernames.get(key) ?? ''); return record ? copy(record) : null; },
    async update(id, expectedPasswordHash, patch) {
      const record = records.get(id);
      if (!record || record.passwordHash !== expectedPasswordHash) return false;
      records.set(id, copy({ ...record, ...patch }));
      return true;
    },
    async redeemRecoveryCode(id, hash, patch) {
      const record = records.get(id);
      if (!record || !record.recoveryCodeHashes.includes(hash)) return false;
      records.set(id, copy({ ...record, ...patch }));
      return true;
    },
  };
}

/** In-process fixed windows for tests and single-replica development only. */
export function memoryAttemptLimiter(now: () => number = () => Date.now()): AttemptLimiter {
  const windows = new Map<string, { count: number; expires: number }>();
  return {
    async hit(key, windowMs) {
      const at = now();
      for (const [key, window] of windows) if (window.expires <= at) windows.delete(key);
      let window = windows.get(key);
      if (!window) windows.set(key, (window = { count: 0, expires: at + windowMs }));
      return ++window.count;
    },
    async reset(key) { windows.delete(key); },
  };
}
