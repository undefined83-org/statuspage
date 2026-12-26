import { describe, it, expect } from "vitest";
import { uptime_of } from "../src/lib/server/adapters/daily";
describe("uptime_of", () => {
  it("weights by checks, not by days", () => {
    expect(
      uptime_of([
        { measured: { checks: 1, operational_checks: 0 } },
        { measured: { checks: 3, operational_checks: 3 } },
        { measured: null },
      ]),
    ).toBe(0.75);
  });
  it("is null when nothing was measured", () => {
    expect(uptime_of([{ measured: null }])).toBeNull();
    expect(uptime_of([])).toBeNull();
  });
});
