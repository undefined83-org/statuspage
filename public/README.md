# public/ — static assets for the public status page

The public page is a **SvelteKit** app (`web/`), server-rendered by adapter-node
and proxied by `api/` (status-page#21). This directory no longer holds a
renderer: the Tera templates, htmx and the handwritten SSE JavaScript were
removed with that migration.

## Files

- `static/status.css` — **the public page's live stylesheet.** Rust serves it
  (`routes.rs`: `nest_service("/static", ServeDir::new(static_dir))`) and
  `web/src/app.html` links it absolutely, so it survives into the built
  SvelteKit output:

      <link rel="stylesheet" href="/static/status.css"

  It is deliberately NOT bundled into the SvelteKit app. This is a renderer
  migration that forbids visual change, and serving the same 14,624 bytes the
  Tera page served is a stronger guarantee of that than any rebuild of them.
  The 5 `@media` blocks carrying the mobile layout and the 10 dark-theme rules
  are the whole of what the "theme and mobile layout" criterion preserves.

  Tera, htmx and the handwritten SSE JavaScript leave the production path.
  The stylesheet is none of those and stays.

## Two claims this file used to make that were never true of the renderer

Recorded rather than deleted, because both are the kind of description a port
follows and neither was ever the behaviour. Found by @qa measuring `main`
instead of grading a description of it.

- **"expandable past incidents → `<details>` (first one `open`)"** — FALSE. The
  renderer's only assignment was `open: false`, hardcoded, single code path. No
  past incident was ever server-rendered open. A port done faithfully from that
  sentence renders the first one open and ships a visible behaviour change into a
  migration whose brief forbids redesign.
- **"90-day uptime tooltips → `:hover` on each bar"** — FALSE when written:
  there were no bars, because `uptime_fraction` returns ONE fraction for the
  whole window, and the legend implying a per-day series was removed in
  status-page#10. status-page#20 added the per-day series
  (`ComponentView.days`, from `component_observation_days`), and the bars now
  render from it — one per UTC day, a `title` tooltip each, and a day nobody
  measured drawn hollow as `unknown`, never green.

The live contract is `api/src/contract.rs`; the client types it generates are
`web/src/lib/contract/contract.ts`. Those are the source for what the page
receives — not this file, and not a design handoff.
