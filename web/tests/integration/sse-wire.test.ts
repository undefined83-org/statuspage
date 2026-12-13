import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { describe, it, expect } from "vitest";
import { enabled, harness } from "./support";
describe.skipIf(!enabled || process.env.STATUS_PAGE_TEST_HTTP !== "1")(
  "real HTTP SSE connection — PostgreSQL 16",
  () => {
    const h = harness();
    it("flushes headers immediately, emits the ordered cascade and releases a disconnected stream", async () => {
      const p = await h.page(),
        c = await h.component(p.id);
      const child = spawn(process.execPath, ["build/index-http.js"], {
        env: {
          ...process.env,
          DATABASE_URL: h.db().options.connectionString!,
          PORT: "0",
          HOST: "127.0.0.1",
          STATUS_PAGE_ADMIN_TOKEN: "test-admin-token-secret",
          PUBLIC_STATIC_DIR: resolve("../public/static"),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const controller = new AbortController();
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        const origin = await new Promise<string>((resolve, reject) => {
          let output = "";
          const timer = setTimeout(
            () => reject(new Error("HTTP startup timeout")),
            10000,
          );
          child.stdout.on("data", (data) => {
            output += data;
            const match = /listening on 127\.0\.0\.1:(\d+)/.exec(output);
            if (match) {
              clearTimeout(timer);
              resolve("http://127.0.0.1:" + match[1]);
            }
          });
          child.once("exit", () => {
            clearTimeout(timer);
            reject(new Error("HTTP exited early"));
          });
        });
        const timeout = setTimeout(() => controller.abort(), 2000),
          start = Date.now();
        const response = await fetch(origin + "/sse/page/" + p.slug, {
          signal: controller.signal,
        });
        clearTimeout(timeout);
        expect(response.status).toBe(200);
        expect(Date.now() - start).toBeLessThan(2000);
        expect(response.headers.get("content-type")).toBe("text/event-stream");
        expect(response.headers.get("x-frame-options")).toBe("DENY");
        reader = response.body!.getReader();
        expect(
          (
            await h.call(`/api/v1/components/${c}/status`, "POST", {
              status: "degraded",
            })
          ).status,
        ).toBe(200);
        const readTimeout = setTimeout(() => controller.abort(), 3000);
        let frames = "";
        try {
          while (!frames.includes("event: group-ungrouped\n")) {
            const chunk = await reader.read();
            if (chunk.done) throw new Error("SSE ended before its cascade");
            frames += new TextDecoder().decode(chunk.value);
          }
        } finally {
          clearTimeout(readTimeout);
        }
        const events = frames
          .split("\n\n")
          .filter((f) => f.startsWith("event:"))
          .map((f) => ({
            name: f.split("\n")[0].slice(7),
            data: JSON.parse(f.split("\n")[1].slice(6)),
          }));
        expect(events.map((e) => e.name)).toEqual([
          `component-${c}`,
          "overall",
          "group-ungrouped",
        ]);
        expect(events[0].data).toMatchObject({
          kind: "component",
          v: 1,
          component: { id: c, status: "degraded" },
        });
        expect(events[1].data).toMatchObject({
          kind: "overall",
          v: 1,
          overall: { status: "degraded" },
        });
        expect(events[2].data).toMatchObject({
          kind: "group",
          v: 1,
          group: { key: "group-ungrouped", status: "degraded" },
        });
      } finally {
        controller.abort();
        await reader?.cancel().catch(() => {});
        child.kill("SIGTERM");
        const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
        await once(child, "exit");
        clearTimeout(timer);
      }
    }, 15000);
  },
);
