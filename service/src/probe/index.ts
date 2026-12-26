import * as http from './http.ts';
import * as tcp from './tcp.ts';
import * as tls from './tls.ts';
import * as dns from './dns.ts';
import type { CheckResult } from './result.ts';
export * from './result.ts';
export type SourceKind = 'http' | 'tcp' | 'tls' | 'dns';
export const SOURCE_KINDS: SourceKind[] = ['http', 'tcp', 'tls', 'dns'];
export async function run(
  kind: SourceKind,
  config: Record<string, unknown>,
  timeout: number,
  retries: number,
): Promise<CheckResult> {
  const once = {
    http: http.probe,
    tcp: tcp.probe,
    tls: tls.probe,
    dns: dns.probe,
  }[kind];
  let last = await once(config, timeout);
  for (
    let attempt = 0;
    last.status === 'major_outage' && attempt < retries;
    attempt++
  )
    last = await once(config, timeout);
  last.detail.kind ??= kind;
  return last;
}
