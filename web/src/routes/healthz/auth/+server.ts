import { version as revision } from "$app/environment";
import { countersResponse, toWebResponse } from "@undefined83/auth";
import { counters } from "$lib/server/auth-counters";

export function GET() {
  return toWebResponse(countersResponse(counters, { revision }));
}
