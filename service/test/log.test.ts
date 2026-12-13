import { it, expect } from 'vitest';
import { Writable } from 'node:stream';
import { makeLogger } from '../src/log.ts';

it('writes errors as level error with their code, and redacts secrets', () => {
  const lines: string[] = [];
  const out = new Writable({ write(chunk, _enc, done) { lines.push(String(chunk)); done(); } });
  const err = Object.assign(new Error('connect ECONNREFUSED SECRET123'), { code: 'ECONNREFUSED' });
  makeLogger(out).error({ err, token: 'SECRET123' }, 'maintenance_sweep_failed');
  expect(lines).toHaveLength(1);
  expect(lines[0]).not.toContain('SECRET123');
  const line = JSON.parse(lines[0]);
  expect(line).toMatchObject({
    level: 'error', msg: 'maintenance_sweep_failed', service: 'status-page-service',
    token: '[redacted]', err: { code: 'ECONNREFUSED' },
  });
  expect(typeof line.time).toBe('string');
});
