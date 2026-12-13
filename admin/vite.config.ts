import { paraglideVitePlugin } from '@inlang/paraglide-js';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

// Kit config (adapter-static, /admin base path) lives in svelte.config.js.
// Paraglide compiles messages/ into src/lib/paraglide (status-page#32). The admin
// is a static SPA with no server hooks, so the locale comes from the browser.
export default defineConfig({
	plugins: [
		paraglideVitePlugin({
			project: './project.inlang',
			outdir: './src/lib/paraglide',
			emitTsDeclarations: true,
			strategy: ['preferredLanguage', 'baseLocale']
		}),
		sveltekit()
	],
	// The browser tests run against the dev server. Pre-bundle zod (imported from
	// ../web/src/lib/contract, outside the dep scanner's reach) and compile the
	// app on start, so the first test does not pay a late re-optimisation and a
	// cold compile inside its 5 s budget (status-page#66, pipeline 132330).
	optimizeDeps: { include: ['zod'] },
	server: {
		warmup: {
			clientFiles: ['./src/routes/**/*.svelte', './src/lib/**/*.ts', '../web/src/lib/contract/*.ts']
		}
	}
});
