import type { RequestLike } from '../src/index.ts';

export function req(headers: Record<string, string> = {}, method = 'GET'): RequestLike {
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
  return { method, headers: lower };
}

/** The cookie name=value pair from a Set-Cookie string. */
export function pair(setCookie: string): string {
  return setCookie.split(';')[0]!;
}

export interface Call { url: string; init: RequestInit | undefined; body: URLSearchParams | null }

/** A fetch that answers from `routes` (keyed by URL without query) and records every call. */
export function fakeFetch(routes: Record<string, (call: Call) => Response | Promise<Response>>) {
  const calls: Call[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const body = typeof init?.body === 'string' || init?.body instanceof URLSearchParams ? new URLSearchParams(init.body.toString()) : null;
    const call = { url, init, body };
    calls.push(call);
    const route = routes[url.split('?')[0]!];
    if (!route) throw new Error(`unexpected fetch ${url}`);
    return route(call);
  }) as typeof fetch;
  return { fetcher, calls };
}

export function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}
