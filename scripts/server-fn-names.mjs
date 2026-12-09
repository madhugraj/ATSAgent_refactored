/**
 * Post-build: production server-function ids are sha256 hashes, so the request
 * log can't name them. Read the build's server-fn manifest and write
 * .output/server/server-fn-names.json ({ hash: "module.function" }), which
 * src/server/http-metrics.ts loads for the `server_fn_name` log field.
 */
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

// The resolver manifest sits in .output/server/_ssr (live's build) or in
// .output/server itself with ./_ssr/ importers (this monorepo's build): scan both.
const dirs = [".output/server/_ssr", ".output/server"].filter((d) => existsSync(d));
if (!dirs.length) {
  console.error("server-fn-names: no build output, skipped");
  process.exit(0);
}
const names = {};
const entry =
  /"([0-9a-f]{64})": \{\s*functionName: "([^"]+)",\s*importer: \(\) => import\("\.\/(?:_ssr\/)?([^"]+?)-[A-Za-z0-9_-]+\.mjs"\)/g;
for (const dir of dirs)
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".mjs"))) {
    const src = readFileSync(join(dir, f), "utf8");
    if (!src.includes("functionName:")) continue;
    for (const [, hash, fn, mod] of src.matchAll(entry))
      names[hash] =
        `${mod.replace(/\.functions$/, "")}.${fn.replace(/_createServerFn_handler$/, "")}`;
  }
writeFileSync(".output/server/server-fn-names.json", JSON.stringify(names));
console.log(`server-fn-names: ${Object.keys(names).length} functions`);
