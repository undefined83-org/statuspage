import http from 'node:http';
import https from 'node:https';
import { up, down, degraded, err, type CheckResult } from './result.ts';
import {
  parse_http_assertion,
  type HttpAssertion as Assertion,
  type ProbeStatus as Status,
} from '../../../core/src/http_assertion.ts';
import { evaluate as evaluateContabo } from '../../../core/src/contabo_status.ts';
import { isRefusedHost, probeLookup, ProbeTargetRefused } from '../../../core/src/probe_target.ts';
export const parseAssertion = parse_http_assertion;
/** Hard cap on buffered HTTP probe response bodies to prevent OOM DoS from oversized streams. */
export const MAX_BODY_BYTES = 2 * 1024 * 1024;
export const defaultStatusOk = (status: number): boolean =>
  (status >= 200 && status < 400) || status === 429;
export function evaluateAssertion(
  a: Assertion,
  body: string,
  latency: number,
  code: number,
  now: number = Date.now(),
): CheckResult {
  let outcome: Status,
    detail: Record<string, unknown> = { http_status: code, assertion: a.kind };
  if (a.kind === 'contabo_status_page') {
    const v = evaluateContabo(a, body, now);
    outcome = v.status;
    detail = {
      ...detail,
      ...(v.reason ? { reason: v.reason } : {}),
      interruptions: v.interruptions,
      running: v.running,
    };
  } else if (a.kind === 'body_contains') {
    const hit = body.includes(a.value!);
    outcome = hit ? 'operational' : (a.on_mismatch ?? 'major_outage');
    if (!hit) detail.reason = 'body substring missing';
  } else {
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      outcome = a.on_invalid ?? 'major_outage';
      detail.reason = 'invalid json';
      return result(outcome, latency, detail);
    }
    let observed: unknown = json;
    for (const segment of a.path!)
      observed =
        observed &&
        typeof observed === 'object' &&
        !Array.isArray(observed) &&
        Object.hasOwn(observed, segment)
          ? (observed as Record<string, unknown>)[segment]
          : null;
    observed = typeof observed === 'string' ? observed : null;
    detail = {
      ...detail,
      path: a.path,
      ...(a.kind === 'json_equals' ? { expected: a.value } : {}),
      observed,
    };
    outcome =
      a.kind === 'json_equals'
        ? observed === a.value
          ? 'operational'
          : (a.on_mismatch ?? 'major_outage')
        : typeof observed === 'string' && Object.hasOwn(a.statuses!, observed)
          ? a.statuses![observed]
          : (a.on_unknown ?? 'degraded');
  }
  return result(outcome, latency, detail);
}
const result = (
  status: Status,
  latency: number,
  detail: Record<string, unknown>,
): CheckResult =>
  status === 'operational'
    ? up(latency, detail)
    : status === 'degraded'
      ? degraded(latency, detail)
      : down(detail);
export async function probe(
  config: Record<string, unknown>,
  timeout: number,
): Promise<CheckResult> {
  if (!config || typeof config !== 'object' || Array.isArray(config))
    return err('bad http config');
  if (
    typeof config.url !== 'string' ||
    (config.method != null && typeof config.method !== 'string') ||
    (config.body_contains != null &&
      typeof config.body_contains !== 'string') ||
    (config.expect_status != null &&
      (!Number.isInteger(config.expect_status) ||
        Number(config.expect_status) < 0 ||
        Number(config.expect_status) > 65535)) ||
    (config.expect_status_in != null &&
      (!Array.isArray(config.expect_status_in) ||
        !config.expect_status_in.every(
          (v) => Number.isInteger(v) && v >= 0 && v <= 65535,
        )))
  )
    return err('bad http config');
  let assertion: Assertion | undefined;
  if (config.assertion != null)
    try {
      assertion = parseAssertion(config.assertion);
    } catch (e) {
      return err(`bad http assertion: ${(e as Error).message}`);
    }
  const method = (config.method as string | undefined) ?? 'GET';
  if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(method))
    return err('invalid http method');
  const start = performance.now();
  let url: URL;
  try {
    url = new URL(config.url);
  } catch {
    return err('http error: invalid URL');
  }
  if (!['http:', 'https:'].includes(url.protocol))
    return err('http error: invalid URL scheme');
  if (isRefusedHost(url.hostname)) return err('http target not allowed');
  return new Promise((resolve) => {
    let done = false,
      connected = false;
    const finish = (r: CheckResult): void => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve(r);
      }
    };
    let onTimeout = (): void => finish(err('http timeout'));
    const request = (url.protocol === 'https:' ? https : http).request(
      url,
      {
        method,
        headers: { 'User-Agent': 'status-page-prober/0.1' },
        lookup: probeLookup,
      },
      (response) => {
        connected = true;
        const code = response.statusCode ?? 0,
          needsBody = config.body_contains != null || assertion !== undefined;
        const chunks: Buffer[] = [];
        let bodyFailed = false;
        const evaluate = (body: string): void => {
          const latency = performance.now() - start;
          const ok = Array.isArray(config.expect_status_in)
            ? config.expect_status_in.includes(code)
            : config.expect_status != null
              ? code === config.expect_status
              : defaultStatusOk(code);
          if (!ok)
            return finish(
              down({
                http_status: code,
                expect_status: config.expect_status ?? null,
                expect_status_in: config.expect_status_in ?? null,
                reason: 'status assertion failed',
              }),
            );
          if (
            typeof config.body_contains === 'string' &&
            !body.includes(config.body_contains)
          )
            return finish(
              down({
                http_status: code,
                reason: 'body_contains assertion failed',
              }),
            );
          if (bodyFailed && assertion?.kind === 'contabo_status_page')
            return finish(
              down({ http_status: code, reason: 'body read failed' }),
            );
          finish(
            assertion
              ? evaluateAssertion(assertion, body, latency, code)
              : up(latency, { http_status: code }),
          );
        };
        if (!needsBody) {
          evaluate('');
          response.destroy();
          return;
        }
        let receivedBytes = 0;
        let bodyTooLarge = false;
        onTimeout = () => {
          bodyFailed = true;
          evaluate('');
        };
        response.on('data', (chunk) => {
          const buf = Buffer.from(chunk);
          receivedBytes += buf.length;
          if (receivedBytes > MAX_BODY_BYTES) {
            bodyTooLarge = true;
            response.destroy();
            finish(
              down({ http_status: code, reason: 'response body too large' }),
            );
            return;
          }
          chunks.push(buf);
        });
        response.on('end', () => {
          if (!bodyTooLarge) evaluate(Buffer.concat(chunks).toString('utf8'));
        });
        // reqwest text().unwrap_or_default() treats a body-read failure as empty text.
        response.on('error', () => {
          if (bodyTooLarge) return;
          bodyFailed = true;
          evaluate('');
        });
        response.on('aborted', () => {
          bodyFailed = true;
        });
      },
    );
    request.on('error', (e) =>
      finish(
        err(
          connected
            ? `http error: ${e.message}`
            : e instanceof ProbeTargetRefused
              ? 'http target not allowed'
              : 'http connect failed',
        ),
      ),
    );
    const timer = setTimeout(
      () => {
        onTimeout();
        request.destroy();
      },
      Math.max(0, timeout),
    );
    request.end();
  });
}
