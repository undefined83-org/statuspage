<script lang="ts">
  import messages from '../../../messages/en.json';
  import { onMount } from 'svelte';
  import { notice } from './notice';

  let { page }: { page: string } = $props();
  let current = $state<ReturnType<typeof notice>>(null);
  let dismissed = $state('');

  onMount(() => {
    const lifecycle = new AbortController();
    let loading = false;
    async function refresh() {
      if (loading || document.hidden) return;
      loading = true;
      try {
        const result = await fetch(page + '/api/v2/summary.json', {
          credentials: 'omit',
          signal: AbortSignal.any([lifecycle.signal, AbortSignal.timeout(10000)]),
        });
        current = result.ok ? notice(await result.json()) : null;
        if (!current) dismissed = '';
      } catch {
        // Never keep showing a stale incident or claim a failed read means recovery.
        current = null;
      } finally {
        loading = false;
      }
    }
    void refresh();
    const timer = setInterval(refresh, 60000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      lifecycle.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  });
</script>

<div role="status">
  {#if current && dismissed !== current.key}
    {@const message = current}
    <aside class:maintenance={message.tone === 'maintenance'}>
      <div class="row">
        <b>{message.heading}</b>
        <button aria-label={messages.dismiss_notice} onclick={() => dismissed = message.key}>×</button>
      </div>
      <strong>{message.title}</strong>
      {#if message.detail}<div class="detail">{message.detail}</div>{/if}
      <a href={page + '/'} target="_blank" rel="noopener noreferrer">
        {message.extra ? messages.view_more.replace('{count}', new Intl.NumberFormat('en').format(message.extra)) : messages.view_status}
      </a>
    </aside>
  {/if}
</div>

<style>
  aside {
    font: 400 14px/1.5 var(--font-sans);
    text-align: left;
    color: var(--color-text);
    background: var(--color-surface);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-lg);
    overflow: hidden;
    overflow-wrap: anywhere;
    box-shadow: var(--shadow);
  }
  .row {
    display: flex; align-items: center; justify-content: space-between; padding-left: var(--space-lg);
    background: color-mix(in srgb, var(--color-warning) 16%, var(--color-surface));
    color: color-mix(in srgb, var(--color-warning) 45%, var(--color-text));
  }
  .maintenance .row {
    background: color-mix(in srgb, var(--color-info) 10%, var(--color-surface));
    color: color-mix(in srgb, var(--color-info) 70%, var(--color-text));
  }
  button { cursor: pointer; font: 22px/1 var(--font-sans); color: inherit; background: none; border: none; width: 44px; height: 44px; }
  strong { display: block; font-size: 17px; padding: var(--space-lg) var(--space-lg) 0; }
  .detail { color: var(--color-text-muted); margin: var(--space-xs) var(--space-lg) 0; }
  .detail::first-letter { text-transform: uppercase; }
  a { display: inline-block; color: color-mix(in srgb, var(--color-accent) 78%, var(--color-text));
    font-weight: 600; padding: var(--space-md) var(--space-lg) var(--space-lg); }
</style>
