import type { ComponentStatus } from '../../../core/src/reconcile.ts';
export interface CheckResult {
  status: ComponentStatus;
  latency_ms: number | null;
  detail: Record<string, unknown>;
}
export const millis = (ms: number): number =>
  Math.min(2147483647, Math.max(0, Math.trunc(ms)));
export const up = (
  ms: number,
  detail: Record<string, unknown>,
): CheckResult => ({ status: 'operational', latency_ms: millis(ms), detail });
export const degraded = (
  ms: number | null,
  detail: Record<string, unknown>,
): CheckResult => ({
  status: 'degraded',
  latency_ms: ms === null ? null : millis(ms),
  detail,
});
export const down = (detail: Record<string, unknown>): CheckResult => ({
  status: 'major_outage',
  latency_ms: null,
  detail,
});
export const err = (error: string): CheckResult => down({ error });
