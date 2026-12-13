import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
process.env.PUBLIC_STATIC_DIR = resolve("../public/static");
const { versionAssets } = await import("../../src/lib/server/static");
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
});
