import { calendarDate, clockTime } from '@status-page/core/dates';
import { agg,sla,allowed,verdict,fmtSla,pctHome,cellKind,daysIn,addM,diffM,fmtMonth,fmtDate,fmtDay,dur,MONTHS,TARGETS,type Sla,type HistoryDay } from '@status-page/core/uptime';
import type { HistoryData,HistoryComponent,HistoryGroup,UptimeState } from './uptime';
// Server-only renderer preserves the reviewed Year lens markup. All data text
// is escaped; the only raw strings are markup and numeric chart coordinates.
export function renderUptime(D:HistoryData,st:UptimeState,now:Date,base:string,
 INCIDENTS:{id:string;date:string;title:string;component_ids:string[]}[]) {
 const TODAY = calendarDate(now, 'UTC');
 const CUR_MONTH = TODAY.slice(0, 7);
 const clock = clockTime(now, 'UTC');
 const isCurYear=(y:string)=>y===TODAY.slice(0,4);
 const yearSpanLabel=(D:HistoryData,id:string,y:string)=>{const c=D.byId.get(id)!;const from=c.since.slice(0,10)>`${y}-01-01`?c.since.slice(0,10):`${y}-01-01`;return `${fmtDay(from)} – ${isCurYear(y)?`${fmtDay(TODAY)}, ${clock} UTC`:'Dec 31'}`;};
 function monthCell(D:HistoryData,id:string,ym:string){const days=D.month(id,ym),s=agg(days),live=days.length-s.futureDays-s.beforeDays;return {s,kind:s.beforeDays===days.length?'before':s.checks?cellKind(s.ourPct):'none',fill:live?(s.measuredDays+s.unknownDays*.5)/live:0};}
const STATUS_LABEL: Record<string,string> = { operational: "Operational", degraded: "Degraded Performance", partial_outage: "Partial Outage", major_outage: "Major Outage", unknown: "No data" };
const STATUS_COLOR: Record<string,string> = { operational: "var(--color-success)", degraded: "var(--color-warning)", partial_outage: "var(--status-partial)", major_outage: "var(--color-danger)", unknown: "var(--color-text-subtle)" };
const esc = (s: unknown) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" } as Record<string,string>)[c]);
function readout(D: HistoryData, sel: UptimeState["sel"]) {
  if (!sel) return `<div class="ub2-readout muted">Select a day to see what was recorded.</div>`;
  const d = D.day(sel.id, sel.date), c = D.byId.get(sel.id)!;
  let text = d.kind === "before" ? "Not monitored yet" : !d.measured ? "No data recorded" : d.status === "unknown" ? "Not enough data" : d.status === "operational" ? "No downtime recorded" : `${STATUS_LABEL[d.status]} recorded`;
  if (d.min.major) text += ` · ${dur(d.min.major)} major`;
  if (d.min.partial) text += ` · ${dur(d.min.partial)} partial`;
  if (d.min.degraded) text += ` · ${dur(d.min.degraded)} degraded`;
  if (d.min.maint) text += ` · Maintenance ${dur(d.min.maint)}`;
  const inc = INCIDENTS.filter((i) => i.date === sel.date && i.component_ids.includes(sel.id));
  return `<div class="ub2-readout" aria-live="polite"><span class="ub-tip-dot" style="background:${d.kind === "before" ? "transparent" : STATUS_COLOR[d.status]}"></span> <strong>${esc(c.name)}</strong> <span>${fmtDate(sel.date)}</span> <span class="ub2-rt">${text}</span>${inc.map((i) => ` <a class="incident-more" href="${base}/incidents/${i.id}">${esc(i.title)} →</a>`).join("")}</div>`;
}
const dayBtn = (c: HistoryComponent, d: HistoryDay, sel: UptimeState["sel"]) => `<button type="button" class="ub ub2-d${d.kind === "before" ? " hatch" : ""}" data-act="day" data-id="${c.id}" data-date="${d.date}" data-kind="${d.kind}" data-status="${d.status}" data-measured="${d.measured ? "some" : "none"}" aria-pressed="${sel?.id === c.id && sel?.date === d.date}" aria-label="${esc(c.name)}, ${fmtDate(d.date)}"${d.kind === "future" ? " disabled" : ""}></button>`;

function filterSelect(D: HistoryData, filter: string) {
  if (D.comps.length === 1) return `<span class="ub2-only">${esc(D.comps[0].name)} is the only monitored service</span>`;
  return `<label class="ub2-filter"><span>Show</span> <select data-act="filter"><option value="all"${filter === "all" ? " selected" : ""}>All services (${D.comps.length})</option>${D.groups.map((g) => `<optgroup label="${esc(g.name)}">${g.comps.length > 1 ? `<option value="g:${g.key}"${filter === "g:" + g.key ? " selected" : ""}>All of ${esc(g.name)}</option>` : ""}${g.comps.map((c) => `<option value="${c.id}"${filter === c.id ? " selected" : ""}>${esc(c.name)}</option>`).join("")}</optgroup>`).join("")}</select></label>`;
}
const visibleGroups = (D: HistoryData, filter: string) => D.groups.map((g) => ({ ...g, comps: g.comps.filter((c) => filter === "all" || filter === c.id || filter === "g:" + g.key) })).filter((g) => g.comps.length);
function targetSeg(target: number, label = "SLA target") {
  return `<div class="seg-wrap"><span class="seg-label">${label}</span><div class="seg" role="radiogroup" aria-label="${label}">${TARGETS.map((t) => `<button type="button" role="radio" class="seg-b" data-act="target" data-t="${t}" aria-checked="${t === target}">${t}%</button>`).join("")}</div></div>`;
}
const wallLegend = `<span class="ub2-legend" aria-hidden="true"><span><i class="c ok"></i>≥ 99.5%</span><span><i class="c warn"></i>≥ 98%</span><span><i class="c partial"></i>≥ 95%</span><span><i class="c major"></i>&lt; 95%</span><span><i class="c none"></i>No data</span><span><i class="c hatch"></i>Not monitored yet</span></span>`;
const METHOD = `<details class="cx-method"><summary>How these figures are counted</summary><p><b>Month squares and day squares</b> use the home page's measure: operational checks ÷ recorded checks, so degraded time lowers them.</p><p><b>Yearly SLA uptime</b> counts major-outage time in full and partial-outage time at 30%; degraded performance and maintenance are not downtime. It is taken over the minutes that were actually observed: days and months with no data are hollow, left out, and never counted as up. Where part of a year was not observed, the share that was is shown next to the figure.</p><p>Figures are cut off, never rounded up, and carry only as many decimals as one minute of downtime can move: three for a full year, fewer for short periods. Periods under a week are not judged against a target. Times in UTC.</p></details>`;

// month card (alt-b's day-by-day view), reused by designs that drill into a month for many rows
function monthCard(D: HistoryData, st: UptimeState, groups: HistoryGroup[]) {
  const ym = st.month, idx = D.months.indexOf(ym), single = groups.reduce((a, g) => a + g.comps.length, 0) === 1;
  const nd = D.month(D.comps[0].id, ym).length;
  const later = D.comps.filter((c) => diffM(c.since.slice(0, 7), ym) < 0).length;
  const sub = ym === CUR_MONTH ? `So far · through ${fmtDate(TODAY)}, ${clock} UTC` : idx === 0 ? "Earliest month with data" : "Day by day";
  let rows = "";
  for (const g of groups) {
    const cs = g.comps.filter((c) => diffM(c.since.slice(0, 7), ym) >= 0);
    if (!cs.length) continue;
    if (!single) rows += `<div class="ub2-group">${esc(g.name)}</div>`;
    for (const c of cs) {
      const days = D.month(c.id, ym), s = agg(days);
      rows += `<div class="ub2-drow"><span class="ub2-name" title="${esc(c.name)}">${esc(c.name)}</span> <div class="ub2-dcells" style="--d:${days.length}">${days.map((d) => dayBtn(c, d, st.sel)).join("")}</div> <span class="ub2-pct">${s.checks ? pctHome(s.ourPct) : "No data"}</span></div>`;
    }
  }
  return `<section class="ds-card ub2-month" id="month-card"><header class="ub2-mh"><button type="button" class="uh-btn" data-act="mstep" data-k="-1" aria-label="Previous month"${idx <= 0 ? " disabled" : ""}><span>‹</span></button> <div class="ub2-mt"><h2>${fmtMonth(ym)}</h2> <span>${sub}</span></div> <button type="button" class="uh-btn" data-act="mstep" data-k="1" aria-label="Next month"${idx >= D.months.length - 1 ? " disabled" : ""}><span>›</span></button></header> ${readout(D, st.sel)} <div class="ub2-days${single ? " single" : ""}"><div class="ub2-drow ub2-dhead" aria-hidden="true"><span class="ub2-name"></span> <div class="ub2-dcells" style="--d:${nd}">${Array.from({ length: nd }, (_, i) => `<span class="ub2-dn">${i === 0 || (i + 1) % 5 === 0 ? i + 1 : ""}</span>`).join("")}</div> <span class="ub2-pct"></span></div> ${rows}${later && !single ? `<p class="ub2-later">${later} service${later === 1 ? " was" : "s were"} added after ${fmtMonth(ym)} and ${later === 1 ? "has" : "have"} no history for it.</p>` : ""}</div><p class="ub2-foot">Uptime here is the home page's measure: operational checks ÷ recorded checks. Days and months without data are hollow and are never counted as up.</p></section>`;
}
const yc = new Map<string,Sla>();
function yr(D: HistoryData, id: string, y: string): Sla { const k = `${id}|${y}`; let r = yc.get(k); if (!r) { r = sla(D.yearDays(id, y)); yc.set(k, r); } return r; }
const notYet = (c: HistoryComponent, y: string) => `${y}-12-31` < c.since.slice(0,10);

function gauge(D: HistoryData, c: HistoryComponent, y: string) {
  const sel = st.focus === c.id;
  if (notYet(c, y)) return `<span class="c2-g none"><span class="c2-gt"><span class="na-t">Not monitored in ${y}</span></span></span>`;
  const r = yr(D, c.id, y), v = verdict(r, st.target);
  if (r.pct === null) return `<button type="button" class="c2-g none${sel ? " sel" : ""}" data-act="focus" data-id="${c.id}"><span class="c2-gt"><span class="na-t">No data</span></span></button>`;
  const a = allowed(r, st.target), used = a ? r.down / a : r.down ? Infinity : 0, w = Math.min(100, used * 100);
  const right = v === null ? `<span class="na-t">too short to judge</span>` : `${dur(r.down)} <span class="c2-of">of ${dur(a)}</span>`;
  const cov = r.coverage < 0.995 ? `<i class="cov" title="Measured ${(Math.floor(r.coverage * 1000) / 10).toFixed(1)}% of the time"></i>` : "";
  return `<button type="button" class="c2-g ${v ?? "na"}${sel ? " sel" : ""}" data-act="focus" data-id="${c.id}" aria-pressed="${sel}" aria-label="${esc(c.name)}, ${y}: ${fmtSla(r)} SLA uptime, ${dur(r.down)} downtime of ${dur(a)} allowed at ${st.target}%"><span class="c2-gt"><b class="${v === "met" ? "ok-t" : v === "missed" ? "bad-t" : ""}">${fmtSla(r)}${cov}</b><span class="c2-gu">${right}</span></span><span class="c2-bar"><i style="width:${w.toFixed(1)}%"></i></span></button>`;
}

function yearTabs(D: HistoryData, groups: HistoryGroup[]) {
  const all = groups.flatMap((g) => g.comps);
  return `<div class="c2-tabs" role="tablist" aria-label="Year">${D.years.map((y) => {
    let m = 0, n = 0; for (const c of all) { if (notYet(c, y)) continue; const v = verdict(yr(D, c.id, y), st.target); if (v) { n++; if (v === "met") m++; } }
    const on = y === st.year;
    return `<button type="button" role="tab" class="c2-tab${on ? " on" : ""}" data-act="year" data-y="${y}" aria-selected="${on}"><span class="c2-ty">${y}${isCurYear(y) ? " <small>so far</small>" : ""}</span><span class="c2-ts">${n ? `<b class="${m === n ? "ok-t" : "bad-t"}">${m} of ${n}</b> within ${st.target}%` : "nothing to judge"}</span></button>`;
  }).join("")}</div>`;
}

function headline(D: HistoryData, groups: HistoryGroup[]) {
  const y = st.year, all = groups.flatMap((g) => g.comps).filter((c) => !notYet(c, y));
  const rs = all.map((c) => ({ c, r: yr(D, c.id, y) })).filter((x) => verdict(x.r, st.target));
  if (!rs.length) return `<p class="c2-head">No service has enough data in ${y} to judge.</p>`;
  const miss = rs.filter((x) => x.r.pct! < st.target);
  const top = rs.map((x) => ({ ...x, u: x.r.down / allowed(x.r, st.target) })).sort((a, b) => b.u - a.u)[0];
  return `<p class="c2-head"><b>${y}${isCurYear(y) ? " so far" : ""}</b> at a <b>${st.target}%</b> target: ${miss.length ? `<span class="bad-t">${miss.length} of ${rs.length}</span> service${rs.length === 1 ? "" : "s"} went over the downtime allowance` : `<span class="ok-t">all ${rs.length}</span> service${rs.length === 1 ? "" : "s"} stayed within the downtime allowance`}. Most used: <b>${esc(top.c.name)}</b>, ${Math.round(top.u * 100)}% (${dur(top.r.down)} of ${dur(allowed(top.r, st.target))}).</p>`;
}

function wall(D: HistoryData, groups: HistoryGroup[]) {
  const single = groups.reduce((a, g) => a + g.comps.length, 0) === 1;
  const spans: {y:string;from:number;n:number}[] = []; D.months.forEach((m, i) => { const y = m.slice(0, 4); if (spans.at(-1)?.y === y) spans.at(-1)!.n++; else spans.push({ y, from: i, n: 1 }); });
  const idx = D.months.indexOf(st.month);
  let rows = "";
  for (const g of groups) {
    if (!single) rows += `<div class="ub2-group">${esc(g.name)}</div>`;
    for (const c of g.comps) {
      const cells = D.months.map((m, i) => { const mc = monthCell(D, c.id, m); return `<button type="button" class="ub2-m ${mc.kind}${mc.kind === "before" ? " hatch" : ""}${i === idx && mc.kind !== "before" ? " sel" : ""}${m.slice(0, 4) === st.year ? "" : " dim"}" style="--fill:${Math.round(mc.fill * 100)}%" data-act="month" data-m="${m}" data-id="${c.id}" aria-label="${esc(c.name)}, ${fmtMonth(m)}: ${mc.kind === "before" ? "not monitored yet" : mc.s.checks ? pctHome(mc.s.ourPct) + " uptime" : "no data"}"></button>`; }).join("");
      rows += `<div class="ub2-row c2-row"><span class="ub2-name" title="${esc(c.name)}">${esc(c.name)}</span> <div class="ub2-cells">${cells}</div> ${gauge(D, c, st.year)}</div>`;
    }
  }
  return `<div class="ds-card ub2-wall c2-wall${single ? " single" : ""}" style="--n:${D.months.length}">
    <div class="ub2-row c2-row ub2-years" aria-hidden="true"><span class="ub2-name"></span> <div class="ub2-cells">${spans.map((s) => `<span class="ub2-year${s.y === st.year ? " on" : ""}" style="grid-column:${s.from + 1} / span ${s.n}">${s.n >= 3 ? s.y : s.y.slice(2)}</span>`).join("")}</div> <span class="c2-gh">${st.year}${isCurYear(st.year) ? " so far" : ""} · allowance used</span></div>
    ${rows}
    <div class="ub2-row c2-row ub2-axis" aria-hidden="true"><span class="ub2-name"></span> <div class="ub2-cells"><span class="ub2-caret" style="grid-column:${idx + 1}">▲</span></div> <span class="ub2-pct">${fmtMonth(st.month, true)}</span></div>
  </div>`;
}

function burn(D: HistoryData) {
  let id = st.focus; if (!D.byId.get(id)) id = D.comps[0].id;
  const c = D.byId.get(id)!, y = st.year;
  if (notYet(c, y)) return `<section class="ds-card c2-burn" id="burn-card"><div class="c2-bh"><div><h2>${esc(c.name)} · ${y}</h2><span class="c2-bsub">Not monitored in ${y}; monitoring began ${fmtDate(c.since)}.</span></div></div></section>`;
  const r = yr(D, id, y), a = allowed(r, st.target), v = verdict(r, st.target);
  const yearNum = Number(y);
  const ndays = yearNum % 4 === 0 && (yearNum % 100 !== 0 || yearNum % 400 === 0) ? 366 : 365;
  const days = D.yearDays(id, y);
  let cum = 0; let over: string|null = null; const pts: [number,number][] = []; const holes: number[] = [];
  days.forEach((d, i) => {
    if (d.kind !== "day") return;
    if (!d.observed.length) holes.push(i);
    cum += d.min.major + 0.3 * d.min.partial;
    if (over === null && v && cum > a + 1e-9) over = d.date;
    pts.push([i + 1, cum]);
  });
  const first = Math.max(0,days.findIndex((d) => d.kind === "day"));
  const top = Math.max(a * 1.25, cum * 1.08, 1), X = (i: number) => (i / ndays) * 1000, Y = (m: number) => 150 - (m / top) * 140;
  let path = `M${X(first).toFixed(1)},150`; let last = 150;
  for (const [i, m] of pts) { const yy = Y(m); path += `V${last.toFixed(1)}H${X(i).toFixed(1)}V${yy.toFixed(1)}`; last = yy; }
  const holeRects = holes.map((i) => `<rect x="${X(i).toFixed(1)}" y="0" width="${(1000 / ndays).toFixed(2)}" height="150" class="hole"/>`).join("");
  const mStarts = Array.from({ length: 12 }, (_, m) => days.findIndex((d) => d.date.slice(5, 7) === String(m + 1).padStart(2, "0")));
  const mdown = Array.from({ length: 12 }, (_, m) => { const ym = `${y}-${String(m + 1).padStart(2, "0")}`; if (diffM(ym, CUR_MONTH) < 0) return { ym, k: "future" }; const s = sla(D.month(id, ym)); const mc = monthCell(D, id, ym); return { ym, k: mc.kind, s }; });
  const maxDown = Math.max(1, ...mdown.map((x) => x.s?.down ?? 0));
  const bars = mdown.map((x, m) => {
    const l = MONTHS[m].slice(0, 3);
    if (x.k === "future" || x.k === "before") return `<span class="c2-mb ${x.k}"><span class="c2-mbv"></span><span class="c2-mbl">${l}</span></span>`;
    const hpx = x.s!.pct === null ? 0 : Math.max(x.s!.down ? 2 : 0, Math.round((x.s!.down / maxDown) * 34));
    return `<button type="button" class="c2-mb k-${x.k}${x.ym === st.month ? " sel" : ""}" data-act="month" data-m="${x.ym}" data-id="${id}" aria-label="${fmtMonth(x.ym)}: ${x.s!.pct === null ? "no data" : `${dur(x.s!.down)} downtime counted, ${fmtSla(x.s!)}`}"><span class="c2-mbv">${x.s!.pct === null ? `<i class="c2-hollow"></i>` : `<i style="height:${hpx}px"></i>`}</span><span class="c2-mbn">${x.s!.pct === null ? "—" : x.s!.down ? dur(x.s!.down) : "0"}</span><span class="c2-mbl">${l}</span></button>`;
  }).join("");
  const status = v === null ? "Too little data to judge against a target." : v === "met" ? `Within the allowance with <b>${dur(a - r.down)}</b> to spare.` : `Allowance used up on <b>${fmtDate(over!)}</b>; ended <b>${dur(r.down - a)}</b> over.`;
  return `<section class="ds-card c2-burn" id="burn-card"><div class="c2-bh"><div><h2>${esc(c.name)} · ${y}${isCurYear(y) ? " so far" : ""}</h2><span class="c2-bsub">${yearSpanLabel(D, id, y)} · downtime counted against a ${st.target}% target</span></div><div class="c2-bnum"><span class="${v === "met" ? "ok-t" : v === "missed" ? "bad-t" : ""}">${fmtSla(r)}</span><small>SLA uptime</small></div></div>
    <div class="c2-kpis"><div><b>${dur(r.down)}</b><span>downtime counted</span></div><div><b>${dur(a)}</b><span>allowed at ${st.target}%${isCurYear(y) ? " so far" : ""}</span></div><div><b>${r.coverage < 0.995 ? `${(Math.floor(r.coverage * 1000) / 10).toFixed(1)}%` : "All"}</b><span>of the period measured</span></div></div>
    <p class="c2-status">${status}</p>
    <div class="c2-chart"><div class="c2-allow" style="top:${Y(a).toFixed(1)}px"><span>Allowance ${dur(a)}</span></div>
      <svg viewBox="0 0 1000 150" preserveAspectRatio="none" width="100%" height="150" aria-hidden="true">${holeRects}${mStarts.map((s, m) => (m && s >= 0 ? `<line x1="${X(s).toFixed(1)}" x2="${X(s).toFixed(1)}" y1="0" y2="150" class="grid"/>` : "")).join("")}<line x1="0" x2="1000" y1="${Y(a).toFixed(1)}" y2="${Y(a).toFixed(1)}" class="allow"/><path d="${path}" class="used${v === "missed" ? " over" : ""}"/></svg></div>
    <div class="c2-mbars">${bars}</div>
    <p class="ub2-foot">Cumulative downtime counted through the year (major outage in full, partial outage at 30%). Shaded bands are days without full data; they add nothing and are not counted as up. Bars show each month's share; select one to open it day by day.</p></section>`;
}

function body(D: HistoryData) {
  const groups = visibleGroups(D, st.filter);
  return `<section class="ub2"><h1 class="uh-title">Uptime history</h1> <p class="uh-sub">Every service, every month since monitoring began. Pick a year to read it as an SLA: how much of that year's downtime allowance each service used. Times in UTC.</p>
  <div class="ub2-tools">${filterSelect(D, st.filter)} ${targetSeg(st.target)}</div>
  ${yearTabs(D, groups)}
  ${headline(D, groups)}
  <div class="c2-legendrow">${wallLegend}<span class="ub2-legend"><span><i class="c2-key ok"></i>within allowance</span><span><i class="c2-key bad"></i>over</span><span><i class="cov"></i> part of the year without data</span></span></div>
  ${wall(D, groups)}
  ${burn(D)}
  ${monthCard(D, st, groups)}
  ${METHOD}</section>`;
}


 function href(changes:Record<string,string>,hash='') {
  const q=new URLSearchParams({year:st.year,target:String(st.target),service:st.filter,month:st.month,selected:st.focus});
  if(st.sel)q.set('day',st.sel.date);
  for(const [k,v] of Object.entries(changes)){if(v)q.set(k,v);else q.delete(k);}
  return esc(`${base}/uptime?${q}${hash}`);
 }
 if(!D.comps.length)return '<section class="ub2"><h1 class="uh-title">Uptime history</h1><p class="uh-sub">No services are monitored yet. Times in UTC.</p>'+METHOD+'</section>';
 return body(D).replace(/<button([^>]*)>([\s\S]*?)<\/button>/g,(_match,attrs:string,content:string)=>{
  if(/ disabled/.test(attrs))return `<button${attrs}>${content}</button>`;
  const get=(name:string)=>attrs.match(new RegExp(`data-${name}="([^" ]*)"`))?.[1]??'';
  const act=get('act');let q:Record<string,string>={},hash='';
  if(act==='target')q={target:get('t')};
  if(act==='year'){const y=get('y'),cand=y+'-'+st.month.slice(5);q={year:y,month:D.months.includes(cand)?cand:D.months.filter(m=>m.startsWith(y)).at(-1)!,day:''};}
  if(act==='focus'){q={selected:get('id')};hash='#burn-card';}
  if(act==='month'){q={month:get('m'),year:get('m').slice(0,4),selected:get('id'),day:''};hash='#month-card';}
  if(act==='mstep'){const m=D.months[D.months.indexOf(st.month)+Number(get('k'))];q={month:m,year:m.slice(0,4),day:''};hash='#month-card';}
  if(act==='day'){q={selected:get('id'),day:get('date')};hash='#month-card';}
  return `<a${attrs.replace(/ type="button"/g,'')} href="${href(q,hash)}">${content}</a>`;
 }).replace(/<label class="ub2-filter">([\s\S]*?)<\/label>/,(_m,label:string)=>`<form class="uptime-filter" method="GET" action="${base}/uptime"><input type="hidden" name="year" value="${st.year}"><input type="hidden" name="target" value="${st.target}"><input type="hidden" name="month" value="${st.month}"><label class="ub2-filter">${label.replace('<select data-act="filter">','<select name="service">')}</label><button class="uh-btn filter-apply" type="submit">Show</button></form>`);
}
