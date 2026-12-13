import { z } from "zod";

const ids = z.string().transform((raw, ctx) => {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    ctx.addIssue({code:"custom",message:"Expected a JSON array of OIDC subjects"});
    return z.NEVER;
  }
}).pipe(z.array(z.string().min(1).max(255).refine(s => s === s.trim())).min(1).readonly());
export const readerSettings = z.object({
  STATUS_PAGE_SELF_SERVICE: z.stringbool().default(false).describe(
    "Allow signed-in users of the configured identity provider to create their first page."
  ),
  STATUS_PAGE_PRIVATE_VIEWERS: ids.optional().describe(
    "JSON array of OIDC subject IDs allowed to read this deployment. Unset for public access."
  ),
});
export const readers = Object.freeze(readerSettings.parse(process.env));
// Legacy callers select their root at request time, including command-line tools.
export const configuredRoot = () => process.env.STATUS_PAGE_ROOT_SLUG?.trim() || null;
