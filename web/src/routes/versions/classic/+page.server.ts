import { error } from '@sveltejs/kit';
import { load_page } from '$lib/server/pages';
import { root_slug } from '$lib/server/root';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ url }) => {
  const slug = root_slug();
  if (!slug) error(404, 'Not Found');
  return { ...await load_page(slug, url), classic: true };
};
