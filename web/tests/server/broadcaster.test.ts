import { it, expect } from "vitest";
import { Broadcaster } from "../../src/lib/server/realtime";
it("page channels use UUID identity independent of case, remain isolated and reap disconnected subscribers", () => {
  const broadcaster = new Broadcaster(),
    a = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    b = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    events: unknown[] = [];
  const stop = broadcaster.subscribe(a, (update) => events.push(update?.event ?? null)),
    stopOther = broadcaster.subscribe(b, () => {
      throw new Error("cross-page event");
    });
  const event = {
    page_id: a.toUpperCase(),
    id: a,
    slug: "a",
    kind: "incident",
    op: "update",
  };
  broadcaster.publish(event);
  expect(events).toEqual([event]);
  stop();
  expect(broadcaster.size).toBe(1);
  stopOther();
  expect(broadcaster.size).toBe(0);
});
