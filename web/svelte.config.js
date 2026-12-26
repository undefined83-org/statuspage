import adapterNode from '@sveltejs/adapter-node';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';

/** @type {import('@sveltejs/kit').Config} */
export default {
  preprocess: vitePreprocess(),
  kit: {
    adapter: adapterNode({ out: 'build' }),
    // Admin owns /admin/_app; the public application retains its own namespace.
    appDir: '_pub',
    // Hydration requires a per-response nonce. The outer security layer retains
    // this policy on SSR while supplying the Rust default on other responses.
    csp: {
      // Hashes, not nonces: a cached page is then byte-identical on every replay and is compressed once (#44).
      mode: 'hash',
      directives: {
        'default-src': ['self'],
        'script-src': ['self'],
        'style-src': ['self', 'unsafe-inline'],
        'font-src': ['self'],
        'img-src': ['self', 'data:'],
        'connect-src': ['self'],
        'base-uri': ['self'],
        'form-action': ['self'],
        'frame-ancestors': ['none'],
      },
    },
  },
};
