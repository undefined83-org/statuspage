<script lang="ts">
  /**
   * The `icon` macro from `_macros.html`, ported path-for-path.
   *
   * The macro existed so a fragment rendered for an SSE swap painted
   * byte-identically to first paint. That reason survives the migration: the
   * same component renders the first load and every live update, so there is
   * one source for these glyphs rather than two that can drift.
   */
  type Name =
    | 'check_circle'
    | 'alert'
    | 'wrench'
    | 'chevron'
    | 'bell'
    | 'close'
    | 'history'
    | 'calendar'
    | 'activity'
    | 'check';

  let {
    name,
    size = 18,
    stroke = 'currentColor',
  }: { name: Name; size?: number; stroke?: string } = $props();
</script>

<svg
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill="none"
  {stroke}
  stroke-width="2"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  {#if name === 'check_circle'}
    <circle cx="12" cy="12" r="10" /><path d="m8 12 2.5 2.5L16 9" />
  {:else if name === 'alert'}
    <path d="M10.3 3.6 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.6a2 2 0 0 0-3.4 0Z" />
    <path d="M12 9v4" /><path d="M12 17h.01" />
  {:else if name === 'wrench'}
    <path d="M14.7 6.3a4 4 0 0 0-5.4 5.2L3 18l3 3 6.5-6.3a4 4 0 0 0 5.2-5.4l-2.6 2.6-2.1-.5-.5-2.1 2.7-2.6Z" />
  {:else if name === 'chevron'}
    <path d="m6 9 6 6 6-6" />
  {:else if name === 'bell'}
    <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" /><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
  {:else if name === 'close'}
    <path d="M18 6 6 18M6 6l12 12" />
  {:else if name === 'history'}
    <path d="M3 3v5h5" /><path d="M3.05 13A9 9 0 1 0 6 5.3L3 8" /><path d="M12 7v5l4 2" />
  {:else if name === 'calendar'}
    <rect x="3" y="4" width="18" height="18" rx="2" /><path d="M16 2v4M8 2v4M3 10h18" />
  {:else if name === 'check'}
    <path d="M20 6 9 17l-5-5" />
  {:else if name === 'activity'}
    <path d="M22 12h-4l-3 9L9 3l-3 9H2" />
  {/if}
</svg>
