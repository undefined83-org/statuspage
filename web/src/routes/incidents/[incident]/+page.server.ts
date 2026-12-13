import { error } from "@sveltejs/kit";
import type { PageServerLoad } from "./$types";
import { load_incident } from "$lib/server/pages";
import { root_slug } from "$lib/server/root";

export const load: PageServerLoad = ({ params }) => {
  const slug = root_slug();
  if (!slug) error(404, "Not Found");
  return load_incident(slug, params.incident);
};
