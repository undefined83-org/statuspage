// The page served at the bare host. Its slug never appears in a visitor-facing path.
export { configuredRoot as root_slug } from "./config";
import { configuredRoot as root_slug } from "./config";
export const page_path = (slug: string) =>
  slug === root_slug() ? "" : "/" + encodeURIComponent(slug);
