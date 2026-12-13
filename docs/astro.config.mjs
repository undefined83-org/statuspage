// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import mermaid from 'astro-mermaid';
import starlightLinksValidator from 'starlight-links-validator';
import starlightLlmsTxt from 'starlight-llms-txt';
import baseLinks from './src/plugins/base-links.mjs';

// ─── Product block ──────────────────────────────────────────────────────────
// The only block a product has to edit. Everything else can stay as it is.
const product = {
	title: 'Status Page',
	description:
		'The in-house status page for undefined83: it probes our services, publishes their status, incidents and maintenance at status.undefined83.org, and gives operators and agents an API to report incidents.',
	// Replace src/assets/logo.svg with your logo. Set replacesTitle to true
	// when the logo already contains the product name.
	logo: { src: './src/assets/logo.svg', replacesTitle: false },
	repository: 'https://gitlab.undefined83.org/web-dev/status-page',
	// Production ships from ts/service; main is the retired Rust lineage. Edit links
	// and the Pages publish job follow this branch.
	branch: 'ts/service',
};
// ────────────────────────────────────────────────────────────────────────────

// GitLab Pages serves a project under a path, e.g.
// https://pages.undefined83.org/<group>/<project>/. CI passes that URL in
// CI_PAGES_URL; `site` and `base` are derived from it so every link resolves
// under the Pages path. Locally both fall back to the root.
const pagesUrl = process.env.CI_PAGES_URL ? new URL(process.env.CI_PAGES_URL) : undefined;
const base = pagesUrl ? pagesUrl.pathname.replace(/\/$/, '') || '/' : '/';

export default defineConfig({
	site: pagesUrl?.origin,
	base,
	trailingSlash: 'always',
	integrations: [
		// Must come before starlight: base-links has to rewrite links before the
		// links validator reads them, and astro-mermaid has to claim ```mermaid
		// blocks before Starlight's code highlighter does.
		baseLinks({ base }),
		mermaid({ theme: 'neutral', autoTheme: true, enableLog: false }),
		starlight({
			title: product.title,
			description: product.description,
			logo: product.logo,
			favicon: '/favicon.svg',
			social: [{ icon: 'gitlab', label: 'Repository', href: product.repository }],
			editLink: { baseUrl: `${product.repository}/-/edit/${product.branch}/docs/` },
			lastUpdated: false,
			customCss: ['./src/styles/docs.css'],
			routeMiddleware: './src/route-middleware.ts',
			components: { SiteTitle: './src/components/SiteTitle.astro' },
			// llms.txt, llms-full.txt and llms-small.txt for AI readers (comms/product#15).
			plugins: [starlightLinksValidator({ errorOnFallbackPages: false }), starlightLlmsTxt()],
			sidebar: [
				{ label: 'Getting started', items: [{ autogenerate: { directory: 'getting-started' } }] },
				{ label: `Using ${product.title}`, items: [{ autogenerate: { directory: 'using' } }] },
				{ label: 'Features', items: [{ autogenerate: { directory: 'features' } }] },
				{ label: 'Integrations', items: [{ autogenerate: { directory: 'integrations' } }] },
				{ label: 'Operations', items: [{ autogenerate: { directory: 'operations' } }] },
				{ label: 'Developer guide', items: [{ autogenerate: { directory: 'developer' } }] },
				{ label: 'Reference', items: [{ autogenerate: { directory: 'reference' } }] },
			],
		}),
	],
});
