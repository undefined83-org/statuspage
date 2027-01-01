// Runs while the image is built, against the files that ship: every package a workspace depends on must be found in
// the version package-lock.json names. npm puts a second version of a package into <workspace>/node_modules, and a
// Dockerfile that does not copy that folder would start the server with the other version.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2] ?? "/app";
const read = (...path) => JSON.parse(readFileSync(join(root, ...path), "utf8"));
const locked = read("package-lock.json").packages;
const wrong = [];
let checked = 0;

for (const workspace of ["core", "service", "web"]) {
  for (const name of Object.keys(read(workspace, "package.json").dependencies ?? {})) {
    const places = [`${workspace}/node_modules/${name}`, `node_modules/${name}`];
    const want = places.map((place) => locked[place]).find(Boolean);
    if (want?.link) continue; // another workspace
    const found = places.find((place) => existsSync(join(root, place, "package.json")));
    const version = found && read(found, "package.json").version;
    checked += 1;
    if (!want || version !== want.version)
      wrong.push(`${workspace} needs ${name} ${want?.version ?? "(not in the lockfile)"}, the image has ${version ?? "none"}`);
  }
}

if (wrong.length || !checked) {
  console.error(wrong.join("\n") || "no packages found to check");
  process.exit(1);
}
console.log(`${checked} packages match the lockfile`);
