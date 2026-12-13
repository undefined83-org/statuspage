import { Resolver, lookup as systemLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { up, down, err, type CheckResult } from './result.ts';
export function ipStrategy(record?: string | null): 'A' | 'AAAA' | 'both' {
  if (record == null) return 'both';
  const type = record.replace(/[a-z]/g, (c) => c.toUpperCase());
  if (type === 'A' || type === 'AAAA') return type;
  throw new Error(
    `unsupported dns record type ${JSON.stringify(type)} (A/AAAA only)`,
  );
}
export const assertionHit = (expected: string[], resolved: string[]): boolean =>
  expected.some((e) => resolved.includes(e));
export async function probe(
  config: Record<string, unknown>,
  timeout: number,
): Promise<CheckResult> {
  if (!config || typeof config !== 'object' || Array.isArray(config))
    return err('bad dns config');
  if (
    typeof config.host !== 'string' ||
    (config.record != null && typeof config.record !== 'string') ||
    (config.nameserver != null && typeof config.nameserver !== 'string') ||
    (config.expect != null &&
      (!Array.isArray(config.expect) ||
        !config.expect.every((e) => typeof e === 'string')))
  )
    return err('bad dns config');
  let strategy: ReturnType<typeof ipStrategy>;
  try {
    strategy = ipStrategy(config.record as string | undefined);
  } catch (e) {
    return err((e as Error).message);
  }
  if (config.nameserver != null && !isIP(config.nameserver as string))
    return err(`bad dns nameserver ${JSON.stringify(config.nameserver)}`);
  const resolver = new Resolver({ timeout: Math.max(1, timeout), tries: 1 });
  if (config.nameserver) resolver.setServers([config.nameserver as string]);
  const start = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const lookup = async (): Promise<string[]> => {
      // The default resolver must honor the host's hosts file and search
      // domains (notably Kubernetes service names and split-horizon DNS).
      // An explicitly assigned nameserver always gets direct DNS queries.
      if (config.nameserver == null) {
        const answers = await systemLookup(config.host as string, {
          all: true,
          family: strategy === 'A' ? 4 : strategy === 'AAAA' ? 6 : 0,
          verbatim: true,
        });
        return [...new Set(answers.map((answer) => answer.address))];
      }
      const operations =
        strategy === 'A'
          ? [resolver.resolve4(config.host as string)]
          : strategy === 'AAAA'
            ? [resolver.resolve6(config.host as string)]
            : [
                resolver.resolve4(config.host as string),
                resolver.resolve6(config.host as string),
              ];
      const answers = await Promise.allSettled(operations);
      const addrs = answers.flatMap((a) =>
        a.status === 'fulfilled' ? a.value : [],
      );
      if (!addrs.length && answers.every((a) => a.status === 'rejected'))
        throw (answers[0] as PromiseRejectedResult).reason;
      return addrs;
    };
    const addrs = await Promise.race([
      lookup(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => {
            resolver.cancel();
            reject(new Error('dns resolve timeout'));
          },
          Math.max(0, timeout),
        );
      }),
    ]);
    if (!addrs.length) return down({ reason: 'empty dns answer' });
    if (config.expect && !assertionHit(config.expect as string[], addrs))
      return down({
        resolved: addrs,
        expected: config.expect,
        reason: 'dns expected-value assertion failed',
      });
    return up(performance.now() - start, { resolved: addrs });
  } catch (e) {
    return err(
      (e as Error).message === 'dns resolve timeout'
        ? 'dns resolve timeout'
        : `dns resolve failed: ${(e as Error).message}`,
    );
  } finally {
    clearTimeout(timer);
  }
}
