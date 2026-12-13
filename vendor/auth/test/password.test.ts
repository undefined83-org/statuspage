import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuthError, PASSWORD_ISSUER, hashPassword, memoryAttemptLimiter, memoryPasswordStore, needsRehash, passwordAccounts, pendingIdentity, sealedSession, sha256, verifyPassword, type PasswordStore } from '../src/index.ts';
import { pair, req } from './helpers.ts';

const password = 'a long password';
const newPassword = 'a replacement password';
const secret = 'k'.repeat(40);
const invalid = (status: number, code: string) => (error: unknown) => error instanceof AuthError && error.status === status && error.code === code;
const credentials = invalid(401, 'invalid_credentials');
const changed = invalid(409, 'credentials_changed');
const limited = invalid(429, 'too_many_attempts');
const make = () => passwordAccounts({ store: memoryPasswordStore(), ln: 10 });

function holdNextUpdate(store: PasswordStore) {
  let entered!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const proceed = new Promise<void>(resolve => { release = resolve; });
  const update = store.update;
  let first = true;
  store.update = async (id, expectedPasswordHash, patch) => {
    if (first) { first = false; entered(); await proceed; }
    return update(id, expectedPasswordHash, patch);
  };
  return { waiting, release: () => release() };
}

test('password hashes: default format, random salt, verify and wrong password', async () => {
  const hash = await hashPassword(password);
  assert.match(hash, /^\$scrypt\$ln=17,r=8,p=1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/);
  const fast = await hashPassword(password, { ln: 10 });
  assert.equal(await verifyPassword(fast, password), true);
  assert.equal(await verifyPassword(fast, 'wrong'), false);
  assert.notEqual(await hashPassword(password, { ln: 10 }), fast);
  assert.equal(needsRehash(hash), false);
  assert.equal(needsRehash(fast), true);
  assert.equal(needsRehash(fast, { ln: 10 }), false);
  assert.equal(needsRehash(hash, { ln: 10 }), false, 'never downgrade');
});

test('password hashes: malformed and absurd parameters are refused', async () => {
  const hash = await hashPassword(password, { ln: 10 });
  for (const bad of ['', 'x', hash + '\n', hash + '=', hash.replace('ln=10', 'ln=9'), hash.replace('ln=10', 'ln=21'), hash.replace('ln=10', 'ln=100'), hash.replace('r=8', 'r=1'), hash.replace('p=1', 'p=2'), hash.replace(/\$[^$]+$/, '$short'), hash.replace(/\$[^$]+\$/, '$short$')]) {
    assert.equal(await verifyPassword(bad, password), false, bad);
    assert.equal(needsRehash(bad), true);
  }
  // A final base64url character with nonzero unused bits is not canonical.
  const noncanonical = hash.slice(0, -1) + 'B';
  assert.equal(await verifyPassword(noncanonical, password), false);
  await assert.rejects(hashPassword(password, { ln: 9 }), TypeError);
  assert.throws(() => needsRehash(hash, { ln: 21 }), TypeError);
});

test('password accounts: stable identity, NFKC equivalence and rehash on sign-in', async () => {
  let clock = 10_000;
  const store = memoryPasswordStore();
  const accounts = passwordAccounts({ store, ln: 10, now: () => clock });
  const signed = await accounts.signUp({ username: ' Ａlice ', password: 'ａ long password' });
  assert.equal(signed.account.username, 'Alice');
  assert.equal(signed.account.usernameKey, 'alice');
  assert.match(signed.account.id, /^[A-Za-z0-9_-]{22}$/);
  assert.deepEqual(signed.identity, { issuer: PASSWORD_ISSUER, subject: signed.account.id, username: 'Alice' });
  assert.deepEqual(accounts.identity(signed.account), signed.identity);
  assert.equal(signed.account.createdAt, clock);
  assert.equal((await accounts.signIn({ username: 'ALICE', password })).rehashed, false);
  clock++;
  const upgraded = passwordAccounts({ store, ln: 11, now: () => clock });
  const result = await upgraded.signIn({ username: 'alice', password });
  assert.equal(result.rehashed, true);
  assert.match(result.account.passwordHash, /^\$scrypt\$ln=11,/);
  assert.equal(result.account.updatedAt, clock);
  assert.equal((await store.get(signed.account.id))?.passwordHash, result.account.passwordHash);
  assert.equal((await upgraded.signIn({ username: 'alice', password })).rehashed, false);
});

test('password accounts: username rules and atomic case-insensitive uniqueness', async () => {
  const accounts = make();
  for (const username of ['ab', 'a'.repeat(33), '_abc', '-abc', '.abc', 'abc def', 'ábc', 'a/b']) {
    await assert.rejects(accounts.signUp({ username, password }), invalid(400, 'username_invalid'));
  }
  await accounts.signUp({ username: 'A.b_c-9', password });
  await assert.rejects(accounts.signUp({ username: ' a.B_C-9 ', password }), invalid(409, 'username_taken'));
  const race = await Promise.allSettled(['Race', 'ＲＡＣＥ'].map(username => accounts.signUp({ username, password })));
  assert.equal(race.filter(result => result.status === 'fulfilled').length, 1);
  const rejected = race.find(result => result.status === 'rejected');
  assert.ok(rejected?.status === 'rejected' && invalid(409, 'username_taken')(rejected.reason));
});

test('password accounts: rehash is skipped when a concurrent reset changed the hash', async () => {
  const store = memoryPasswordStore();
  const accounts = passwordAccounts({ store, ln: 10 });
  const { account } = await accounts.signUp({ username: 'alice', password });
  const upgraded = passwordAccounts({ store, ln: 11 });
  const gate = holdNextUpdate(store);
  const signIn = upgraded.signIn({ username: 'alice', password });
  await gate.waiting;
  await accounts.setPassword({ accountId: account.id, newPassword });
  gate.release();
  const signed = await signIn;
  assert.equal(signed.rehashed, false);
  assert.deepEqual(signed.identity, accounts.identity(account));
  assert.equal(signed.account.passwordHash, account.passwordHash, 'unapplied rehash is not reported in the returned snapshot');
  await assert.rejects(accounts.signIn({ username: 'alice', password }), credentials);
  await accounts.signIn({ username: 'alice', password: newPassword });
});

test('password accounts: length uses code points after NFKC on every new password', async () => {
  const accounts = make();
  await assert.rejects(accounts.signUp({ username: 'alice', password: '😀'.repeat(11) }), invalid(400, 'password_too_short'));
  await assert.rejects(accounts.signUp({ username: 'alice', password: 'a'.repeat(257) }), invalid(400, 'password_too_long'));
  const { account, recoveryKey } = await accounts.signUp({ username: 'alice', password: '😀'.repeat(12) });
  await accounts.signIn({ username: 'alice', password: '😀'.repeat(12) });
  await assert.rejects(accounts.setPassword({ accountId: account.id, newPassword: 'short' }), invalid(400, 'password_too_short'));
  await assert.rejects(accounts.changePassword({ accountId: account.id, currentPassword: '😀'.repeat(12), newPassword: 'x'.repeat(257) }), invalid(400, 'password_too_long'));
  await assert.rejects(accounts.recover({ username: 'alice', key: recoveryKey, newPassword: 'short' }), invalid(400, 'password_too_short'));
  // A rejected password did not consume the key.
  await accounts.recover({ username: 'alice', key: recoveryKey, newPassword });
  await accounts.signUp({ username: 'bob', password: 'ﬃ'.repeat(4) });
  await accounts.signIn({ username: 'bob', password: 'ffi'.repeat(4) });
  await accounts.signUp({ username: 'max', password: '😀'.repeat(256) });
  await accounts.signIn({ username: 'max', password: '😀'.repeat(256) });
});

test('password accounts: oversized sign-in passwords never read the real account hash', async () => {
  const store = memoryPasswordStore();
  const accounts = passwordAccounts({ store, ln: 10 });
  await accounts.signUp({ username: 'alice', password });
  const find = store.findByUsername;
  let hashReads = 0;
  store.findByUsername = async key => {
    const account = await find(key);
    if (!account) return null;
    const hash = account.passwordHash;
    return { ...account, get passwordHash() { hashReads++; return hash; } };
  };
  for (const oversized of ['x'.repeat(100_000), '😀'.repeat(257), 'ﬃ'.repeat(86)]) {
    await assert.rejects(accounts.signIn({ username: 'alice', password: oversized }), credentials);
    await assert.rejects(accounts.signIn({ username: 'unknown', password: oversized }), credentials);
  }
  assert.equal(hashReads, 0, 'oversized input only takes the dummy verification path');
  await accounts.signIn({ username: 'alice', password });
  assert.ok(hashReads > 0, 'normal verification reads the real hash');
});

test('password accounts: unknown user and wrong password have identical AuthErrors', async () => {
  const accounts = make();
  await accounts.signUp({ username: 'alice', password });
  await assert.rejects(accounts.signIn({ username: 'alice', password: 'wrong' }), credentials);
  await assert.rejects(accounts.signIn({ username: 'unknown', password: 'wrong' }), credentials);
  await assert.rejects(accounts.recover({ username: 'alice', key: 'wrong', newPassword }), credentials);
  await assert.rejects(accounts.recover({ username: 'unknown', key: 'wrong', newPassword }), credentials);
});

test('password accounts: limit before lookup or verification; success resets the user key', async () => {
  const store = memoryPasswordStore();
  const limiter = memoryAttemptLimiter();
  const accounts = passwordAccounts({ store, limiter, ln: 10, maxAttempts: 2 });
  await accounts.signUp({ username: 'alice', password });
  let lookups = 0;
  const find = store.findByUsername;
  store.findByUsername = async key => { lookups++; return find(key); };
  await assert.rejects(accounts.signIn({ username: 'alice', password: 'wrong' }), credentials);
  await accounts.signIn({ username: 'ALICE', password });
  await assert.rejects(accounts.signIn({ username: 'alice', password: 'wrong' }), credentials);
  await assert.rejects(accounts.signIn({ username: 'alice', password: 'wrong' }), credentials);
  const before = lookups;
  await assert.rejects(accounts.signIn({ username: 'alice', password }), limited);
  await assert.rejects(accounts.recover({ username: 'alice', key: 'wrong', newPassword }), limited);
  assert.equal(lookups, before, 'over-limit attempts stop before reading credentials');
});

test('password accounts: per-client key spans usernames and is not reset on success', async () => {
  const accounts = passwordAccounts({ store: memoryPasswordStore(), limiter: memoryAttemptLimiter(), ln: 10, maxAttempts: 2 });
  await accounts.signUp({ username: 'alice', password });
  await accounts.signUp({ username: 'bob', password });
  await accounts.signIn({ username: 'alice', password, clientKey: 'ip' });
  await assert.rejects(accounts.signIn({ username: 'nobody', password, clientKey: 'ip' }), credentials);
  await assert.rejects(accounts.signIn({ username: 'bob', password, clientKey: 'ip' }), limited);
  await accounts.signIn({ username: 'bob', password, clientKey: 'another-ip' });
});

test('memory attempt limiter: fixed window, expiry and reset', async () => {
  let clock = 1_000;
  const limiter = memoryAttemptLimiter(() => clock);
  assert.equal(await limiter.hit('a', 100), 1);
  clock += 99;
  assert.equal(await limiter.hit('a', 100), 2);
  assert.equal(await limiter.hit('b', 100), 1);
  clock++;
  assert.equal(await limiter.hit('a', 100), 1);
  await limiter.reset('a');
  assert.equal(await limiter.hit('a', 100), 1);
});

const recoveryKeyFormat = /^[0-9A-HJKMNP-TV-Z]{5}(?:-[0-9A-HJKMNP-TV-Z]{5}){3}$/;
const legacyCodes = Array.from({ length: 10 }, (_, i) => `00000-0000${i}`);
const keyHash = (key: string) => sha256(key.toUpperCase().replace(/[\s-]/g, ''));

test('password recovery: one key is hashed, normalised, single-use under a race, and rotated', async () => {
  const store = memoryPasswordStore();
  const accounts = passwordAccounts({ store, ln: 10 });
  const signed = await accounts.signUp({ username: 'alice', password });
  assert.match(signed.recoveryKey, recoveryKeyFormat);
  const stored = (await store.get(signed.account.id))!;
  assert.deepEqual(stored.recoveryCodeHashes, [keyHash(signed.recoveryKey)]);
  assert.match(stored.recoveryCodeHashes[0]!, /^[A-Za-z0-9_-]{43}$/);
  const key = ` \t${signed.recoveryKey.toLowerCase().replaceAll('-', ' - ')}\n`;
  const results = await Promise.allSettled([1, 2].map(() => accounts.recover({ username: 'ALICE', key, newPassword })));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const failed = results.find(result => result.status === 'rejected');
  assert.ok(failed?.status === 'rejected' && credentials(failed.reason));
  const success = results.find(result => result.status === 'fulfilled');
  assert.ok(success?.status === 'fulfilled');
  assert.deepEqual(success.value.identity, signed.identity);
  assert.match(success.value.recoveryKey, recoveryKeyFormat);
  assert.notEqual(success.value.recoveryKey, signed.recoveryKey);
  assert.deepEqual((await store.get(signed.account.id))?.recoveryCodeHashes, [keyHash(success.value.recoveryKey)]);
  await assert.rejects(accounts.signIn({ username: 'alice', password }), credentials);
  await accounts.signIn({ username: 'alice', password: newPassword });
  await assert.rejects(accounts.recover({ username: 'alice', key: signed.recoveryKey, newPassword }), credentials);
  await accounts.recover({ username: 'alice', key: success.value.recoveryKey.replaceAll('-', ''), newPassword: password });
});

test('password recovery: regeneration replaces the key; recovery resets attempts', async () => {
  const store = memoryPasswordStore();
  const accounts = passwordAccounts({ store, limiter: memoryAttemptLimiter(), ln: 10, maxAttempts: 3 });
  const signed = await accounts.signUp({ username: 'alice', password });
  const fresh = await accounts.regenerateRecoveryKey(signed.account.id);
  assert.match(fresh, recoveryKeyFormat);
  assert.notEqual(fresh, signed.recoveryKey);
  assert.deepEqual((await store.get(signed.account.id))?.recoveryCodeHashes, [keyHash(fresh)]);
  await assert.rejects(accounts.recover({ username: 'alice', key: signed.recoveryKey, newPassword }), credentials);
  await assert.rejects(accounts.recover({ username: 'alice', key: 'wrong', newPassword }), credentials);
  await accounts.recover({ username: 'alice', key: fresh, newPassword });
  await accounts.signIn({ username: 'alice', password: newPassword });
  await assert.rejects(accounts.regenerateRecoveryKey('missing'), credentials);
});

test('password recovery: each of ten legacy codes can recover and replace the entire set with one key', async () => {
  for (const code of legacyCodes) {
    const store = memoryPasswordStore();
    const accounts = passwordAccounts({ store, ln: 10 });
    const { account } = await accounts.signUp({ username: 'alice', password });
    await store.update(account.id, account.passwordHash, { recoveryCodeHashes: legacyCodes.map(keyHash), updatedAt: account.updatedAt });
    const recovered = await accounts.recover({ username: 'alice', key: code, newPassword });
    assert.deepEqual(recovered.identity, accounts.identity(account));
    assert.match(recovered.recoveryKey, recoveryKeyFormat);
    assert.deepEqual((await store.get(account.id))?.recoveryCodeHashes, [keyHash(recovered.recoveryKey)]);
    for (const old of legacyCodes) await assert.rejects(accounts.recover({ username: 'alice', key: old, newPassword }), credentials);
    await accounts.signIn({ username: 'alice', password: newPassword });
    await accounts.recover({ username: 'alice', key: recovered.recoveryKey, newPassword: password });
  }
});

test('password recovery: regeneration also invalidates all ten legacy codes', async () => {
  const store = memoryPasswordStore();
  const accounts = passwordAccounts({ store, ln: 10 });
  const { account } = await accounts.signUp({ username: 'alice', password });
  await store.update(account.id, account.passwordHash, { recoveryCodeHashes: legacyCodes.map(keyHash), updatedAt: account.updatedAt });
  const fresh = await accounts.regenerateRecoveryKey(account.id);
  assert.match(fresh, recoveryKeyFormat);
  assert.deepEqual((await store.get(account.id))?.recoveryCodeHashes, [keyHash(fresh)]);
  for (const code of legacyCodes) await assert.rejects(accounts.recover({ username: 'alice', key: code, newPassword }), credentials);
  await accounts.recover({ username: 'alice', key: fresh, newPassword });
});

test('password recovery: concurrent recoveries with different legacy codes cannot both succeed', async () => {
  const store = memoryPasswordStore();
  const accounts = passwordAccounts({ store, ln: 10 });
  const { account } = await accounts.signUp({ username: 'alice', password });
  await store.update(account.id, account.passwordHash, { recoveryCodeHashes: legacyCodes.map(keyHash), updatedAt: account.updatedAt });
  const attempts = legacyCodes.slice(0, 2).map((key, i) => ({ username: 'alice', key, newPassword: i === 0 ? newPassword : password }));
  store.update = async () => { throw new Error('recovery must use a single redeem write'); };
  const results = await Promise.allSettled(attempts.map(input => accounts.recover(input)));
  const winnerIndex = results.findIndex(result => result.status === 'fulfilled');
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const winner = results[winnerIndex]!;
  const loser = results.find(result => result.status === 'rejected');
  assert.ok(winner.status === 'fulfilled');
  assert.ok(loser?.status === 'rejected' && credentials(loser.reason));
  assert.deepEqual((await store.get(account.id))?.recoveryCodeHashes, [keyHash(winner.value.recoveryKey)]);
  await accounts.signIn({ username: 'alice', password: attempts[winnerIndex]!.newPassword });
});

test('password accounts: password change after a concurrent recovery returns credentials_changed', async () => {
  const store = memoryPasswordStore();
  const accounts = passwordAccounts({ store, ln: 10 });
  const { account, recoveryKey } = await accounts.signUp({ username: 'alice', password });
  const gate = holdNextUpdate(store);
  const change = assert.rejects(accounts.changePassword({ accountId: account.id, currentPassword: password, newPassword: 'a conflicting password' }), changed);
  await gate.waiting;
  await accounts.recover({ username: 'alice', key: recoveryKey, newPassword });
  gate.release();
  await change;
  await accounts.signIn({ username: 'alice', password: newPassword });
});

test('password accounts: reset and regeneration refuse concurrent credential changes', async () => {
  for (const operation of ['reset', 'regenerate'] as const) {
    const store = memoryPasswordStore();
    const accounts = passwordAccounts({ store, ln: 10 });
    const { account, recoveryKey } = await accounts.signUp({ username: 'alice', password });
    const gate = holdNextUpdate(store);
    const pending = assert.rejects(operation === 'reset'
      ? accounts.setPassword({ accountId: account.id, newPassword: 'a conflicting password' })
      : accounts.regenerateRecoveryKey(account.id), changed);
    await gate.waiting;
    const recovered = await accounts.recover({ username: 'alice', key: recoveryKey, newPassword });
    gate.release();
    await pending;
    assert.deepEqual(await store.get(account.id), recovered.account);
  }
});

test('password accounts: current password required for change; connected owners can set or add a method', async () => {
  const accounts = make();
  assert.equal(accounts.addPasswordMethod, accounts.signUp);
  const signed = await accounts.addPasswordMethod({ username: 'alice', password });
  await assert.rejects(accounts.changePassword({ accountId: signed.account.id, currentPassword: 'wrong', newPassword }), credentials);
  await accounts.signIn({ username: 'alice', password });
  await accounts.changePassword({ accountId: signed.account.id, currentPassword: password, newPassword });
  await assert.rejects(accounts.signIn({ username: 'alice', password }), credentials);
  await accounts.signIn({ username: 'alice', password: newPassword });
  await accounts.setPassword({ accountId: signed.account.id, newPassword: password });
  await accounts.signIn({ username: 'alice', password });
  await assert.rejects(accounts.setPassword({ accountId: 'missing', newPassword }), credentials);
  await assert.rejects(accounts.changePassword({ accountId: 'missing', currentPassword: password, newPassword }), credentials);
});

test('memory password store: returned accounts and arrays do not alias stored credentials', async () => {
  const store = memoryPasswordStore();
  const accounts = passwordAccounts({ store, ln: 10 });
  const { account } = await accounts.signUp({ username: 'alice', password });
  const original = [...account.recoveryCodeHashes];
  account.recoveryCodeHashes.length = 0;
  const read = (await store.get(account.id))!;
  assert.deepEqual(read.recoveryCodeHashes, original);
  read.recoveryCodeHashes.length = 0;
  assert.deepEqual((await store.findByUsername('alice'))?.recoveryCodeHashes, original);
});

test('pending identity: cookie round trip, clear, tamper, purpose isolation and expiry', t => {
  let clock = 1_000;
  t.mock.method(Date, 'now', () => clock);
  const pending = pendingIdentity({ cookieName: '__Host-app-pending', secret });
  const identity = { issuer: 'https://github.com', subject: '34', username: 'alice' };
  const cookie = pair(pending.issue(identity));
  assert.deepEqual(pending.read(req({ cookie })), identity);
  assert.match(pending.issue(identity), /; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=600$/);
  assert.equal(pending.clearCookie, '__Host-app-pending=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0');
  assert.equal(pending.read(req()), null);
  assert.equal(pending.read(req({ cookie: cookie + 'x' })), null);
  const other = sealedSession<{ identity: typeof identity; expires: number }>({ cookieName: '__Host-app-pending', secret, label: 'flow' });
  assert.equal(pending.read(req({ cookie: pair(other.issue({ identity, expires: 900_000 }, 600)) })), null);
  const short = pendingIdentity({ cookieName: 'short', secret, ttlSeconds: 1 });
  const shortCookie = pair(short.issue(identity));
  clock += 1_000;
  assert.equal(short.read(req({ cookie: shortCookie })), null);
  clock = 601_000;
  assert.equal(pending.read(req({ cookie })), null);
  assert.throws(() => pendingIdentity({ cookieName: 's', secret, ttlSeconds: 0 }), TypeError);
});
