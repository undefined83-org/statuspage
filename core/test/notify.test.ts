import { describe, it, expect } from 'vitest';
import * as n from '../src/notify.ts';
describe('db/src/notify.rs unit parity', () => {
  it('accepts ordinary addresses and ASCII lowercases', () => {
    expect(n.normalizeEmail('  Ops.Team+status@Example.TEST ')).toBe(
      'ops.team+status@example.test',
    );
    expect(n.normalizeEmail('a@b.co')).toBe('a@b.co');
    expect(n.normalizeEmail(' a@x.test\n')).toBe('a@x.test');
  });
  it.each([
    '',
    'no-at-sign',
    'two@@x.test',
    'a@b@c.test',
    '@x.test',
    'a@',
    'a@localhost',
    'a@x..test',
    'a@-x.test',
    '.a@x.test',
    'a..b@x.test',
    'a b@x.test',
    'a@x.test\r\nBcc: victim@x.test',
    'a@x.test\nX: y',
    '"quoted"@x.test',
    'a@x_y.test',
    '<a@x.test>',
    'a,b@x.test',
    `${'a'.repeat(65)}@x.test`,
  ])('refuses header-unsafe address %j', (email) =>
    expect(() => n.normalizeEmail(email)).toThrow('invalid email address'),
  );
  it('token shape is purpose bound', () => {
    const c = 'spc_' + 'A'.repeat(43),
      u = 'spu_' + 'A'.repeat(43);
    expect(n.tokenWellFormed('confirm', c)).toBe(true);
    expect(n.tokenWellFormed('unsubscribe', c)).toBe(false);
    expect(n.tokenWellFormed('unsubscribe', u)).toBe(true);
    expect(n.tokenWellFormed('confirm', u)).toBe(false);
    expect(n.tokenWellFormed('confirm', 'spc_short')).toBe(false);
    expect(n.tokenWellFormed('confirm', 'spc_' + 'A'.repeat(42) + "'")).toBe(
      false,
    );
  });
  it('hash is SHA256 hex', () =>
    expect(n.tokenHash('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    ));
  it('event kinds roundtrip and verifying does not mail', () => {
    for (const k of n.EVENT_KINDS) expect(n.parseEventKind(k)).toBe(k);
    expect(n.forMaintenanceStatus('in_progress')).toBe('maintenance_started');
    expect(n.forMaintenanceStatus('completed')).toBe('maintenance_completed');
    expect(n.forMaintenanceStatus('verifying')).toBeNull();
  });
  it('verification event keys retain microsecond precision', () => {
    expect(n.verifyEventKey(1700000000123456789n)).toBe('1700000000123456');
    expect(n.verifyEventKey('2023-11-14 22:13:20.123456+00')).toBe(
      '1700000000123456',
    );
  });
});
