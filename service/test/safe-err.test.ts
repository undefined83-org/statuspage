// safe-err.test.ts: copy next to safe-err.ts. Synthetic values only.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import pino from 'pino';
import { safeErr, TrustedError } from '../src/safe-err.ts';

const S = 'SECRET123', E = 'a@example.invalid';
function capture() {
  const lines: string[] = [];
  const stream = new Writable({ write(chunk, _enc, done) { lines.push(chunk.toString()); done(); } });
  const log = pino({ formatters: { level: (l) => ({ level: l }) }, serializers: { err: safeErr } }, stream);
  return { lines, log };
}
class UserEmailTaken extends TrustedError {}

test('keeps what names the failure', () => {
  const { lines, log } = capture();
  const pg = Object.assign(new Error(`duplicate ${E}`), { code: '23505', detail: `Key (email)=(${E})`, constraint: 'users_email_key' });
  const sys = Object.assign(new Error(`connect ${S}`), { code: 'ECONNREFUSED', errno: -61, syscall: 'connect' });
  log.error({ err: new UserEmailTaken('user_email_taken', { cause: pg }) }, 'signup_failed');
  log.error({ err: new TypeError('fetch failed', { cause: sys }) }, 'fetch_failed');
  log.error({ err: Object.assign(new Error(S), { status: 503 }) }, 'upstream_failed');
  const [a, b, c] = lines.map((l) => JSON.parse(l));
  assert.equal(a.level, 'error');
  assert.deepEqual([a.err.category, a.err.type, a.err.message, a.err.cause.category, a.err.cause.code], ['trusted', 'UserEmailTaken', 'user_email_taken', 'database', '23505']);
  assert.match(a.err.stack, /^ {4}at /);
  assert.equal(a.err.cause.stack, undefined);
  assert.deepEqual([b.err.type, b.err.cause.category, b.err.cause.code, b.err.cause.errno, b.err.cause.syscall], ['TypeError', 'system', 'ECONNREFUSED', -61, 'connect']);
  assert.deepEqual([c.err.category, c.err.status], ['http', 503]);
});

test('no synthetic secret or email reaches the line, from any field of any error', () => {
  const { lines, log } = capture();
  const trusted = new TrustedError('job_failed');
  Object.assign(trusted, { message: S, stack: `Error: ${S}\n    at ${S} (${E}:1:1)`, name: S });   // rewritten after construction
  const reproto = Object.assign(new Error('x'), { stack: `x\n    at ${S}` });
  Object.setPrototypeOf(reproto, Object.assign(Object.create(Error.prototype), { constructor: { name: S }, name: E }));
  const errors: unknown[] = [
    Object.assign(new Error(`connect ${S}`), { detail: E, hint: S, where: E }),                                     // message and text fields
    Object.assign(new Error('x'), { name: S, constructor: { name: S } }),                                          // type
    Object.assign(new Error('x'), { code: E, errno: S, syscall: E, status: S, statusCode: E }),                   // code, errno, syscall, status
    Object.assign(new Error('x'), { code: 'E' + S, errno: 5551234 }),                                              // shape-valid but unknown code; a number
    Object.assign(new Error('x'), { code: '23505', constraint: E, table: S, column: S, routine: S, schema: E }),    // schema names
    new Error(`boom\n    at ${S} (${E}:1:1)`),                                                                       // a message shaped like a frame
    Object.assign(new Error('x'), { stack: `Error: x\n    at ${S} (${process.execPath}:1:1)` }),                     // a rewritten stack with a real path
    new Error(S, { cause: new Error(E, { cause: `${S} ${E}` }) }),                                                // causes
    trusted, reproto, `${S} ${E}`, { message: S, stack: E },                                                       // forged trusted, swapped prototype, thrown values
  ];
  for (const err of errors) log.error({ err }, 'probe_failed');
  assert.equal(lines.length, errors.length);
  for (const line of lines) assert.ok(!line.includes(S) && !line.includes(E) && !line.includes('5551234'), line);
  assert.equal(JSON.parse(lines[3]).err.code, 'other');
  assert.equal(JSON.parse(lines[8]).err.message, 'job_failed');
});
