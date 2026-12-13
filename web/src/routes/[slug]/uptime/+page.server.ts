import type { PageServerLoad } from './$types';
import { load_uptime } from '$lib/server/pages';
export const load: PageServerLoad = ({params,url,setHeaders}) => {
  setHeaders({'cache-control':'public, max-age=15'});
  return load_uptime(params.slug,url.searchParams);
};
