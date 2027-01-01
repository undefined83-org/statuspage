import { afterAll, beforeAll, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { staticRoute } from "../../src/lib/server/static";

const expected: [string, string][] = [
  ["app.js", "text/javascript; charset=utf-8"],
  ["app.mjs", "text/javascript; charset=utf-8"],
  ["app.css", "text/css; charset=utf-8"],
  ["page.html", "text/html; charset=utf-8"],
  ["data.json", "application/json; charset=utf-8"],
  ["robots.txt", "text/plain; charset=utf-8"],
  ["a.png", "image/png"],
  ["b.webp", "image/webp"],
  ["c.avif", "image/avif"],
  ["d.woff2", "font/woff2"],
  ["e.svg", "image/svg+xml"],
  ["UP1.PNG", "image/png"],
  ["UP2.SVG", "image/svg+xml"],
  // A name without an extension is not looked up as if it were one.
  ["pdf", "application/octet-stream"],
  ["Makefile", "application/octet-stream"],
];

const before = process.env.PUBLIC_STATIC_DIR;
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "static-mime-"));
  process.env.PUBLIC_STATIC_DIR = dir;
  await Promise.all(expected.map(([name]) => writeFile(join(dir, name), "x")));
});
afterAll(async () => {
  if (before === undefined) delete process.env.PUBLIC_STATIC_DIR;
  else process.env.PUBLIC_STATIC_DIR = before;
  await rm(dir, { recursive: true });
});

it.each(expected)("serves %s as %s", async (name, type) => {
  const res = await staticRoute(
    {} as never,
    new Request(`http://localhost/static/${name}`),
  );
  expect(res?.status).toBe(200);
  expect(res?.headers.get("content-type")).toBe(type);
});
