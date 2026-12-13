import { isSameOrigin } from "@undefined83/auth";
import { HttpError } from "./http";

// Call only when the operation uses the ambient session cookie.
export function require_same_origin(request: Request): void {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) return;
  const origin = request.headers.get("origin");
  // With no Origin, the SDK checks fetch metadata independently of publicUrl.
  if (origin === null && isSameOrigin(request, "https://status.example"))
    return;
  // Preserve the product's stricter refusal of opaque origins.
  if (origin === "null") throw new HttpError(403);
  const redirect = process.env.STATUS_PAGE_OIDC_REDIRECT_URI?.trim();
  if (redirect) {
    try {
      if (
        new URL(redirect).origin !== "null" &&
        isSameOrigin(request, redirect)
      )
        return;
    } catch {
      // Invalid public configuration fails closed for cookie writes.
    }
  }
  throw new HttpError(403);
}
