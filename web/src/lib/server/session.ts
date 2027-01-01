import { createHmac, timingSafeEqual } from "node:crypto";
import { stringifySetCookie } from "cookie-v2";
import { readCookie } from "@status-page/auth";
export const COOKIE_NAME = "__Host-sp_session";
export const SESSION_TTL_SECS = 12 * 60 * 60;
export type SessionClaims = { sub: string; epoch: number; exp: number };
export function sessionKey(): Buffer | null {
  const hex = process.env.STATUS_PAGE_SESSION_KEY ?? "";
  if (!/^(?:[a-f\d]{2}){32,}$/i.test(hex)) return null;
  return Buffer.from(hex, "hex");
}
export function equal(a: string | Buffer, b: string | Buffer): boolean {
  const aa = Buffer.from(a),
    bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}
export function sign_value(payload: unknown, key: Buffer): string {
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return p + "." + createHmac("sha256", key).update(p).digest("base64url");
}
export function verify_value(value: string, key: Buffer): any | null {
  const parts = value.split(".");
  if (parts.length !== 2 || parts.some((p) => !/^[\w-]+$/.test(p))) return null;
  if (
    !equal(
      Buffer.from(parts[1], "base64url"),
      createHmac("sha256", key).update(parts[0]).digest(),
    )
  )
    return null;
  try {
    return JSON.parse(Buffer.from(parts[0], "base64url").toString());
  } catch {
    return null;
  }
}
export const sign = sign_value;
export function verify(
  value: string,
  key: Buffer,
  now = Math.floor(Date.now() / 1000),
): SessionClaims | null {
  return inspect_session(value, key, now).claims;
}
// Classify only authenticated, structurally valid claims as expired.
export function inspect_session(
  value: string,
  key: Buffer,
  now = Math.floor(Date.now() / 1000),
): { claims: SessionClaims | null; outcome: "session.invalid" | "session.expired" | "session.valid" } {
  const c = verify_value(value, key);
  if (!c || typeof c.sub !== "string" || !Number.isInteger(c.epoch) || !Number.isSafeInteger(c.exp))
    return { claims: null, outcome: "session.invalid" };
  if (!(c.exp > now)) return { claims: null, outcome: "session.expired" };
  return { claims: c, outcome: "session.valid" };
}

export function from_cookie_header(
  header: string | null,
  name = COOKIE_NAME,
): string | null {
  return readCookie({ headers: { cookie: header ?? undefined } }, name);
}
export const set_cookie = (
  value: string,
  age = SESSION_TTL_SECS,
  name = COOKIE_NAME,
) =>
  stringifySetCookie({ name, value, path: "/", secure: true, httpOnly: true, sameSite: "lax", maxAge: age });
export const clear_cookie = (name = COOKIE_NAME) => set_cookie("", 0, name);
