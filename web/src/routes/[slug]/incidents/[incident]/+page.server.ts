import type { PageServerLoad } from "./$types";
import { load_incident } from "$lib/server/pages";

export const load: PageServerLoad = ({ params }) =>
  load_incident(params.slug, params.incident);
