import { describe, expect, it } from "vitest";
import { body, HttpError } from "../../src/lib/server/http";
import { isJson, mediaTypeOf } from "../../src/lib/server/media-type";

describe("mediaTypeOf", () => {
  it.each([
    ["Application/JSON; charset=utf-8", "application/json"],
    ["multipart/form-data ; boundary=abc", "multipart/form-data"],
    ["text/csv ; charset=utf-8", "text/csv"],
    [" text/csv", "text/csv"],
    ["TEXT/HTML; charset=utf-8", "text/html"],
    ["text/event-stream", "text/event-stream"],
    ["application/json-evil", "application/json-evil"],
    ["text/html-evil; charset=utf-8", "text/html-evil"],
  ])("reads %j as %s", (raw, type) => expect(mediaTypeOf(raw)).toBe(type));

  it.each([null, undefined, 42, "", ";", "text", "text/", "text/html, text/csv", "application/json text/csv"])(
    "has no type for %j",
    (raw) => expect(mediaTypeOf(raw)).toBeNull(),
  );
});

it("isJson accepts JSON and types built on it only", () => {
  expect(["application/json", "application/problem+json"].map(isJson)).toEqual([true, true]);
  expect(["application/json-evil", "text/x+json", "text/plain", null].map(isJson)).toEqual([false, false, false, false]);
});

describe("JSON request bodies", () => {
  const send = (type: string) =>
    body(new Request("http://localhost/", { method: "POST", headers: { "content-type": type }, body: '{"a":1}' }));

  it.each(["Application/JSON ; charset=utf-8", "application/merge-patch+json"])("reads %s", async (type) =>
    expect(await send(type)).toEqual({ a: 1 }),
  );

  it("refuses a type that only starts like JSON", async () => {
    const error = await send("application/json-evil").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(415);
  });
});
