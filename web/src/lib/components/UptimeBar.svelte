<script lang="ts">
  import type { ComponentView, DayView } from '$lib/contract/contract';
  import { dayTip } from '$lib/daily';

  /**
   * The design's 90-day bar (components.jsx UptimeBar): one bar per UTC day the
   * server sent, hover tooltip with the date and what was recorded, then
   * "90 days ago · XX% uptime · Today". A day nobody measured is hollow, never
   * green — the colour comes from the server's day status, nothing here
   * decides one.
   */
  let { component }: { component: ComponentView } = $props();

  let tip = $state<{ i: number; x: number } | null>(null);
  let bars: HTMLDivElement | undefined = $state();

  function show(i: number, el: HTMLElement) {
    if (!bars) return;
    tip = { i, x: el.getBoundingClientRect().left - bars.getBoundingClientRect().left + el.offsetWidth / 2 };
  }
  const tipFor = (d: DayView) => dayTip(d);
</script>

<div class="uptime" id="uptime-{component.id}">
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="uptime-bars"
    bind:this={bars}
    onmouseleave={() => (tip = null)}
    role="img"
    aria-label="{component.name}: daily status for the last {component.days.length} days{component.uptime ? `, ${component.uptime.pct}% uptime` : ''}"
  >
    {#each component.days as day, i (day.date)}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <span
        class="ub"
        data-status={day.status}
        data-measured={day.measured === null ? 'none' : 'some'}
        data-maintenance={day.maintenance_seconds > 0 ? 'some' : 'none'}
        onmouseenter={(e) => show(i, e.currentTarget)}
      ></span>
    {/each}
    {#if tip && component.days[tip.i]}
      {@const t = tipFor(component.days[tip.i])}
      <div class="ub-tip" style="left: {tip.x}px">
        <div class="ub-tip-date">{t.date}</div>
        <div class="ub-tip-row"><span class="ub-tip-dot" style="background: {t.color}"></span>{t.text}</div>
        {#if t.maintenance}<div class="ub-tip-row">{t.maintenance}</div>{/if}
      </div>
    {/if}
  </div>
  <div class="uptime-legend">
    <span>{component.days.length} days ago</span>
    <span class="uptime-pct" title="Share of recorded checks in the last {component.uptime?.window_days ?? 90} days that were operational">
      {component.uptime ? `${component.uptime.pct}% uptime` : 'No data yet'}
    </span>
    <span>Today</span>
  </div>
</div>
