<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { Shell } from '$lib/shell';
  import Feeds from './Feeds.svelte';
  import Icon from './Icon.svelte';
  import SubscribeModal from './SubscribeModal.svelte';

  /**
   * The approved design's header and footer (OpenDesign `status-page`,
   * statuspage.jsx), shared by every public screen so the incident, maintenance
   * and history pages sit inside the same page as the status view.
   */
  let {
    shell,
    current = 'current',
    children,
    subscribeLabel='Subscribe',
  }: { shell: Shell; current?: 'current' | 'incidents' | 'uptime' | 'none'; children: Snippet;subscribeLabel?:string } = $props();

  let subscribing = $state(false);
  function openSubscribe(event:MouseEvent){if(shell.subscriptions){event.preventDefault();subscribing=true;}}
  const initial = $derived(shell.name.trim().charAt(0).toUpperCase() || 'S');
  const at = (hash: string) => `${shell.home}${hash}`;
</script>

<svelte:head>
  <link rel="alternate" type="application/rss+xml" title={`${shell.name} Status RSS`} href={`${shell.base}/history.rss`} />
  <link rel="alternate" type="application/atom+xml" title={`${shell.name} Status Atom`} href={`${shell.base}/history.atom`} />
</svelte:head>

<a class="skip-link" href="#main-content">Skip to content</a>
<div
  class="page"
  style="--color-accent: {shell.brand}"
  data-dark={shell.dark === null ? undefined : String(shell.dark)}
>
  <header class="site-header">
    <div class="wrap header-inner">
      <a class="brand" href={shell.home}>
        <span class="brand-mark" style="background: var(--color-accent)">{initial}</span>
        <span class="brand-text">
          <span class="brand-name">{shell.name}</span>
          <span class="brand-sub">Status</span>
        </span>
      </a>
      <nav class="header-nav" aria-label="Status page">
        <a href={shell.home} class="nav-link" class:active={current === 'current'} aria-current={current === 'current' ? 'page' : undefined}>Current</a>
        <a href={at('#incidents')} class="nav-link" class:active={current === 'incidents'} aria-current={current === 'incidents' ? 'page' : undefined}>Incidents</a>
        <a href={`${shell.base}/uptime`} class="nav-link" class:active={current === 'uptime'} aria-current={current === 'uptime' ? 'page' : undefined}>Uptime</a>
        {#if shell.subscribe}
          <a href={`${shell.base}/subscribe?mode=sheet`} class="ds-btn ds-btn--primary subscribe-btn" style="background: var(--color-accent)" onclick={openSubscribe}>
            <Icon name="bell" size={15} stroke="#fff" /> {subscribeLabel}
          </a>
        {/if}
      </nav>
      {#if shell.subscribe}
        <a href={`${shell.base}/subscribe?mode=sheet`} class="ds-btn ds-btn--primary subscribe-icon" style="background: var(--color-accent)" aria-label="Subscribe" onclick={openSubscribe}>
          <Icon name="bell" size={16} stroke="#fff" />
        </a>
      {:else}
        <Feeds base={shell.base} />
      {/if}
    </div>
  </header>

  <main class="wrap main" id="main-content">
    {@render children()}
  </main>

  <footer class="site-footer">
    <div class="wrap footer-inner">
      <span>{shell.name} Status</span>
      <span class="footer-spacer"></span>
      {#if shell.subscribe}
        <a class="ds-btn ds-btn--ghost footer-sub" href={`${shell.base}/subscribe?manage=1`}>Manage emails</a>
      {/if}
    </div>
  </footer>

  {#if subscribing && shell.subscriptions}
    <SubscribeModal slug={shell.slug} context={shell.subscriptions} onclose={() => (subscribing = false)} />
  {/if}
</div>
