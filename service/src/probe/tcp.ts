import { connect } from 'node:net';
import { isRefusedHost, probeLookup } from '../../../core/src/probe_target.ts';
import { up, err, type CheckResult } from './result.ts';
export async function probe(
  config: Record<string, unknown>,
  timeout: number,
): Promise<CheckResult> {
  if (!config || typeof config !== 'object' || Array.isArray(config))
    return err('bad tcp config');
  if (
    typeof config.host !== 'string' ||
    !config.host.trim() ||
    config.host.includes('\0') ||
    !Number.isInteger(config.port) ||
    Number(config.port) < 1 ||
    Number(config.port) > 65535
  )
    return err('bad tcp config');
  if (isRefusedHost(config.host)) return err('tcp target not allowed');
  const start = performance.now();
  return new Promise((resolve) => {
    const socket = connect({
      host: config.host as string,
      port: config.port as number,
      lookup: probeLookup,
    });
    const finish = (result: CheckResult): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(
      () => finish(err('tcp connect timeout')),
      Math.max(0, timeout),
    );
    socket.once('connect', () =>
      finish(
        up(performance.now() - start, { host: config.host, port: config.port }),
      ),
    );
    socket.once('error', (e) =>
      finish(err(`tcp connect failed: ${e.message}`)),
    );
  });
}
