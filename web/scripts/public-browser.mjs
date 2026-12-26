// Run the existing acceptance suites against disposable storage and a fresh
// HTTP process per fixture, retaining the production limits without exemptions.
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { createPool } from "../../core/src/db.ts";
import { run_migrations } from "../../core/src/migrate.ts";
const url = new URL(process.env.STATUS_PAGE_TEST_DATABASE_URL ?? "");
const control = createPool(url.toString()),
  name = "web_browser_" + randomUUID().replaceAll("-", "");
let db, child;
async function stop() {
  if (child) {
    const current = child;
    child = undefined;
    current.kill("SIGTERM");
    await once(current, "exit");
  }
}
try {
  await control.query(`CREATE DATABASE ${name}`);
  url.pathname = "/" + name;
  db = createPool(url.toString());
  await run_migrations(db);
  const env = {
    ...process.env,
    DATABASE_URL: url.toString(),
    STATUS_PAGE_ADMIN_TOKEN: "browser-test-admin-token",
    ADMIN_DIR: resolve("admin/build"),
    PUBLIC_STATIC_DIR: resolve("public/static"),
    PORT: "0",
    HOST: "127.0.0.1",
    PGHOST: url.hostname,
    PGPORT: url.port || "5432",
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: name,
  };
  const groups = [
    ["empty-state", []],
    ["contracts", []],
    [
      "populated",
      [
        "s3",
        "s4",
        "s5",
        "s6",
        "s4_past_scheduled",
        "s4_past_completed",
        "s4_past_inprogress",
      ],
    ],
    ["rate-limit", []],
  ];
  for (const [spec, vars] of groups) {
    for (const [file, args] of [
      ["db/seed.sql", []],
      ["db/states.sql", vars.flatMap((v) => ["-v", v + "=1"])],
    ]) {
      const result = spawnSync(
        "psql",
        ["-v", "ON_ERROR_STOP=1", "-q", ...args],
        { env, input: await readFile(file), encoding: "utf8" },
      );
      if (result.status !== 0)
        throw new Error("Fixture failed: " + result.stderr);
    }
    child = spawn(process.execPath, ["web/build/index-http.js"], {
      env,
      stdio: ["ignore", "pipe", "inherit"],
    });
    const origin = await new Promise((resolve, reject) => {
      let output = "";
      const timer = setTimeout(
        () => reject(new Error("HTTP startup timeout")),
        10000,
      );
      child.stdout.on("data", (data) => {
        output += data;
        const match = /listening on 127\.0\.0\.1:(\d+)/.exec(output);
        if (match) {
          clearTimeout(timer);
          resolve("http://127.0.0.1:" + match[1]);
        }
      });
      child.once("exit", () => {
        clearTimeout(timer);
        reject(new Error("HTTP exited early"));
      });
    });
    console.log(`Public browser fixture: ${spec}`);
    const test = spawn(
      process.execPath,
      [
        createRequire(import.meta.url).resolve("@playwright/test/cli"),
        "test",
        `e2e/${spec}.spec.ts`,
        "--reporter=line",
      ],
      {
        cwd: "web",
        env: { ...env, PUBLIC_BASE_URL: origin },
        stdio: "inherit",
      },
    );
    const [code] = await once(test, "exit");
    await stop();
    if (code !== 0) throw new Error(`Public browser suite failed: ${spec}`);
  }
} finally {
  await stop();
  await db?.end();
  await control.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await control.end();
}
