import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memorySessionStore, sealedSession, sealer, serverSessions } from '../src/index.ts';
import { pair, req } from './helpers.ts';

const secret = 'k'.repeat(40);

test('server sessions: create, read, touch, idle and absolute expiry', async () => {
  let clock = 1_000_000;
  const store = memorySessionStore<{ user: string }>();
  const sessions = serverSessions({ cookieName: '__Host-app_session', secret, store, idleSeconds: 1800, absoluteSeconds: 8 * 3600, now: () => clock });
  const { session, setCookie } = await sessions.create({ user: '34' });
  assert.match(setCookie, /^__Host-app_session=[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=28800$/);
  const cookie = pair(setCookie);
  assert.deepEqual((await sessions.read(req({ cookie })))?.data, { user: '34' });

  clock += 1799_000;
  assert.ok(await sessions.read(req({ cookie })), 'still inside idle window');
  clock += 1799_000;
  assert.ok(await sessions.read(req({ cookie })), 'reading slid the idle window');
  clock += 1800_000;
  assert.equal(await sessions.read(req({ cookie })), null, 'idle timeout');

  const fresh = await sessions.create({ user: '34' });
  const freshCookie = pair(fresh.setCookie);
  for (let i = 0; i < 16; i++) {
    clock += 1700_000;
    await sessions.read(req({ cookie: freshCookie }));
  }
  clock += 1700_000;
  assert.equal(await sessions.read(req({ cookie: freshCookie })), null, 'absolute timeout despite activity');
  assert.ok(session.id !== fresh.session.id);
});

test('server sessions: revoke, rotate, and forged or foreign cookies', async () => {
  const store = memorySessionStore<string>();
  const sessions = serverSessions({ cookieName: 's', secret, store, idleSeconds: 60, absoluteSeconds: 600 });
  const a = await sessions.create('a');
  const cookieA = pair(a.setCookie);

  const rotated = await sessions.rotate(req({ cookie: cookieA }), 'a2');
  assert.equal(await sessions.read(req({ cookie: cookieA })), null, 'old id revoked on rotation');
  assert.equal((await sessions.read(req({ cookie: pair(rotated.setCookie) })))?.data, 'a2');

  await sessions.revoke(req({ cookie: pair(rotated.setCookie) }));
  assert.equal(await sessions.read(req({ cookie: pair(rotated.setCookie) })), null, 'revoked');

  const b = await sessions.create('b');
  const [id] = pair(b.setCookie).slice(2).split('.');
  assert.equal(await sessions.read(req({ cookie: `s=${id}` })), null, 'unsigned id');
  assert.equal(await sessions.read(req({ cookie: `s=${id}.${'A'.repeat(43)}` })), null, 'wrong signature');
  const other = serverSessions({ cookieName: 's', secret: 'o'.repeat(40), store, idleSeconds: 60, absoluteSeconds: 600 });
  assert.equal(await other.read(req({ cookie: pair(b.setCookie) })), null, 'signed with another key');
  assert.equal(sessions.clearCookie, 's=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0');
});

test('server sessions: invalid lifetimes fail at startup', () => {
  const store = memorySessionStore();
  assert.throws(() => serverSessions({ cookieName: 's', secret, store, idleSeconds: 600, absoluteSeconds: 60 }));
  assert.throws(() => serverSessions({ cookieName: 's', secret: 'short', store, idleSeconds: 60, absoluteSeconds: 600 }));
});

test('sealed sessions: round trip, expiry, tampering, size limit', () => {
  let clock = 5_000;
  const sealed = sealedSession<{ token: string; expires: number }>({ cookieName: '__Host-nextao-session', secret, now: () => clock });
  const setCookie = sealed.issue({ token: 't', expires: 10_000 }, 2592000);
  assert.match(setCookie, /; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000$/);
  const cookie = pair(setCookie);
  assert.deepEqual(sealed.read(req({ cookie })), { token: 't', expires: 10_000 });
  clock = 10_000;
  assert.equal(sealed.read(req({ cookie })), null, 'expired');
  clock = 5_000;
  assert.equal(sealed.read(req({ cookie: cookie.slice(0, -2) + (cookie.endsWith('AA') ? 'BB' : 'AA') })), null, 'tampered');
  assert.equal(sealed.open('A'.repeat(13000)), null, 'too long');
  assert.equal(sealed.open(sealed.seal({ token: 'x' } as never)), null, 'no expires field');
});

test('server sessions: uuid ids read cookies signed as `<uuid>.<base64url HMAC-SHA256>`', async () => {
  const { createHmac, randomUUID } = await import('node:crypto');
  const store = memorySessionStore<string>();
  const sessions = serverSessions({ cookieName: 'od_tenancy_session', secret, store, idleSeconds: 43200, absoluteSeconds: 43200, idFormat: 'uuid' });
  const created = await sessions.create('new');
  assert.match(created.session.id, /^[0-9a-f-]{36}$/);
  // A cookie minted by existing product code (OpenDesign's signSessionId) before the SDK.
  const id = randomUUID();
  const now = Date.now();
  await store.create({ id, data: 'existing', createdAt: now, lastSeenAt: now });
  const legacy = `od_tenancy_session=${id}.${createHmac('sha256', secret).update(id).digest('base64url')}`;
  assert.equal((await sessions.read(req({ cookie: legacy })))?.data, 'existing');
  const tokenStyle = serverSessions({ cookieName: 'od_tenancy_session', secret, store, idleSeconds: 60, absoluteSeconds: 600 });
  assert.equal(await tokenStyle.read(req({ cookie: legacy })), null, 'default format refuses uuid ids');
});

test('sealed sessions: labels separate purposes; legacy reads require explicit migration', () => {
  const options = { cookieName: 's', secret, now: () => 5_000 };
  const a = sealedSession({ ...options, label: 'a' });
  const b = sealedSession({ ...options, label: 'b', acceptUnlabeled: true });
  const legacy = sealedSession(options);
  const value = { expires: 10_000 };
  assert.deepEqual(a.open(a.seal(value)), value);
  assert.equal(b.open(a.seal(value)), null, 'another label is refused even during migration');
  assert.equal(a.open(legacy.seal(value)), null, 'legacy fallback is off by default');
  assert.equal(sealedSession({ ...options, label: 'a', acceptUnlabeled: false }).open(legacy.seal(value)), null);
  assert.deepEqual(b.open(legacy.seal(value)), value);
  const reissued = pair(b.issue(b.open(legacy.seal(value))!, 60)).slice(2);
  assert.deepEqual(sealedSession({ ...options, label: 'b' }).open(reissued), value);
  assert.equal(legacy.open(reissued), null, 'reissued cookies use the label');
  assert.equal(b.open(legacy.seal({ expires: 5_000 })), null, 'legacy expiry still enforced');
  assert.equal(b.open(sealer(secret, 'flow').seal({ s: 'state', v: 'verifier', e: 10_000, ...value })), null, 'overlapping shape cannot bypass purpose binding');
  assert.throws(() => sealedSession({ ...options, label: 'Bad Label' }), TypeError);
});
