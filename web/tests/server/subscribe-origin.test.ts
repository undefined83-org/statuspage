import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../../src/lib/server/http";

vi.mock("@status-page/core/subscriptions", async (orig) => ({
  ...(await orig<typeof import("@status-page/core/subscriptions")>()),
  requestSubscription: vi.fn(async () => undefined),
}));

const { subscribe } = await import("../../src/lib/server/subscribe");

afterEach(() => vi.unstubAllEnvs());

function post(headers: Record<string, string>) {
  return new Request("https://status.example/api/v1/subscribe", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      ...headers,
    },
    body: JSON.stringify({ page: "acme", email: "user@example.test" }),
  });
}

describe("subscribe browserWrite origin handling", () => {
  it("falls through a blank STATUS_PAGE_PUBLIC_URL instead of throwing 500", async () => {
    vi.stubEnv("STATUS_PAGE_PUBLIC_URL", "  ");
    vi.stubEnv("STATUS_PAGE_OIDC_REDIRECT_URI", "https://status.example/auth/callback");
    const response = (await subscribe({} as never, post({ origin: "https://status.example" })))!;
    expect(response.status).toBe(202);
  });

  it("rejects opaque null origin and malformed configured origin with 403", async () => {
    await expect(subscribe({} as never, post({ origin: "null" }))).rejects.toMatchObject({
      status: 403,
    });
    vi.stubEnv("STATUS_PAGE_PUBLIC_URL", "not a valid url");
    await expect(
      subscribe({} as never, post({ origin: "https://status.example" })),
    ).rejects.toBeInstanceOf(HttpError);
    await expect(
      subscribe({} as never, post({ origin: "https://status.example" })),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("answers a broken multipart body with 400 instead of 500", async () => {
    for (const [type, body] of [
      ["multipart/form-data", "not-multipart"],
      ["multipart/form-data; boundary=---abc", "no-boundary-in-body"],
    ]) {
      const request = new Request("https://status.example/api/v1/subscribe", {
        method: "POST",
        headers: { "content-type": type },
        body,
      });
      await expect(subscribe({} as never, request)).rejects.toMatchObject({ status: 400 });
    }
  });
});
