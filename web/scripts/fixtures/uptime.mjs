// Synthetic deterministic review data from the approved Year lens mockup.
// ---- shared core: synthetic data generator (ported 1:1 from alt-b), uptime maths, shell ----
export const TODAY = "2026-10-28", NOW_MIN = 9 * 60 + 40, CUR_MONTH = TODAY.slice(0, 7);
const G = (key, name, comps) => ({ key, name, comps: comps.map((c) => ({ ...c, group: key })) });
export const GROUPS = [
  G("infra", "Infra", [
    { id: "gitlab", name: "GitLab", since: "2023-03-14", sinceMin: 680, rates: [0.04, 0.015, 0.007] },
    { id: "registry", name: "Container Registry", since: "2023-03-14", sinceMin: 680, rates: [0.04, 0.015, 0.006] },
    { id: "grafana", name: "Grafana", since: "2023-09-02" },
  ]),
  G("cluster", "Cluster", [
    { id: "cp1", name: "Control Plane 1", since: "2024-05-20" },
    { id: "storage1", name: "Storage 1", since: "2024-05-20" },
    { id: "worker1", name: "Worker 1", since: "2024-05-20" },
    { id: "worker2", name: "Worker 2", since: "2024-05-20" },
  ]),
  G("apps", "Apps", [
    { id: "billing", name: "Billing", since: "2025-01-08" },
    { id: "docs", name: "Docs", since: "2024-02-01" },
    { id: "portal", name: "Customer Portal", since: "2025-06-11" },
  ]),
  G("automations", "Automations", [{ id: "workflows", name: "Workflows", since: "2023-11-15" }]),
  G("ai", "AI", [{ id: "assistant", name: "Assistant", since: "2025-08-04" }]),
  G("deps", "Dependencies", [{ id: "llm-api", name: "Model API", since: "2025-03-01", rates: [0.12, 0.05, 0.02] }]),
  G("edge", "Edge", [
    { id: "edge-dns", name: "DNS A — edge.example.test (prd)", since: "2025-04-22" },
    { id: "edge-tcp", name: "TCP 443 — edge.example.test (prd)", since: "2025-04-22" },
    { id: "edge-tls", name: "TLS cert — edge.example.test (prd)", since: "2025-04-22" },
  ]),
];
export const ONE_GROUPS = [G("infra", "Infra", [GROUPS[0].comps[0]])];
export const INCIDENTS = [
  { date: "2026-08-04", title: "Slow GitLab web requests", comps: ["gitlab"] },
  { date: "2026-08-12", title: "GitLab unavailable after storage failover", comps: ["gitlab", "registry", "worker2", "storage1"] },
  { date: "2026-08-19", title: "Merges and pipelines delayed", comps: ["gitlab", "registry"] },
  { date: "2026-08-27", title: "GitLab sign-in failing", comps: ["gitlab"] },
  { date: "2025-02-08", title: "Monitoring outage: checks not recorded", comps: ["*"] },
  { date: "2026-10-27", title: "GitLab artifact downloads intermittently fail", comps: ["gitlab", "registry"] },
  { date: "2026-10-28", title: "Build and deployment checks are delayed", comps: ["gitlab"] },
  { date: "2023-03-29", title: "GitLab upgrade took longer than planned", comps: ["gitlab"] },
];
const FIXED = {
  "gitlab|2026-08-04": [{ start: 130, dur: 35, status: "degraded" }],
  "gitlab|2026-08-12": [{ start: 800, dur: 160, status: "major_outage" }, { start: 960, dur: 65, status: "partial_outage" }],
  "registry|2026-08-12": [{ start: 800, dur: 175, status: "major_outage" }],
  "worker2|2026-08-12": [{ start: 790, dur: 60, status: "major_outage" }],
  "storage1|2026-08-12": [{ start: 785, dur: 40, status: "partial_outage" }],
  "gitlab|2026-08-19": [{ start: 525, dur: 305, status: "partial_outage" }],
  "registry|2026-08-19": [{ start: 540, dur: 120, status: "degraded" }],
  "gitlab|2026-08-27": [{ start: 1350, dur: 50, status: "major_outage" }],
  "gitlab|2026-10-27": [{ start: 1095, dur: 120, status: "partial_outage" }],
  "registry|2026-10-27": [{ start: 1100, dur: 45, status: "degraded" }],
  "gitlab|2026-10-28": [{ start: 510, dur: 70, status: "degraded", ongoing: true }],
  "gitlab|2023-03-29": [{ start: 1290, dur: 95, status: "major_outage" }],
  "gitlab|2026-10-09": [{ start: 312, dur: 18, status: "degraded" }],
};
const QUIET = new Set(["2026-09"]);
function hash(s) { let t = 2166136261; for (let n = 0; n < s.length; n++) t = Math.imul(t ^ s.charCodeAt(n), 16777619); return t >>> 0; }
function rng(e) { return () => { e = (e + 1831565813) | 0; let t = Math.imul(e ^ (e >>> 15), 1 | e); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const ymd = (y, m, d) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
const daysIn = (ym) => { const [y, m] = ym.split("-").map(Number); return new Date(Date.UTC(y, m, 0)).getUTCDate(); };
const addM = (ym, k) => { const [y, m] = ym.split("-").map(Number); const d = new Date(Date.UTC(y, m - 1 + k, 1)); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`; };
const diffM = (a, b) => { const [y1, m1] = a.split("-").map(Number), [y2, m2] = b.split("-").map(Number); return (y2 - y1) * 12 + (m2 - m1); };
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const fmtMonth = (ym, short = false) => { const [y, m] = ym.split("-").map(Number); return `${short ? MONTHS[m - 1].slice(0, 3) : MONTHS[m - 1]} ${y}`; };
const fmtDate = (d) => { const [y, m, dd] = d.split("-").map(Number); return `${MONTHS[m - 1].slice(0, 3)} ${dd}, ${y}`; };
const fmtDay = (d) => { const [, m, dd] = d.split("-").map(Number); return `${MONTHS[m - 1].slice(0, 3)} ${dd}`; };
const dow = (d) => (new Date(d + "T00:00:00Z").getUTCDay() + 6) % 7;
const dur = (min) => { min = Math.round(min); if (min <= 0) return "0m"; const d = Math.floor(min / 1440), h = Math.floor((min % 1440) / 60), m = min % 60; if (d) return h ? `${d}d ${h}h` : `${d}d`; return h ? (m ? `${h}h ${m}m` : `${h}h`) : `${m}m`; };
const RANK = { degraded: 1, partial_outage: 2, major_outage: 3 };

export function makeData(groups = GROUPS) {
  const comps = groups.flatMap((g) => g.comps);
  const byId = new Map(comps.map((c) => [c.id, c]));
  const cache = new Map();
  const earliest = comps.reduce((a, c) => (c.since < a ? c.since : a), "9999").slice(0, 7);
  function observed(c, d, span) {
    if (d === c.since) return [[c.sinceMin ?? 0, span]];
    if (d >= "2025-02-09" && d <= "2025-02-16") return [];
    if (d === "2025-02-08") return [[0, 1010]];
    if (d === "2025-02-17") return [[600, 1440]];
    if (c.id === "grafana" && d >= "2024-07-03" && d <= "2024-07-05") return [];
    return [[0, span]];
  }
  function maint(c, d, span) {
    const out = [];
    if (c.id === "registry" && d >= "2026-06-01" && span > 240) out.push({ start: 240, dur: 30, status: "maintenance" });
    if (c.id === "registry" && d >= "2026-06-01" && dow(d) === 6 && span > 210) out.push({ start: 210, dur: 30, status: "maintenance" });
    return out;
  }
  function events(c, d, span) {
    const key = `${c.id}|${d}`, v = [];
    if (FIXED[key]) v.push(...FIXED[key]);
    else if (!QUIET.has(d.slice(0, 7)) && !((c.id === "gitlab" || c.id === "registry") && (d.startsWith("2026-08-") || d.startsWith("2026-10-")))) {
      const r = rng(hash(key)), [g, w, y] = c.rates ?? [0.03, 0.01, 0.004];
      const E = (p, st, lo, hi) => {
        if (r() >= p) return;
        const len = Math.round(lo + r() * (hi - lo)), s = Math.floor(r() * Math.max(1, span - len));
        if (!v.some((x) => s < x.start + x.dur + 5 && x.start < s + len + 5)) v.push({ start: s, dur: len, status: st });
      };
      E(g, "degraded", 4, 50); E(w, "partial_outage", 8, 110); E(y, "major_outage", 3, 140);
    }
    return [...v, ...maint(c, d, span)].filter((x) => x.start < span).map((x) => ({ ...x, dur: Math.min(x.dur, span - x.start) })).sort((a, b) => a.start - b.start);
  }
  function day(c, d) {
    const span = d === TODAY ? NOW_MIN : 1440;
    const blank = (kind) => ({ date: d, kind, status: "unknown", spanMin: span, observed: [], checks: 0, op: 0, events: [], min: { degraded: 0, partial: 0, major: 0, maint: 0 }, measured: false });
    if (d > TODAY) return blank("future");
    if (d < c.since) return blank("before");
    const obs = observed(c, d, span), ev = events(c, d, span);
    const ov = (a, b) => obs.reduce((t, [s, e]) => t + Math.max(0, Math.min(b, e) - Math.max(a, s)), 0);
    const checks = ov(0, span), min = { degraded: 0, partial: 0, major: 0, maint: 0 };
    let worst = "operational";
    for (const x of ev) {
      if (x.status === "maintenance") continue;
      const o = ov(x.start, x.start + x.dur);
      if (!o) continue;
      if (x.status === "degraded") min.degraded += o; else if (x.status === "partial_outage") min.partial += o; else min.major += o;
      if (RANK[x.status] > (RANK[worst] ?? 0)) worst = x.status;
    }
    for (const x of ev) if (x.status === "maintenance") min.maint += x.dur;
    const obsMin = obs.reduce((t, [s, e]) => t + (e - s), 0);
    let status = "unknown";
    if (checks > 0) status = worst !== "operational" ? worst : obsMin >= span * 0.99 ? "operational" : "unknown";
    return { date: d, kind: "day", status, spanMin: span, observed: obs, checks, op: checks - min.degraded - min.partial - min.major, events: checks ? ev : [], min, measured: checks > 0 };
  }
  function month(id, ym) {
    const k = id + "|" + ym;
    let m = cache.get(k);
    if (!m) { const c = byId.get(id), [y, mm] = ym.split("-").map(Number); m = Array.from({ length: daysIn(ym) }, (_, i) => day(c, ymd(y, mm, i + 1))); cache.set(k, m); }
    return m;
  }
  const months = []; for (let m = earliest; diffM(m, CUR_MONTH) >= 0; m = addM(m, 1)) months.push(m);
  const years = [...new Set(months.map((m) => m.slice(0, 4)))];
  function yearDays(id, y) { return months.filter((m) => m.startsWith(y)).flatMap((m) => month(id, m)); }
  return { groups, comps, byId, earliest, months, years, month, yearDays, day: (id, d) => day(byId.get(id), d) };
}

