import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { evaluate, text, times, type ContaboAssertion } from '../src/contabo_status.ts';
import { HttpAssertion } from '../src/http_assertion.ts';

// The page as served on 21 Nov 2026: two EU interruptions (Auto Backup, last time
// 02.11 03:48 pm; Object Storage, last [UPDATE] 20.11 04:07 pm UTC+1), no running
// maintenance, one scheduled Singapore maintenance.
const page = readFileSync(new URL('./fixtures/contabo-status-2026-11-21.html', import.meta.url), 'utf8');
const a = HttpAssertion.parse({
  kind: 'contabo_status_page',
  region_terms: ['EU', 'Europe', 'European Union', 'Germany', 'Nuremberg', 'Düsseldorf'],
  other_region_terms: ['US', 'USA', 'United States', 'UK', 'United Kingdom', 'Singapore', 'Asia', 'Japan', 'Tokyo', 'Australia', 'Sydney', 'India', 'Mumbai'],
}) as ContaboAssertion;
const at = (iso: string): number => Date.parse(iso);
const shell = (interruptions: string, running = '<div class="content_inner_head">21.11.2026 03:25 am (UTC+1)&nbsp;No running maintenance</div><div class="content_inner_body">There are currently no maintenances running in our data centers.</div>') =>
  `<div id="tab_area_interruption" class="tab_area">${interruptions}</div><div id="tab_area_running" class="tab_area">${running}</div><div id="tab_area_scheduled" class="tab_area"></div>`;
const interruption = (id: number, when: string, title: string, body = '') =>
  `<div id="${id}" class="content_inner_head">${when}&nbsp;${title}</div><div class="content_inner_body">${body}</div>`;
const table = (systems: string) =>
  `<table class="maintenance" id="7700"><tr><td class="maintenence_subject">Start</td><td class="maintenence_content">21.11.2026 01:00 am (UTC+1)</td></tr><tr><td class="maintenence_subject">Affected systems</td><td class="maintenence_content">${systems}</td></tr></table>`;

describe('contabo_status_page assertion', () => {
  it('parses with defaults and rejects bad fields', () => {
    expect(a).toMatchObject({ recent_hours: 24, on_invalid: 'degraded' });
    for (const bad of [
      { kind: 'contabo_status_page', region_terms: [], other_region_terms: ['US'] },
      { kind: 'contabo_status_page', region_terms: ['EU'] },
      { kind: 'contabo_status_page', region_terms: ['EU'], other_region_terms: [''] },
      { kind: 'contabo_status_page', region_terms: ['EU'], other_region_terms: ['US'], recent_hours: 0 },
      { kind: 'contabo_status_page', region_terms: ['EU'], other_region_terms: ['US'], extra: 1 },
      { kind: 'contabo_status_page', region_terms: ['EU'], other_region_terms: ['US'], on_invalid: 'major_outage' },
    ])
      expect(() => HttpAssertion.parse(bad)).toThrow();
  });

  it('reads 12-hour times with their UTC offset', () => {
    expect(times('02.11.2026 03:48 pm (UTC+1)')).toEqual([at('2026-11-02T14:48:00Z')]);
    expect(times('02.11.2026 12:05 am (UTC+1)')).toEqual([at('2026-11-01T23:05:00Z')]);
    expect(times('02.11.2026 12:05 pm (UTC+2)')).toEqual([at('2026-11-02T10:05:00Z')]);
    expect(times('31.02.2026 01:00 pm (UTC+1)')).toEqual([]);
  });

  it('the live page is degraded while the Object Storage update is under 24 h old', () => {
    const v = evaluate(a, page, at('2026-11-21T02:25:00Z'));
    expect(v.status).toBe('degraded');
    expect(v.interruptions).toEqual([
      { id: '223', title: 'Object Storage (EU region) – Service Disruption', updated: '2026-11-20T15:07:00.000Z' },
    ]);
    expect(v.running).toEqual([]);
  });

  it('the same page is operational once the last update is older than 24 h', () => {
    expect(evaluate(a, page, at('2026-11-21T15:08:00Z')).status).toBe('operational');
    expect(evaluate(a, page, at('2026-11-21T15:06:00Z')).status).toBe('degraded');
  });

  it('entries for other regions only do not count; unnamed regions do', () => {
    const now = at('2026-11-21T02:00:00Z');
    expect(evaluate(a, shell(interruption(9, '21.11.2026 01:00 am (UTC+1)', 'Object Storage Singapore down')), now).status).toBe('operational');
    expect(evaluate(a, shell(interruption(9, '21.11.2026 01:00 am (UTC+1)', 'Network issue in US-central')), now).status).toBe('operational');
    expect(evaluate(a, shell(interruption(9, '21.11.2026 01:00 am (UTC+1)', 'Network issue in US and EU')), now).status).toBe('degraded');
    expect(evaluate(a, shell(interruption(9, '21.11.2026 01:00 am (UTC+1)', 'Customer Control Panel unavailable', 'Let us know if this affects you.')), now).status).toBe('degraded');
  });

  it('a running maintenance counts unless it is for another region; the placeholder does not', () => {
    const now = at('2026-11-21T02:00:00Z');
    expect(evaluate(a, shell(''), now)).toMatchObject({ status: 'operational', running: [] });
    expect(evaluate(a, shell('', table('VPS in Nuremberg')), now)).toMatchObject({ status: 'degraded', reason: 'maintenance running' });
    expect(evaluate(a, shell('', table('Object Storage and Auto Backup Singapore')), now).status).toBe('operational');
  });

  it('a page without the expected sections is on_invalid, not down', () => {
    expect(evaluate(a, '<html><body>Maintenance</body></html>', Date.now())).toMatchObject({ status: 'degraded', reason: 'unrecognised status page' });
  });

  it('only header and [UPDATE …] times count, read from decoded text', () => {
    const stale = page.replace('Further updates will follow.', 'Next update: 21.11.2026 08:00 pm (UTC+1)');
    expect(evaluate(a, stale, at('2026-11-21T15:08:00Z')).status).toBe('operational');
    const tagged = page.replace('[UPDATE 20.11.2026 04:07 pm (UTC+1)]', '[UPDATE 20.11.2026 <b>04:09 pm</b> (UTC+1)]');
    expect(evaluate(a, tagged, at('2026-11-21T15:08:00Z')).status).toBe('degraded');
    const future = page.replace('[UPDATE 20.11.2026 04:07 pm (UTC+1)]', '[UPDATE 21.11.2026 08:00 pm (UTC+1)]');
    expect(evaluate(a, future, at('2026-11-21T15:08:00Z')).status).toBe('operational');
    const hidden = page.replace('Further updates will follow.', '<!-- Note > [UPDATE 21.11.2026 04:00 pm (UTC+1)] -->');
    expect(evaluate(a, hidden, at('2026-11-21T15:08:00Z')).status).toBe('operational');
    expect(evaluate(a, shell('', `<!-- ${table('VPS in Nuremberg')} -->`), at('2026-11-21T15:08:00Z')).status).toBe('operational');
  });

  it('sections and entries are found with unquoted ids, class lists and ">" in attributes', () => {
    const now = at('2026-11-21T02:00:00Z');
    const html = (running: string, scheduled = '') =>
      `<div id=tab_area_interruption class=tab_area></div><div id=tab_area_running class="tab_area">${running}</div><div id=tab_area_scheduled class=tab_area>${scheduled}</div>`;
    expect(evaluate(a, html('', table('VPS in Nuremberg')), now).status).toBe('operational');
    expect(evaluate(a, html(table('VPS in Nuremberg').replace('class="maintenance"', 'class="maintenance active"')), now).status).toBe('degraded');
    expect(evaluate(a, html(table('VPS in Nuremberg').replace('<table ', '<table title="Stage > 1" ')), now).status).toBe('degraded');
  });

  it('the region comes from the title or affected systems before prose', () => {
    const now = at('2026-11-21T02:00:00Z');
    expect(evaluate(a, shell('', table('Singapore').replace('</table>', '<tr><td>Description</td><td>EU services are unaffected.</td></tr></table>')), now).status).toBe('operational');
    expect(evaluate(a, shell(interruption(9, '21.11.2026 01:00 am (UTC+1)', 'Outage in European Union and Singapore')), now).status).toBe('degraded');
    expect(evaluate(a, shell(interruption(9, '21.11.2026 01:00 am (UTC+1)', 'Object Storage incident', 'Customers in Singapore are affected.')), now).status).toBe('operational');
    expect(evaluate(a, shell(interruption(9, '20.11.2026 01:00 am (UTC+1)', 'Object Storage outage in Singapore', '[UPDATE 21.11.2026 01:00 am (UTC+1)] The outage now also affects Object Storage in the EU.')), now).status).toBe('degraded');
  });

  it('bad entities and oversized pages never throw', () => {
    const now = at('2026-11-21T02:00:00Z');
    expect(evaluate(a, shell('', table('EU &#1114112; &#xD800;')), now).status).toBe('degraded');
    expect(evaluate(a, 'x'.repeat(1_000_001), now)).toMatchObject({ status: 'degraded', reason: 'page too large' });
    const many = shell(interruption(9, '21.11.2026 01:00 am (UTC+1)', 'EU', '[UPDATE 21.11.2026 01:00 am (UTC+1)] '.repeat(20_000)));
    expect(evaluate(a, many, now).status).toBe('degraded');
  });
});

describe('text', () => {
  it.each([
    ['EU&nbsp;<b>region</b>', 'EU region'],
    ['09:00 &ndash; 10:00', '09:00 – 10:00'],
    ['we&rsquo;re &ldquo;on it&rdquo;&hellip;', 'we’re “on it”…'],
    // Windows-1252 numbers mean the characters browsers show, not control characters.
    ['we&#146;re back &#150; &#x97; done', 'we’re back – — done'],
    ['&#xD800;|&#x110000;|&#0;', '\uFFFD|\uFFFD|\uFFFD'],
    ['&amp;lt;b&amp;gt;', '&lt;b&gt;'],
    ['&lt;b&gt; R&D &unknown;', '<b> R&D &unknown;'],
  ])('decodes %s once, as a browser does', (html, expected) => {
    expect(text(html)).toBe(expected);
  });
});
