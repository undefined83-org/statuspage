import { isTypeValid, parse } from "content-type";

/**
 * The media type a Content-Type header names, in lower case and without its parameters. Null when the header is
 * missing or is not a valid media type (RFC 9110, section 8.3.1).
 */
export function mediaTypeOf(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const type = parse(raw, { parameters: false }).type.toLowerCase();
  return isTypeValid(type) ? type : null;
}

/** `application/json`, or a type built on it such as `application/problem+json`. */
export function isJson(type: string | null): boolean {
  return type === "application/json" || (!!type?.startsWith("application/") && type.endsWith("+json"));
}
