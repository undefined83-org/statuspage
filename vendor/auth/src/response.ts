import type { ServerResponse } from 'node:http';
import { AUTH_RESPONSE_HEADERS } from './headers.ts';

/** A framework-neutral response: turn it into a WHATWG Response or write it to Node's ServerResponse. */
export interface AuthResponse {
  status: number;
  headers: Array<[string, string]>;
  body?: string;
}

function withAuthHeaders(headers: Array<[string, string]>): Array<[string, string]> {
  const names = new Set(headers.map(([name]) => name.toLowerCase()));
  return [...headers, ...Object.entries(AUTH_RESPONSE_HEADERS).filter(([name]) => !names.has(name))];
}

export function redirect(location: string, cookies: readonly string[] = [], status = 302): AuthResponse {
  return { status, headers: withAuthHeaders([['location', location], ...cookies.map((c): [string, string] => ['set-cookie', c])]) };
}

export function json(status: number, value: unknown, cookies: readonly string[] = []): AuthResponse {
  return {
    status,
    headers: withAuthHeaders([['content-type', 'application/json'], ...cookies.map((c): [string, string] => ['set-cookie', c])]),
    body: JSON.stringify(value),
  };
}

export function empty(status: number, cookies: readonly string[] = []): AuthResponse {
  return { status, headers: withAuthHeaders(cookies.map((c): [string, string] => ['set-cookie', c])) };
}

export function toWebResponse(response: AuthResponse): Response {
  const headers = new Headers();
  for (const [name, value] of response.headers) headers.append(name, value);
  return new Response(response.body ?? null, { status: response.status, headers });
}

export function writeNodeResponse(target: ServerResponse, response: AuthResponse): void {
  const grouped: Record<string, string | string[]> = {};
  for (const [name, value] of response.headers) {
    const key = name.toLowerCase();
    const current = grouped[key];
    grouped[key] = current === undefined ? value : [...(Array.isArray(current) ? current : [current]), value];
  }
  target.writeHead(response.status, grouped);
  target.end(response.body);
}
