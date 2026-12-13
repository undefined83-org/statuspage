import adapterStatic from '@sveltejs/adapter-static';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';

// SPA build (ADR-001 / STATUS-3): adapter-static with a fallback document, no
// SSR and no Node in prod. `npm run build` emits static assets into `build/`,
// which the Docker `admin-build` stage copies to `/app/admin`; the Rust `api`
// binary serves them under `/admin/*` behind `require_admin` (STATUS-4).
//
// `base` is /admin so every generated asset URL and client-side route is
// prefixed to match where `api` mounts the SPA — without it the app would
// request assets from `/` and 404 behind the mount point.
const base = '/admin';

/** @type {import('@sveltejs/kit').Config} */
const config = {
	preprocess: vitePreprocess(),
	kit: {
		adapter: adapterStatic({
			fallback: 'index.html', // SPA: every unknown path resolves to the client router
			strict: false
		}),
		paths: { base, relative: false },
		// The server's API contract (status-page#66): one set of schemas for both sides.
		alias: { $contract: '../web/src/lib/contract' }
	}
};

export default config;
