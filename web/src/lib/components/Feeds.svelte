<script lang="ts">
  import m from '../../../messages/feeds.json';
  let { base }: { base: string } = $props();
  let details: HTMLDetailsElement;
  let rss: HTMLAnchorElement;
  let copied = $state(false);
  let manual = $state('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(rss.href);
      copied = true;
    } catch {
      manual = rss.href;
    }
  }
  function close(event: Event) {
    if (details.open && !event.composedPath().includes(details)) details.open = false;
  }
  function key(event: KeyboardEvent) {
    if (details.open && event.key === 'Escape') {
      details.open = false;
      details.querySelector('summary')?.focus();
    }
  }
</script>

<svelte:window onclick={close} onfocusin={close} onkeydown={key} />
<details bind:this={details} ontoggle={() => { copied = false; manual = ''; }}>
  <summary class="ds-btn ds-btn--secondary">
    <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
      <circle cx="4" cy="16" r="2" fill="currentColor" />
      <path d="M2 9a9 9 0 0 1 9 9M2 3a15 15 0 0 1 15 15" stroke="currentColor" stroke-width="2" fill="none"/>
    </svg>
    {m.follow}
  </summary>
  <div class="ds-card">
    <p>{m.hint}</p>
    <div class="links">
      <a bind:this={rss} href={base + '/history.rss'} data-sveltekit-reload>{m.rss}</a>
      <a href={base + '/history.atom'} data-sveltekit-reload>{m.atom}</a>
    </div>
    <button class="ds-btn ds-btn--secondary" onclick={copy} aria-live="polite">{copied ? m.copied : m.copy}</button>
    {#if manual}
      <input readonly aria-label={m.manual} value={manual} onfocus={e => e.currentTarget.select()} />
    {/if}
  </div>
</details>

<style>
  details { position:relative; }
  summary, button, a { min-height:44px; }
  summary::-webkit-details-marker { display:none; }
  summary { white-space:nowrap; }
  .ds-card {
    position:absolute; right:0; top:calc(100% + var(--space-sm));
    width:min(290px, 90vw); padding:var(--space-lg); box-shadow:var(--shadow);
  }
  p { margin:0; font-size:.93rem; }
  .links { display:flex; gap:var(--space-xl); margin-block:var(--space-xs); }
  a { display:inline-flex; align-items:center; color:var(--color-text); font-weight:600; }
  input { margin-top:var(--space-sm); padding:var(--space-sm); width:100%; }
</style>
