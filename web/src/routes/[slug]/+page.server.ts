import type { PageServerLoad } from "./$types";
import { load_page } from "$lib/server/pages";

export const load: PageServerLoad = ({ params }) => load_page(params.slug);
