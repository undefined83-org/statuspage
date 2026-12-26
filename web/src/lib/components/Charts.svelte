<script lang="ts">
  import { scale, type PublicMetric } from '../public-metric';
  import m from '../../../messages/metrics.json';

  let { charts }: { charts: PublicMetric[] } = $props();
  const timestamp = new Intl.DateTimeFormat('en', { timeZone: 'UTC', hourCycle: 'h23',
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  function formatter(chart: PublicMetric) {
    const number = new Intl.NumberFormat('en', {
      minimumFractionDigits: chart.decimal_places, maximumFractionDigits: chart.decimal_places,
    });
    return (value: number) => number.format(value) + chart.suffix;
  }
</script>

{#if charts.length}
  <section class="section" aria-labelledby="metrics-heading">
    <div class="section-head"><h2 class="section-title" id="metrics-heading">{m.title}</h2></div>
    <div class="charts">
      {#each charts as chart}
        {@const latest = chart.samples.at(-1)}
        {@const format = formatter(chart)}
        {@const height = scale(chart)}
        <article class="ds-card">
          <h3>{chart.name}</h3>
          {#if latest}
            <div class="reading"><strong>{format(latest.value)}</strong>
              <time datetime={latest.at}>{timestamp.format(new Date(latest.at))} {m.zone}</time>
            </div>
            <svg viewBox="0 0 480 110" preserveAspectRatio="none" role="img" aria-label={chart.name + ', ' + m.unit + ', ' + m.period}>
              {#each chart.samples as point}
                {@const h = height(point.value)}
                <rect x={4 + (23 - point.hour) * 20} y={105 - Math.max(2, h)} width="13" height={Math.max(2, h)} rx="2">
                  <title>{timestamp.format(new Date(point.at))} {m.zone} · {format(point.value)}</title>
                </rect>
              {/each}
            </svg>
            <div class="axis"><span>{m.start}</span><span>{m.end}</span></div>
            <details>
              <summary>{m.details}</summary>
              <table>
                <caption>{m.unit}</caption>
                <thead><tr><th>{m.time}</th><th>{m.value}</th></tr></thead>
                <tbody>{#each chart.samples as point}
                  <tr><td>{timestamp.format(new Date(point.at))}</td><td>{format(point.value)}</td></tr>
                {/each}</tbody>
              </table>
            </details>
          {:else}
            <p>{m.empty}</p>
          {/if}
        </article>
      {/each}
    </div>
  </section>
{/if}

<style>
  .charts { display:grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 320px), 1fr)); gap:var(--space-lg); align-items:start; }
  article { overflow-wrap:anywhere; padding:var(--space-lg); min-width:0 }
  h3 { margin:0; font-size:1rem }
  .reading, .axis { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:baseline; gap:var(--space-xs);
    color:var(--color-text-muted); font-size:.82rem }
  .reading { margin:var(--space-sm) 0 }
  strong { font-size:1.6rem; color:var(--color-text); letter-spacing:-.03em }
  svg { width:100%; height:100px; border-bottom:1px solid var(--color-border); fill:var(--color-accent) }
  .axis { margin-top:var(--space-xs) }
  summary { cursor:pointer; min-height:44px; line-height:44px; font-weight:600; font-size:.9rem }
  table { width:100%; text-align:left; font-variant-numeric:tabular-nums; font-size:.9rem }
  td, th, caption { padding:var(--space-xs); text-align:left }
  td:last-child, th:last-child { text-align:right }
</style>
