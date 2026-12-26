import { describe, expect, it } from 'vitest';
import { applyFrame } from '../src/lib/apply-frame';
import { CONTRACT_VERSION } from '../src/lib/contract/contract';
import type {
  ComponentView,
  GroupView,
  OverallView,
  PageView,
} from '../src/lib/contract/contract';

const component = (id: string, name: string, status: ComponentView['status']): ComponentView => ({
  id,
  name,
  desc: null,
  status,
  status_label: status,
  status_color: '#000',
  uptime: null,
  days: [],
});

const group = (key: string, name: string, components: ComponentView[]): GroupView => ({
  key,
  group_id: key === 'group-ungrouped' ? null : key.slice('group-'.length),
  name,
  status: 'operational',
  status_label: 'Operational',
  status_color: '#0a0',
  components,
});

/**
 * TWO groups with TWO components each, all four distinguishable.
 *
 * A single-group fixture cannot tell "updated the right group" from "updated
 * every group", and a single-component group cannot tell "replaced the row"
 * from "replaced the group's whole component list". Both merges pass on the
 * smaller fixture and are wrong.
 */
const view = (): PageView => ({
  v: CONTRACT_VERSION,
  page: { slug: 'demo', company_name: 'Demo', brand: '#123456', dark: null },
  overall: { key: 'operational', status: 'operational', title: 'All systems operational', color: '#0a0' },
  freshness: { state: 'current', data_current_through: '2026-01-01T00:00:00Z', incomplete: false, unobserved: 0, active: 0 },
  groups: [
    group('group-aaa', 'Edge', [component('c1', 'CDN', 'operational'), component('c2', 'DNS', 'operational')]),
    group('group-bbb', 'Core', [component('c3', 'API', 'operational'), component('c4', 'DB', 'operational')]),
  ],
  active: [],
  scheduled: [],
  past: [],
});

describe('applyFrame — component', () => {
  it('replaces the addressed row and leaves its siblings and the other group alone', () => {
    const before = view();
    const after = applyFrame(before, {
      kind: 'component',
      v: CONTRACT_VERSION,
      component: component('c2', 'DNS', 'major_outage'),
    });

    expect(after.groups[0].components.map((c) => [c.id, c.status])).toEqual([
      ['c1', 'operational'],
      ['c2', 'major_outage'],
    ]);
    // The untouched group must be untouched — a merge that rebuilds every group
    // passes the assertion above and fails this one.
    expect(after.groups[1]).toEqual(before.groups[1]);
  });

  it('ignores an id the page never rendered, and does NOT append it', () => {
    const before = view();
    const after = applyFrame(before, {
      kind: 'component',
      v: CONTRACT_VERSION,
      component: component('c-deleted', 'Ghost', 'major_outage'),
    });

    expect(after).toEqual(before);
    // Whole-output check for the absence: the name must appear nowhere, not
    // merely be missing from the group we happened to look in.
    expect(JSON.stringify(after)).not.toContain('Ghost');
  });
});

describe('applyFrame — group', () => {
  it('updates the head fields AND KEEPS THE COMPONENTS', () => {
    const before = view();
    const after = applyFrame(before, {
      kind: 'group',
      v: CONTRACT_VERSION,
      group: {
        key: 'group-aaa',
        group_id: 'aaa',
        name: 'Edge',
        status: 'degraded',
        status_label: 'Degraded',
        status_color: '#fa0',
      },
    });

    expect(after.groups[0].status).toBe('degraded');
    expect(after.groups[0].status_label).toBe('Degraded');
    // THE POINT OF THIS TEST. `GroupHeadView` carries no `components`, so a
    // merge built from the incoming frame alone empties the group while every
    // status assertion above still passes.
    expect(after.groups[0].components.map((c) => c.id)).toEqual(['c1', 'c2']);
    expect(after.groups[1]).toEqual(before.groups[1]);
  });

  it('ignores group-ungrouped rather than inventing a group', () => {
    const before = view();
    const after = applyFrame(before, {
      kind: 'group',
      v: CONTRACT_VERSION,
      group: {
        key: 'group-ungrouped',
        group_id: null,
        name: 'Other',
        status: 'major_outage',
        status_label: 'Major outage',
        status_color: '#a00',
      },
    });

    expect(after).toEqual(before);
    expect(after.groups).toHaveLength(2);
    expect(JSON.stringify(after)).not.toContain('ungrouped');
  });
});

describe('applyFrame — page-level frames', () => {
  it('overall replaces the banner without touching the groups', () => {
    const before = view();
    const overall: OverallView = {
      key: 'incident',
      status: 'major_outage',
      title: 'Major outage',
      color: '#a00',
    };
    const after = applyFrame(before, { kind: 'overall', v: CONTRACT_VERSION, overall });

    expect(after.overall).toEqual(overall);
    expect(after.groups).toEqual(before.groups);
  });

  it('incidents and maintenances replace their own list only', () => {
    const before = view();

    const withIncident = applyFrame(before, {
      kind: 'incidents',
      v: CONTRACT_VERSION,
      active: [
        {
          id: 'i1',
          impact: 'major',
          impact_label: 'Major',
          impact_color: '#a00',
          affects: 'API',
          title: 'Elevated errors',
          updates: [],
        },
      ],
    });
    expect(withIncident.active.map((i) => i.id)).toEqual(['i1']);
    expect(withIncident.scheduled).toEqual([]);

    const withMaintenance = applyFrame(withIncident, {
      kind: 'maintenances',
      v: CONTRACT_VERSION,
      scheduled: [
        {
          id: 'm1',
          key: 'm1',
          title: 'Disk expansion',
          body: null,
          status: 'scheduled',
          status_label: 'Scheduled',
          when: 'Tomorrow',
          components: [],
          recurrence: null,
        },
      ],
    });
    expect(withMaintenance.scheduled.map((m) => m.id)).toEqual(['m1']);
    // The incident survives the maintenance frame. A merge that rebuilt the
    // view from the frame would clear it, and asserting only on `scheduled`
    // would not notice.
    expect(withMaintenance.active.map((i) => i.id)).toEqual(['i1']);
  });

  it('a recurring series frame carries its in-progress and next occurrence as two entries', () => {
    // status-page#25: one series, two entries, one id — told apart by `key`.
    const series = {
      id: 's1',
      title: 'Nightly backup',
      body: null,
      when: '',
      components: ['DB'],
      recurrence: 'Daily at 02:00 UTC for 45 min',
    };
    const after = applyFrame(view(), {
      kind: 'maintenances',
      v: CONTRACT_VERSION,
      scheduled: [
        { ...series, key: 's1-1790906400', status: 'in_progress', status_label: 'In progress' },
        { ...series, key: 's1-1790992800', status: 'scheduled', status_label: 'Scheduled' },
      ],
    });
    expect(after.scheduled.map((m) => [m.key, m.status])).toEqual([
      ['s1-1790906400', 'in_progress'],
      ['s1-1790992800', 'scheduled'],
    ]);
    expect(new Set(after.scheduled.map((m) => m.key)).size).toBe(2);
  });

  it('resync carries no data and changes nothing — the page navigates instead', () => {
    const before = view();
    expect(applyFrame(before, { kind: 'resync', v: CONTRACT_VERSION })).toEqual(before);
  });
});

describe('applyFrame — two consecutive transitions', () => {
  /**
   * The acceptance asks for TWO transitions on one component, because a
   * subscription that delivers the first update and then goes deaf passes a
   * one-transition test. This is the merge half of that: the second frame must
   * apply to the result of the first, not to a remembered original.
   */
  it('the second transition applies on top of the first', () => {
    let v = view();
    v = applyFrame(v, { kind: 'component', v: CONTRACT_VERSION, component: component('c3', 'API', 'degraded') });
    expect(v.groups[1].components[0].status).toBe('degraded');

    v = applyFrame(v, { kind: 'component', v: CONTRACT_VERSION, component: component('c3', 'API', 'major_outage') });
    expect(v.groups[1].components[0].status).toBe('major_outage');
    expect(v.groups[1].components[1].status).toBe('operational');
  });
});
