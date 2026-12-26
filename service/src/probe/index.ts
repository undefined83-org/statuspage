import { setTimeout as wait } from 'node:timers/promises';
import * as http from './http.ts';
import * as tcp from './tcp.ts';
import * as tls from './tls.ts';
import * as dns from './dns.ts';
import type { CheckResult } from './result.ts';
export * from './result.ts';
export type SourceKind = 'http' | 'tcp' | 'tls' | 'dns';
export const SOURCE_KINDS: SourceKind[] = ['http', 'tcp', 'tls', 'dns'];
// Waits before each repeat of a down check, in ms. A blip of a second or two never
// marks a component down.
export const CONFIRM_WAITS: readonly number[] = [1_000, 4_000];
// A check older than 60 s counts as abandoned and is claimed again (claim.ts), so
// no repeat starts that could end after this.
export const CONFIRM_BUDGET = 50_000;
export async function run(
  kind: SourceKind,
  config: Record<string, unknown>,
  timeout: number,
  waits: readonly number[] = CONFIRM_WAITS,
): Promise<CheckResult> {
  const once = {
    http: http.probe,
    tcp: tcp.probe,
    tls: tls.probe,
    dns: dns.probe,
  }[kind];
  const started = performance.now();
  let last = await once(config, timeout);
  for (const pause of waits) {
    if (last.status !== 'major_outage') break;
    const latestEnd = performance.now() - started + pause + timeout;
    if (latestEnd > CONFIRM_BUDGET) break;
    await wait(pause);
    last = await once(config, timeout);
  }
  last.detail.kind ??= kind;
  return last;
}
