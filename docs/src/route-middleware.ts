// Adds the site base (GitLab Pages path) to hero action links on the landing
// page. See src/plugins/base-links.mjs for why content links need this.
import { defineRouteMiddleware } from '@astrojs/starlight/route-data';
import { createPrefixer } from './plugins/base-links.mjs';

const prefix = createPrefixer(import.meta.env.BASE_URL);

export const onRequest = defineRouteMiddleware((context) => {
	const hero = context.locals.starlightRoute.entry.data.hero;
	if (!hero?.actions) return;
	hero.actions = hero.actions.map((action) => ({ ...action, link: prefix(action.link) }));
});
