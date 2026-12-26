import { describe, it, expect } from "vitest";
import { overall_from } from "../src/lib/server/contract";
describe("overall_from (status-page#31)", () => {
  it("an unresolved incident's impact counts toward the banner", () => {
    const ok = ["operational", "operational"];
    expect(overall_from(ok).status).toBe("operational");
    expect(overall_from(ok, ["none"]).status).toBe("operational");
    expect(overall_from(ok, ["minor"])).toMatchObject({ key: "incident", status: "degraded" });
    expect(overall_from(ok, ["major"]).status).toBe("partial_outage");
    expect(overall_from(ok, ["critical"]).status).toBe("major_outage");
  });
  it("is the worst of components and incidents", () => {
    expect(overall_from(["major_outage"], ["minor"]).status).toBe("major_outage");
    expect(overall_from(["degraded"], ["minor", "major"]).status).toBe("partial_outage");
    expect(overall_from(["maintenance"], ["minor"]).status).toBe("degraded");
  });
});
