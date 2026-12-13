import type { FrameData, PageView } from './contract/contract';

/**
 * Merge one live frame into the page view.
 *
 * Pure, and deliberately outside the component: the interesting failures here
 * are all "the merge quietly did something else", and a function that takes a
 * view and returns a view can be asserted on directly instead of through a
 * rendered DOM.
 *
 * `resync` is absent from this switch on purpose — it is a NAVIGATION, not a
 * merge. It reaches `invalidateAll()` in the page, which re-runs the server
 * load. Handling it here would mean inventing a view from a frame that carries
 * no data.
 *
 * ## An unknown target is ignored, never appended
 *
 * Every branch below looks the target up and returns the view UNCHANGED when it
 * is missing. That is the faithful behaviour, not a defensive habit: under htmx
 * an event whose `sse-swap` element was absent was dropped by the browser, so
 * the page could not grow a row it had not server-rendered.
 *
 * It matters most for deletion. Deleting a component emits `overall` ALONE —
 * no component frame, no group frame — so on `main` the deleted row stays
 * visible until the next full load. A merge that treated an unknown id as
 * "insert" would not fix that; it would invent rows on a `group-ungrouped`
 * event and on any component the page never rendered.
 */
export function applyFrame(view: PageView, frame: FrameData): PageView {
  switch (frame.kind) {
    case 'overall':
      return { ...view, overall: frame.overall };

    case 'incidents':
      return { ...view, active: frame.active };

    case 'maintenances':
      return { ...view, scheduled: frame.scheduled };

    case 'component': {
      const incoming = frame.component;
      let found = false;

      const groups = view.groups.map((group) => {
        if (!group.components.some((c) => c.id === incoming.id)) return group;
        found = true;
        return {
          ...group,
          components: group.components.map((c) => (c.id === incoming.id ? incoming : c)),
        };
      });

      // A component frame updates the row WHERE IT ALREADY IS. It never moves a
      // component between groups and never adds one, because the wire carries
      // no group membership — inferring it would be invention.
      return found ? { ...view, groups } : view;
    }

    case 'group': {
      const incoming = frame.group;
      let found = false;

      const groups = view.groups.map((group) => {
        if (group.key !== incoming.key) return group;
        found = true;
        // COMPONENTS ARE PRESERVED. `GroupHeadView` is the head fields only and
        // carries no `components`, so `{...group, ...incoming}` keeps the rows.
        // Assigning `incoming` alone would type-error, but the shape that DOES
        // compile — building a fresh object from `incoming`'s fields — silently
        // empties the group. Spreading the existing group first is what makes
        // the omission harmless.
        return { ...group, ...incoming };
      });

      return found ? { ...view, groups } : view;
    }

    case 'resync':
      return view;
  }
}
