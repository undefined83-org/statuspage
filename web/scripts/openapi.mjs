// Builds openapi.json at the repository root from the admin API contract
// (web/src/lib/contract, status-page#66). `--check` compares instead of
// writing and exits 1 when the committed file is stale. Never edit
// openapi.json by hand: change the schemas and run `npm run openapi -w web`.
//
// Run with Node's type stripping: node --experimental-strip-types web/scripts/openapi.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { operations } from "../src/lib/contract/operations.ts";

const target = fileURLToPath(new URL("../../openapi.json", import.meta.url));
const schema = (type, io) => {
  const out = z.toJSONSchema(type, { target: "openapi-3.0", io, unrepresentable: "any" });
  delete out.$schema;
  return out;
};

const paths = {};
for (const op of operations) {
  const params = [...op.path.matchAll(/\{([^}]+)\}/g)].map(([, name]) => ({
    name,
    in: "path",
    required: true,
    schema: { type: "string" },
  }));
  for (const [name, type] of Object.entries(op.query?.shape ?? {})) {
    const { description, ...rest } = schema(type, "input");
    params.push({ name, in: "query", required: !type.safeParse(undefined).success, ...(description && { description }), schema: rest });
  }
  const success = op.status === 204
    ? { description: "No content" }
    : op.response
      ? {
          description: op.status === 202 ? "Accepted" : "OK",
          content: { [op.responseType ?? "application/json"]: { schema: schema(op.response, "output") } },
        }
      : { description: "Not yet described by a schema (status-page#66)" };
  const entry = {
    operationId: op.id,
    summary: op.summary,
    ...(op.anonymous && { security: [] }),
    ...(params.length && { parameters: params }),
    ...(op.request && {
      requestBody: {
        required: true,
        content: { [op.requestType ?? "application/json"]: { schema: schema(op.request, "input") } },
      },
    }),
    responses: { [String(op.status)]: success },
  };
  (paths[`/api/v1${op.path}`] ??= {})[op.method.toLowerCase()] = entry;
}

const doc = {
  openapi: "3.0.3",
  info: {
    title: "Status Page API",
    version: "1",
    description:
      "Generated from web/src/lib/contract by web/scripts/openapi.mjs. Admin routes need an admin API token or a signed-in session: a global admin's, or one with a viewer, editor or owner role on the page (docs: Page roles). Cookie writes must be same-origin. `subscribe` is public.",
  },
  components: {
    securitySchemes: {
      bearer: { type: "http", scheme: "bearer" },
      session: { type: "apiKey", in: "cookie", name: "__Host-sp_session" },
    },
  },
  security: [{ bearer: [] }, { session: [] }],
  paths,
};
const text = JSON.stringify(doc, null, 2) + "\n";
const described = operations.filter((o) => o.request || o.response).length;

if (process.argv.includes("--check")) {
  let current = "";
  try {
    current = readFileSync(target, "utf8");
  } catch {}
  if (current !== text) {
    console.error("openapi.json is stale: run `npm run openapi -w web` and commit it.");
    process.exit(1);
  }
  console.log(`openapi.json is current (${operations.length} operations, ${described} with schemas).`);
} else {
  writeFileSync(target, text);
  console.log(`wrote openapi.json (${operations.length} operations, ${described} with schemas)`);
}
