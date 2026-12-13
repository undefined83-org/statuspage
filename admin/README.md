# admin/ — SvelteKit admin UI (SPA)

The staging operator console. A SvelteKit SPA built with `@sveltejs/adapter-static`:
no SSR, no Node in prod. `npm run build` emits static assets into `build/`,
which the Docker `admin-build` stage copies to `/app/admin`; the Rust `api`
binary serves them under `/admin/*` behind `require_admin` (STATUS-4).

- **Base path** `/admin` (`svelte.config.js`) so every asset URL and
  client-side route matches the mount point `api` serves it from.
- **SPA fallback** `index.html` — unknown paths resolve to the client router.
- SSR/prerender disabled globally (`src/routes/+layout.ts`).

```bash
npm install        # or `npm ci` from the committed lockfile (CI)
npm run dev        # local dev server
npm run check      # svelte-check (type-check)
npm run build      # → build/  (static SPA)
```

The public surface (`/`, `/{page-slug}`) is htmx + Tera and lives in
`../public/` — unaffected by this SPA. The admin console provides page and
component management plus incident and scheduled-maintenance workflows. The
Rust `/admin/*` gate performs GitLab OIDC/session authorization before serving
the static SPA; its API requests use the same session cookie.

Browser evidence uses Playwright with mocked API responses for deterministic
loading/empty/success/error coverage and responsive light/dark captures:

```bash
npm run test:browser -- tests/browser/admin.spec.ts
```

Public exact-runtime tests require a running API and `PUBLIC_BASE_URL`.
