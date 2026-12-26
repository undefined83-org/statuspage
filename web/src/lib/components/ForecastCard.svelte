<script lang="ts">
  type Count={total:number;monthly:number;weeks:number[]};
  let {count,everything}:{count:Count;everything:Count}=$props();
  const max=$derived(Math.max(1,...everything.weeks,...count.weeks));
</script>
<div class="ds-card sub-forecast">
  <div><div class="sub-number">≈{count.monthly}</div><strong>emails a month</strong><p class="sub-fine">{count.total} in the last 90 days</p></div>
  <div class="sub-chart" aria-label="Emails by week over the last 90 days">
    {#each count.weeks as value,i}<div class="sub-bar-slot"><span>{value}</span><div class="sub-bar-bg" style:height="{everything.weeks[i]/max*150}px"></div><div class="sub-bar" style:height="{value/max*150}px"></div></div>{/each}
    <div class="sub-chart-label"><span>13 weeks ago</span><span>This week</span></div>
  </div>
  <div class="sub-chart-key"><span>■ Your picks</span><span>□ Everything</span></div>
</div>
