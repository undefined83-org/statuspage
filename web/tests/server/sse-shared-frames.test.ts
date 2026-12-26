import { expect, it, vi } from "vitest";
import { frames_for, page_by_slug, type Frame } from "../../src/lib/server/contract";
import { Realtime, encodeFrame, sse } from "../../src/lib/server/realtime";
import type { database } from "../../src/lib/server/db";

vi.mock("../../src/lib/server/contract", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/server/contract")>()),
  frames_for: vi.fn(),
  page_by_slug: vi.fn(),
}));

it("renders one page event once and sends identical frames to two SSE clients", async () => {
  const pool = {} as ReturnType<typeof database>;
  const realtime = new Realtime(pool);
  vi.spyOn(realtime, "start").mockResolvedValue();
  vi.mocked(page_by_slug).mockResolvedValue(["page-a", "Page A", "#2f6fdb", null]);
  const event = { page_id: "page-a", kind: "incident", id: "i", slug: "a", op: "update" };
  const frame: Frame = {
    event: "incidents",
    data: { kind: "incidents", v: 1, active: [] },
  };
  vi.mocked(frames_for).mockResolvedValue([frame]);

  realtime.broadcaster.publish(event);
  expect(frames_for).not.toHaveBeenCalled();

  const open = async () => {
    const response = await sse(pool, "a", new Request("http://localhost/sse/page/a"), realtime);
    return response.body!.getReader();
  };
  const readers = await Promise.all([open(), open()]);
  try {
    realtime.broadcaster.publish(event);
    const received = await Promise.all(readers.map(async (reader) => {
      const chunk = await reader.read();
      return new TextDecoder().decode(chunk.value);
    }));
    expect(received).toEqual([encodeFrame(frame), encodeFrame(frame)]);
    expect(frames_for).toHaveBeenCalledTimes(1);
    expect(frames_for).toHaveBeenCalledWith(pool, event);
  } finally {
    await Promise.all(readers.map((reader) => reader.cancel()));
  }
  expect(realtime.broadcaster.size).toBe(0);
});

it("closes the SSE stream cleanly without an unhandled rejection when rendering fails", async () => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", onRejection);
  try {
    const pool = {
      query: vi.fn().mockResolvedValue({ rows: [{ "?column?": 1 }] }),
    } as unknown as ReturnType<typeof database>;
    const realtime = new Realtime(pool);
    vi.spyOn(realtime, "start").mockResolvedValue();
    vi.mocked(page_by_slug).mockResolvedValue(["page-b", "Page B", "#2f6fdb", null]);
    vi.mocked(frames_for).mockRejectedValueOnce(new Error("db statement timeout"));

    const response = await sse(pool, "b", new Request("http://localhost/sse/page/b"), realtime);
    const reader = response.body!.getReader();
    realtime.broadcaster.publish({
      page_id: "page-b",
      kind: "incident",
      id: "inc-1",
      slug: "b",
      op: "update",
    });
    const next = await reader.read();
    expect(next.done).toBe(true);
    expect(realtime.broadcaster.size).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(rejections).toEqual([]);
  } finally {
    process.off("unhandledRejection", onRejection);
  }
});
