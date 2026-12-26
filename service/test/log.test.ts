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

it('names known database failures of a background pass without logging error text (status-page#77)', async () => {
  const { explain } = await import('../src/explain-err.ts');
  const lines: string[] = [];
  const out = new Writable({ write(chunk, _enc, done) { lines.push(String(chunk)); done(); } });
  const logger = makeLogger(out);
  logger.error({ err: explain('outbox_pass', new Error('Connection terminated unexpectedly')) }, 'outbox_pass_failed');
  logger.error({ err: explain('jobs', new Error('timeout exceeded when trying to connect')) }, 'jobs_error');
  logger.error({ err: explain('probe_reconcile', new Error('SECRET123 a@example.invalid')) }, 'probe_reconcile_failed');
  const spoof = Object.assign(new TypeError('Connection terminated'), { message: 'Connection terminated' });
  logger.error({ err: explain('jobs', spoof) }, 'jobs_error');
  const [lost, pool, unknown, typed] = lines.map((l) => JSON.parse(l).err);
  expect(lost).toMatchObject({ category: 'trusted', message: 'outbox_pass_db_connection_lost', cause: { category: 'error' } });
  expect(pool.message).toBe('jobs_db_pool_timeout');
  expect(unknown.message).toBe('probe_reconcile_failed');
  expect(typed.message).toBe('jobs_failed');
  expect(lines.join('')).not.toMatch(/SECRET123|example\.invalid|Connection terminated|timeout exceeded/);
});

it('logs unknown source kinds through pino and drops the check', async () => {
  const { vi } = await import('vitest');
  const { log } = await import('../src/log.ts');
  const { processCheck } = await import('../src/claim.ts');
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
  const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 });
  try {
    await processCheck({ query } as never, {
      id: 'chk-1',
      source_id: 'src-1',
      component_id: 'cmp-1',
      page_id: 'pg-1',
      kind: 'bogus',
      config: {},
      timeout_ms: 1000,
      claimed_at: '2026-12-23T00:00:00Z',
    });
    expect(warn).toHaveBeenCalledWith(
      { sourceId: 'src-1', kind: 'bogus' },
      'unknown_source_kind_dropped',
    );
    expect(query).toHaveBeenCalledWith('DELETE FROM component_checks WHERE id = $1', ['chk-1']);
  } finally {
    warn.mockRestore();
  }
});
