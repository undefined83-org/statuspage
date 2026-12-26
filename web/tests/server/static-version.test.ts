import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
process.env.PUBLIC_STATIC_DIR = resolve("../public/static");
const { assetVersion, staticRoute, versionAssets } = await import(
  "../../src/lib/server/static"
);
describe("versionAssets", () => {
  it("links the stylesheet by the hash of the file the image ships", async () => {
    const v = createHash("sha256")
      .update(readFileSync(resolve("../public/static/status.css")))
      .digest("hex")
      .slice(0, 16);
    expect(
      await versionAssets(
        '<link rel="stylesheet" href="/static/status.css" />',
      ),
    ).toBe(`<link rel="stylesheet" href="/static/status.css?v=${v}" />`);
    expect(await versionAssets("<p>/static/status.css</p>")).toBe(
      "<p>/static/status.css</p>",
    );
  });

  it("refuses path traversal, device files and malformed encodings in assetVersion/staticRoute", async () => {
    for (const bad of [
      "../README.md",
      "../../package.json",
      "/etc/passwd",
      "/dev/zero",
      "status.css\0.txt",
      "fonts",
    ]) {
      expect(await assetVersion(bad)).toBeNull();
    }
    const db = {} as never;
    for (const path of [
      "/static/..%2f..%2fpackage.json?v=1",
      "/static/%2fetc%2fpasswd?v=1",
      "/static/%2fdev%2fzero?v=1",
      "/static/%E0%A4%A?v=1",
    ]) {
      const res = await staticRoute(
        db,
        new Request("https://status.example" + path),
      );
      expect(res?.status, path).toBe(404);
    }
  });
});
