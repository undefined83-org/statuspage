import { connect } from 'node:tls';
import { isIP } from 'node:net';
import { isRefusedHost, probeLookup } from '../../../core/src/probe_target.ts';
import { up, degraded, down, err, type CheckResult } from './result.ts';
export function mapExpiry(
  latency: number,
  notAfterUnix: number,
  now = Math.floor(Date.now() / 1000),
): CheckResult {
  const days_left = Math.trunc((notAfterUnix - now) / 86400),
    detail = { days_left, not_after_unix: notAfterUnix };
  return days_left < 7
    ? down(detail)
    : days_left < 14
      ? degraded(latency, detail)
      : up(latency, detail);
}
export async function probe(
  config: Record<string, unknown>,
  timeout: number,
): Promise<CheckResult> {
  if (!config || typeof config !== 'object' || Array.isArray(config))
    return err('bad tls config');
  const host = config.host,
    port = config.port === undefined ? 443 : config.port;
  if (
    typeof host !== 'string' ||
    !host.trim() ||
    host.includes('\0') ||
    !Number.isInteger(port) ||
    Number(port) < 1 ||
    Number(port) > 65535
  )
    return err('bad tls config');
  if (isRefusedHost(host)) return err('tls target not allowed');
  const start = performance.now();
  return new Promise((resolve) => {
    // Trust/expiry checks are intentionally bypassed only here. TLS handshake
    // signatures are still checked by OpenSSL; no session is reused.
    const socket = connect({
      host,
      port: port as number,
      lookup: probeLookup,
      servername: isIP(host) ? undefined : host,
      rejectUnauthorized: false,
    });
    const finish = (r: CheckResult): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(r);
    };
    const timer = setTimeout(
      () => finish(err('tls handshake timeout')),
      Math.max(0, timeout),
    );
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate();
      if (!cert.valid_to)
        return finish(err('tls error: server presented no certificate'));
      const at = Date.parse(cert.valid_to);
      finish(
        Number.isNaN(at)
          ? err('tls error: parse cert')
          : mapExpiry(performance.now() - start, Math.floor(at / 1000)),
      );
    });
    socket.once('error', (e) => finish(err(`tls error: ${e.message}`)));
  });
}
