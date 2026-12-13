import { readFileSync } from 'node:fs';
import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

// The element lives in a shadow root, independently of the host site's CSS.
const css = readFileSync('../public/static/status.css', 'utf8');
const tokens = css.match(/:root\s*\{([^}]+)\}/)?.[1];
if (!tokens) throw new Error('Missing public status theme');
await build({
  define: { __STATUS_TOKENS__: JSON.stringify(':host {' + tokens + '}') },
  configFile: false,
  plugins: [svelte({ configFile: false, emitCss: false })],
  build: {
    lib: { entry: 'src/lib/embed/start.ts', formats: ['iife'], name: 'StatusNotice', fileName: () => 'status-embed.js' },
    outDir: 'build/embed',
    target: 'es2022',
  },
});
