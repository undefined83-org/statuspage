import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { load_uptime } from '$lib/server/pages';
import { root_slug } from '$lib/server/root';
export const load: PageServerLoad = ({url,setHeaders}) => {
  const slug=root_slug();if(!slug)error(404,'Not Found');
  setHeaders({'cache-control':'public, max-age=15'});
  return load_uptime(slug,url.searchParams);
};
