/**
 * The SDK reads requests through this shape so it works with a WHATWG
 * `Request` (SvelteKit, fetch handlers) and with Node's `IncomingMessage`.
 */
export type HeaderSource = Headers | Record<string, string | string[] | undefined>;

export interface RequestLike {
  method?: string | undefined;
  headers: HeaderSource;
}

export function header(request: RequestLike, name: string): string | null {
  const { headers } = request;
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name);
  const value = (headers as Record<string, string | string[] | undefined>)[name.toLowerCase()];
  if (Array.isArray(value)) return value.join(', ');
  return value ?? null;
}

export function method(request: RequestLike): string {
  return (request.method ?? 'GET').toUpperCase();
}

export function isSafeMethod(request: RequestLike): boolean {
  return ['GET', 'HEAD', 'OPTIONS'].includes(method(request));
}
