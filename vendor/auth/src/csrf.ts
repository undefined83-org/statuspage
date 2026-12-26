import { header, isSafeMethod, type RequestLike } from './request.ts';

export interface SameOriginOptions {
  /**
   * Also require `Sec-Fetch-Site: same-origin`, which no script can forge.
   * For products that only serve browsers they control; a request whose
   * browser sends no fetch metadata is refused.
   */
  requireFetchMetadata?: boolean;
}

/**
 * Whether a state-changing request comes from the product's own origin.
 *
 * Safe methods always pass. Otherwise `Origin` must equal the public origin
 * exactly; a browser request without `Origin`, or with `Origin: null`, passes
 * only with `Sec-Fetch-Site: same-origin`. Browsers send `Origin: null` on
 * same-origin POSTs from a page served with `Referrer-Policy: no-referrer`,
 * which `authHeaders` sets (web-dev/auth#11); sandboxed and other opaque
 * origins send it too, but always with a cross-site fetch site. With `requireFetchMetadata`, that header is
 * required in every case. There is no fallback to the request's own Host
 * header, which a caller controls.
 */
export function isSameOrigin(request: RequestLike, publicUrl: string, options: SameOriginOptions = {}): boolean {
  if (isSafeMethod(request)) return true;
  const expected = new URL(publicUrl).origin;
  const fetchSite = header(request, 'sec-fetch-site');
  if (options.requireFetchMetadata && fetchSite !== 'same-origin') return false;
  const origin = header(request, 'origin');
  if (origin !== null && origin !== 'null') return origin === expected;
  return fetchSite === 'same-origin';
}
