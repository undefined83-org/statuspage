// SPA mode: no server-side rendering, no prerender. The admin console is
// served as static assets behind require_admin (STATUS-4) and hydrates
// entirely on the client. Applies to every route.
export const ssr = false;
export const prerender = false;
export const trailingSlash = 'always';
