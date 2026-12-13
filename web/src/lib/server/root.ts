// The page served at the bare host. Its slug never appears in a visitor-facing path.
export const root_slug = () =>
  process.env.STATUS_PAGE_ROOT_SLUG?.trim() || null;
export const page_path = (slug: string) =>
  slug === root_slug() ? "" : "/" + encodeURIComponent(slug);
