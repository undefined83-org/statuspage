import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { isSameOrigin, readCookie, safeReturnTo, serializeCookie } from '../src/index.ts';
import { pair, req } from './helpers.ts';

const load = (name: string) => JSON.parse(readFileSync(new URL(`../spec/cases/${name}`, import.meta.url), 'utf8'));

test('returnTo shared cases', () => {
  const spec = load('return-to.json');
  for (const c of spec.cases) {
    assert.equal(safeReturnTo(c.input, { publicUrl: spec.publicUrl, exclude: spec.exclude }), c.expected, JSON.stringify(c.input));
  }
});

test('csrf shared cases', () => {
  const spec = load('csrf.json');
  for (const c of spec.cases) {
    assert.equal(isSameOrigin(req(c.headers, c.method), spec.publicUrl), c.expected, JSON.stringify(c));
  }
});

test('cookie shared cases', () => {
  const spec = load('cookies.json');
  for (const c of spec.serialize) assert.equal(serializeCookie(c.name, c.value, c.maxAge), c.expected);
  for (const c of spec.read) assert.equal(readCookie(req({ cookie: c.cookie }), c.name), c.expected, c.cookie);
});

test('cookie serialization refuses unsafe names and values', () => {
  assert.throws(() => serializeCookie('a;b', 'x', 1));
  assert.throws(() => serializeCookie('a', 'x; Domain=evil', 1));
  assert.throws(() => serializeCookie('a', 'x', -1));
});

test('__Host- cookies serialize with the required attributes and read back', () => {
  const cookie = serializeCookie('__Host-app-session', 'sealed', 600);
  assert.equal(cookie, '__Host-app-session=sealed; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600');
  assert.equal(readCookie(req({ cookie: pair(cookie) }), '__Host-app-session'), 'sealed');
});

test('an oversized Cookie header is ignored', () => {
  assert.equal(readCookie(req({ cookie: 'a=1; pad=' + 'x'.repeat(20000) }), 'a'), null);
});

test('readCookie works with WHATWG Headers', () => {
  assert.equal(readCookie({ headers: new Headers({ cookie: 'a=1; b=2' }) }, 'b'), '2');
});

test('requireFetchMetadata demands Sec-Fetch-Site: same-origin on every write', () => {
  const url = 'https://app.undefined83.org';
  const strict = { requireFetchMetadata: true };
  assert.equal(isSameOrigin(req({ origin: url }, 'POST'), url, strict), false, 'Origin alone is not enough');
  assert.equal(isSameOrigin(req({ origin: url, 'sec-fetch-site': 'same-origin' }, 'POST'), url, strict), true);
  assert.equal(isSameOrigin(req({ 'sec-fetch-site': 'same-origin' }, 'POST'), url, strict), true);
  assert.equal(isSameOrigin(req({ origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' }, 'POST'), url, strict), false);
  assert.equal(isSameOrigin(req({ 'sec-fetch-site': 'cross-site' }, 'POST'), url, strict), false);
  assert.equal(isSameOrigin(req({}, 'GET'), url, strict), true);
});

test('returnTo options: rejectEncodedSeparators and allowFragment', () => {
  const publicUrl = 'https://app.undefined83.org';
  assert.equal(safeReturnTo('/%2f%2fevil', { publicUrl, rejectEncodedSeparators: true }), null);
  assert.equal(safeReturnTo('/%5cevil', { publicUrl, rejectEncodedSeparators: true }), null);
  assert.equal(safeReturnTo('/runs/a%2Db', { publicUrl, rejectEncodedSeparators: true }), '/runs/a%2Db');
  assert.equal(safeReturnTo('/runs/1#executions', { publicUrl }), null);
  assert.equal(safeReturnTo('/runs/1#executions', { publicUrl, allowFragment: true }), '/runs/1#executions');
  assert.equal(safeReturnTo('//evil#x', { publicUrl, allowFragment: true }), null);
});
