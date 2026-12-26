import type { PageServerLoad } from "./$types";
import { load_maintenance } from "$lib/server/pages";

export const load: PageServerLoad = ({ params }) =>
  load_maintenance(params.slug, params.maintenance);
