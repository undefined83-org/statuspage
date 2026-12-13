import type { PageServerLoad } from "./$types";
import { load_history } from "$lib/server/pages";

export const load: PageServerLoad = ({ params, url }) => load_history(params.slug, url.searchParams);
