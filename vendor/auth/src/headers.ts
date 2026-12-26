/** Headers every auth response carries. */
export const AUTH_RESPONSE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
});

/** For HTML auth pages: add to AUTH_RESPONSE_HEADERS. */
export const AUTH_PAGE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  ...AUTH_RESPONSE_HEADERS,
  'content-security-policy': "frame-ancestors 'none'",
  'x-frame-options': 'DENY',
});
