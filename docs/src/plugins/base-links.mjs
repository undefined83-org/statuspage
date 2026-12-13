// base-links — lets page authors write internal links as `/operations/deployment/`
// while the site is served under a sub-path (GitLab Pages: /<group>/<project>/).
//
// Astro and Starlight prefix `base` onto the sidebar and their own navigation,
// but not onto links written inside Markdown/MDX pages, and a product cannot
// hardcode its Pages path into every link. This integration adds `base` to every
// root-relative link in page content (Markdown links, <a href>, and the `href`
// of Starlight's <LinkCard>/<LinkButton>) and to hero action links in
// frontmatter. It is registered before starlight-links-validator, so the
// validator checks the final, prefixed links. Hero links are rendered from the
// content collection, so src/route-middleware.ts prefixes those at render time.

/** @param {string} base @returns {(href: string) => string} */
export function createPrefixer(base) {
	const prefix = base.replace(/\/$/, '');
	return (href) => {
		if (!prefix || typeof href !== 'string') return href;
		if (!href.startsWith('/') || href.startsWith('//')) return href;
		if (href === prefix || href.startsWith(`${prefix}/`)) return href;
		return `${prefix}${href}`;
	};
}

const LINK_COMPONENTS = new Set(['a', 'LinkCard', 'LinkButton']);

/** @param {any} frontmatter @param {(href: string) => string} prefix */
function prefixHeroActions(frontmatter, prefix) {
	const actions = frontmatter?.hero?.actions;
	if (!Array.isArray(actions)) return;
	for (const action of actions) {
		if (action && typeof action.link === 'string') action.link = prefix(action.link);
	}
}

/** Sätteri (Astro 7 default Markdown engine) HAST plugin. */
function satteriPlugin(prefix) {
	/** @param {any} node */
	const rewriteJsx = (node) => {
		if (!LINK_COMPONENTS.has(node.name)) return;
		let changed = false;
		const attributes = node.attributes.map((/** @type {any} */ attr) => {
			if (attr.type !== 'mdxJsxAttribute' || attr.name !== 'href' || typeof attr.value !== 'string') return attr;
			const value = prefix(attr.value);
			if (value === attr.value) return attr;
			changed = true;
			return { ...attr, value };
		});
		return changed ? { ...node, attributes } : undefined;
	};
	return {
		name: 'base-links',
		before(/** @type {any} */ _root, /** @type {any} */ ctx) {
			prefixHeroActions(ctx.data.astro?.frontmatter, prefix);
		},
		element: {
			filter: ['a'],
			visit(/** @type {any} */ node, /** @type {any} */ ctx) {
				const href = node.properties?.href;
				const value = prefix(href);
				if (value !== href) ctx.setProperty(node, 'href', value);
			},
		},
		mdxJsxFlowElement: { filter: [...LINK_COMPONENTS], visit: rewriteJsx },
		mdxJsxTextElement: { filter: [...LINK_COMPONENTS], visit: rewriteJsx },
	};
}

/** unified (`markdown.processor: unified()`) rehype plugin. */
function rehypePlugin(prefix) {
	return () => (/** @type {any} */ tree, /** @type {any} */ file) => {
		prefixHeroActions(file.data.astro?.frontmatter, prefix);
		/** @param {any} node */
		const walk = (node) => {
			if (node.type === 'element' && node.tagName === 'a') {
				node.properties.href = prefix(node.properties.href);
			} else if ((node.type === 'mdxJsxFlowElement' || node.type === 'mdxJsxTextElement') && LINK_COMPONENTS.has(node.name)) {
				for (const attr of node.attributes) {
					if (attr.type === 'mdxJsxAttribute' && attr.name === 'href') attr.value = prefix(attr.value);
				}
			}
			node.children?.forEach(walk);
		};
		walk(tree);
	};
}

/** @param {{ base: string }} options @returns {import('astro').AstroIntegration} */
export default function baseLinks({ base }) {
	const prefix = createPrefixer(base);
	return {
		name: 'base-links',
		hooks: {
			'astro:config:setup': ({ config }) => {
				if (base === '/') return;
				/** @type {any} */
				const processor = config.markdown.processor;
				if (processor?.name === 'satteri') processor.options.hastPlugins.push(satteriPlugin(prefix));
				else if (processor?.name === 'unified') processor.options.rehypePlugins.push(rehypePlugin(prefix));
				else throw new Error(`base-links: unsupported markdown.processor "${processor?.name}"`);
			},
		},
	};
}
