// docs/refactor/inventory.csv: every file in the source graph (scripts/refactor/
// graph.json, the live repo at SOURCE_SHA; graph.mjs writes it, and sync.mjs
// regenerates it on every real sync) with where it lives in THIS repo.
//
//   old_path,new_package,entry,status,new_path
//
// status = moved   — the file already left apps/web: read from its SHIM at the
//                    old path (export * from "@ats/<pkg>/<entry>") or found
//                    under packages/ (no shim left);
//          planned — still in apps/web; package + entry from domains.mjs.
//
// Usage: node inventory.mjs            write the CSV (exit 1 on unmapped files)
//        node inventory.mjs --check    exit 1 if the committed CSV is stale
// The scripts test inventory-fresh.test.ts runs --check in CI.
import fs from "node:fs";
import path from "node:path";
import { domainOf, entryOf } from "./domains.mjs";

const ROOT = new URL("../../", import.meta.url).pathname;
export const CSV_PATH = path.join(ROOT, "docs/refactor/inventory.csv");
const GRAPH_PATH = path.join(ROOT, "scripts/refactor/graph.json");

const exists = (p) => fs.existsSync(path.join(ROOT, p));
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

/** packages/<pkg>/src/<entry>/... → { pkg, entry } */
const fromPackagePath = (p) => {
  const m = p.match(/^packages\/([^/]+)\/src\/(shared|server)\//);
  return m ? { pkg: m[1], entry: m[2] } : { pkg: p.split("/")[1], entry: "server" };
};

/** Every tracked-looking source file under packages/*\/src (no node_modules). */
let packageFiles = null;
const listPackageFiles = () => {
  if (packageFiles) return packageFiles;
  packageFiles = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(path.join(ROOT, d), { withFileTypes: true })) {
      if (e.name === "node_modules") continue;
      const p = `${d}/${e.name}`;
      if (e.isDirectory()) walk(p);
      else if (/\.(tsx?|mjs)$/.test(e.name)) packageFiles.push(p);
    }
  };
  for (const pkg of fs.readdirSync(path.join(ROOT, "packages")))
    if (exists(`packages/${pkg}/src`)) walk(`packages/${pkg}/src`);
  return packageFiles;
};

/** A moved file without a shim: same path tail under a package, else a unique basename. */
const findMoved = (f) => {
  const tail = f.replace(/^src\/(lib|server)\//, "").replace(/^drizzle\//, "");
  const files = listPackageFiles();
  const byTail = files.filter(
    (p) =>
      p.endsWith(`/src/${tail}`) || (/\/src\/(shared|server)\//.test(p) && p.endsWith(`/${tail}`)),
  );
  if (byTail.length === 1) return byTail[0];
  const base = path.basename(f);
  const byBase = files.filter((p) => path.basename(p) === base);
  return byBase.length === 1 ? byBase[0] : null;
};

export function buildInventory(graph = JSON.parse(fs.readFileSync(GRAPH_PATH, "utf8"))) {
  const rows = [];
  const unmapped = [];
  const lost = [];
  for (const f of Object.keys(graph).sort()) {
    const appPath = `apps/web/${f}`;
    if (exists(appPath)) {
      const shim = read(appPath).slice(0, 600);
      const m =
        /^\/\/ SHIM/m.test(shim) && shim.match(/export \* from "@ats\/([^/"]+)\/(shared|server)"/);
      if (m) {
        const file = findMoved(f);
        const inPkg = file && file.startsWith(`packages/${m[1]}/src/${m[2]}/`);
        rows.push([f, m[1], m[2], "moved", inPkg ? file : `@ats/${m[1]}/${m[2]}`]);
        continue;
      }
      const pkg = domainOf(f);
      if (pkg === "UNMAPPED") unmapped.push(f);
      else rows.push([f, pkg, entryOf(f), "planned", appPath]);
      continue;
    }
    const moved = findMoved(f);
    if (!moved) {
      lost.push(f);
      continue;
    }
    const { pkg, entry } = fromPackagePath(moved);
    rows.push([f, pkg, entry, "moved", moved]);
  }
  const csv =
    "old_path,new_package,entry,status,new_path\n" + rows.map((r) => r.join(",")).join("\n") + "\n";
  return { csv, rows, unmapped, lost };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { csv, rows, unmapped, lost } = buildInventory();
  const moved = rows.filter((r) => r[3] === "moved").length;
  if (process.argv.includes("--check")) {
    const committed = fs.existsSync(CSV_PATH) ? fs.readFileSync(CSV_PATH, "utf8") : "";
    if (committed !== csv) {
      console.error(
        "inventory.csv is stale: run `node scripts/refactor/inventory.mjs` and commit the result",
      );
      process.exit(1);
    }
    console.log(`inventory.csv fresh (${rows.length} rows, ${moved} moved)`);
    process.exit(unmapped.length || lost.length ? 1 : 0);
  }
  fs.writeFileSync(CSV_PATH, csv);
  console.log(
    `inventory: ${rows.length} mapped (${moved} moved, ${rows.length - moved} planned), ` +
      `${unmapped.length} unmapped, ${lost.length} not found`,
  );
  if (unmapped.length) console.error("UNMAPPED FILES:\n  " + unmapped.join("\n  "));
  if (lost.length)
    console.error("NOT FOUND (gone from apps/web, no package copy):\n  " + lost.join("\n  "));
  if (unmapped.length || lost.length) process.exit(1);
}
