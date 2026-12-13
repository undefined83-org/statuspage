import { describe, expect, it, vi } from 'vitest';
import { subscribe, type EventSourceLike } from '../src/lib/stream';
import { CONTRACT_VERSION, type FrameData } from '../src/lib/contract/contract';

/** A fake EventSource that records listeners and lets a test fire named events. */
class FakeSource implements EventSourceLike {
  listeners = new Map<string, Array<(e: { data: string }) => void>>();
  closed = false;

  addEventListener(type: string, listener: (e: { data: string }) => void) {
    const existing = this.listeners.get(type) ?? [];
    this.listeners.set(type, [...existing, listener]);
  }
  close() { this.closed = true; }

  /** Returns how many listeners received it — 0 means nobody was subscribed. */
  fire(type: string, data: unknown): number {
    const ls = this.listeners.get(type) ?? [];
    for (const l of ls) l({ data: typeof data === 'string' ? data : JSON.stringify(data) });
    return ls.length;
  }
}

const COMPONENT = 'aaec97b0-0dd5-4021-91c2-2ed0f5ce9ac0';
const GROUP = 'group-71d91d68-00f2-4a2c-b046-e95942a00ea3';

const componentFrame = (status: string): FrameData => ({
  kind: 'component', v: CONTRACT_VERSION,
  component: {
    id: COMPONENT, name: 'Website', desc: null, status: status as never,
    status_label: status, status_color: '#000', uptime: null, days: [],
  },
});

function wire(targets = { groupKeys: [GROUP], componentIds: [COMPONENT] }) {
  const source = new FakeSource();
  const frames: FrameData[] = [];
  const unsupported: unknown[] = [];
  const teardown = subscribe(source, targets, {
    onFrame: (f) => frames.push(f),
    onUnsupportedVersion: (v) => unsupported.push(v),
  });
  return { source, frames, unsupported, teardown };
}

describe('the live-update subscription', () => {
  it('TWO CONSECUTIVE TRANSITIONS on one component both arrive', () => {
    // THE ACCEPTANCE CRITERION, and the reason it is two rather than one.
    // A subscription that delivers the first update and then goes deaf passes
    // any single-transition test. Under htmx that happened when an outerHTML
    // swap replaced an element without its re-declared `sse-swap`; here the
    // equivalent is binding listeners per render, or replacing the source on
    // each update. Same symptom, invisible to one event.
    const { source, frames } = wire();

    source.fire(`component-${COMPONENT}`, componentFrame('degraded'));
    source.fire(`component-${COMPONENT}`, componentFrame('major_outage'));

    expect(frames).toHaveLength(2);
    // AND THE VALUES DIFFER, so "the second arrived" is distinguishable from
    // "the first was replayed" — a same-value second flip would satisfy a
    // length check while a stuck stream went undetected.
    expect((frames[0] as { component: { status: string } }).component.status).toBe('degraded');
    expect((frames[1] as { component: { status: string } }).component.status).toBe('major_outage');
  });

  it('delivers the three-target cascade a status change produces', () => {
    const { source, frames } = wire();
    source.fire(`component-${COMPONENT}`, componentFrame('major_outage'));
    source.fire('overall', { kind: 'overall', v: CONTRACT_VERSION, overall: { key: 'incident', status: 'major_outage', title: 'Major System Outage', color: '#b42318' } });
    source.fire(GROUP, { kind: 'group', v: CONTRACT_VERSION, group: { key: GROUP, group_id: '71d91d68-00f2-4a2c-b046-e95942a00ea3', name: 'Core', status: 'major_outage', status_label: 'Major Outage', status_color: '#b42318' } });
    expect(frames.map((f) => f.kind)).toEqual(['component', 'overall', 'group']);
  });

  it('IGNORES group-ungrouped, because the page has no such target', () => {
    // status-page#21: the server emits `group-ungrouped` for an ungrouped
    // component and current `main` declares no matching element, so it reaches
    // nobody. A client subscribing to every `group-*` would make that dead
    // event live and start rendering a header the page never had — a behaviour
    // change wearing a faithful port's clothes.
    const { source, frames } = wire();
    const received = source.fire('group-ungrouped', {
      kind: 'group', v: CONTRACT_VERSION,
      group: { key: 'group-ungrouped', group_id: null, name: 'Ungrouped', status: 'operational', status_label: 'Operational', status_color: '#0a0' },
    });

    expect(received, 'nothing should be listening on group-ungrouped').toBe(0);
    expect(frames).toHaveLength(0);
  });

  it('CONTROL — a group key the page DOES render is subscribed', () => {
    // Without this, the arm above passes for a client that subscribes to
    // nothing at all.
    const { source } = wire();
    expect(source.fire(GROUP, { kind: 'group', v: CONTRACT_VERSION, group: { key: GROUP, group_id: 'x', name: 'Core', status: 'operational', status_label: 'Operational', status_color: '#0a0' } })).toBe(1);
  });

  it('refuses a payload whose version it does not know', () => {
    const { source, frames, unsupported } = wire();
    source.fire('overall', { kind: 'overall', v: 999, overall: {} });
    expect(frames).toHaveLength(0);
    expect(unsupported).toEqual([999]);
  });

  it('reports a dropped stream, and clears it when the stream reopens', () => {
    // status-page#20: a page whose live updates died must say so rather than
    // look live while frozen — and must stop saying so once they recover.
    const source = new FakeSource();
    const states: boolean[] = [];
    subscribe(source, { groupKeys: [], componentIds: [] }, {
      onFrame: () => {},
      onConnection: (connected) => states.push(connected),
    });
    expect(source.fire('error', '')).toBe(1);
    expect(source.fire('open', '')).toBe(1);
    expect(states).toEqual([false, true]);
  });

  it('a malformed payload does not throw or reach the renderer', () => {
    const source = new FakeSource();
    const onParseError = vi.fn();
    const frames: FrameData[] = [];
    subscribe(source, { groupKeys: [], componentIds: [] }, { onFrame: (f) => frames.push(f), onParseError });
    expect(() => source.fire('overall', 'not json{')).not.toThrow();
    expect(onParseError).toHaveBeenCalled();
    expect(frames).toHaveLength(0);
  });
});
