/**
 * System scope bypasses row-level security, so its call sites are an
 * allow-list (docs/security/rls-design.md §2b). CI fails when `withSystem(`
 * appears in a new file or more often than listed, or `systemDb` is used
 * outside the database module. Removing call sites never fails; lower the
 * count here when you do.
 *
 *   bun scripts/check-system-scope.ts
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * file → maximum `withSystem(` calls. Keep in step with rls-design.md §2b.
 * Re-keyed to the refactored layout (map §11 ruling 40): live's 14 calls in 8
 * files are the same 14 calls here; live's file is noted on each line.
 */
const WITH_SYSTEM: Record<string, number> = {
  "packages/platform-http/src/server/pipeline.ts": 1, // live src/server.ts: /api/public, /api/auth
  "apps/web/src/server/agent-api.server.ts": 1, // live src/server.ts: hosted agent API
  "packages/auth/src/server/core.ts": 1, // live auth.middleware: activeOrgOf
  "apps/web/src/lib/auth.middleware.ts": 1, // requirePlatformAdmin
  "packages/db/src/server/link-scope.ts": 1, // token → organisation lookup
  "apps/web/src/lib/org.functions.ts": 3, // invitation lookup, claimInvite, createOrganization
  "apps/web/src/lib/pool-list.server.ts": 2, // shared-pool reads
  "apps/web/src/lib/queries.functions.ts": 2, // shared-pool reads
  "apps/web/src/server/agents/runtime.server.ts": 1, // release this process's runs on shutdown
  "apps/web/src/server/voice/worker.ts": 1, // claims due calls across organisations
};
const SYSTEM_DB = new Set(["packages/db/src/server/db.ts", "packages/db/src/server/rls-shadow.ts"]);
const DEFINES = "packages/db/src/server/org-scope.ts";

function* files(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* files(p);
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) yield p;
  }
}

const problems: string[] = [];
const ROOTS = [
  "apps/web/src",
  ...readdirSync("packages").map((p) => join("packages", p, "src")),
].filter((d) => {
  try {
    return statSync(d).isDirectory();
  } catch {
    return false;
  }
});
for (const f of ROOTS.flatMap((r) => [...files(r)])) {
  if (f === DEFINES) continue;
  const text = readFileSync(f, "utf8");
  const n = text.match(/\bwithSystem\(/g)?.length ?? 0;
  if (n > (WITH_SYSTEM[f] ?? 0))
    problems.push(`${f}: ${n} withSystem( call(s), allowed ${WITH_SYSTEM[f] ?? 0}`);
  if (/\bsystemDb\b/.test(text) && !SYSTEM_DB.has(f)) problems.push(`${f}: uses systemDb`);
}

if (problems.length) {
  console.error("System scope outside the allow-list (docs/security/rls-design.md §2b):");
  for (const p of problems) console.error(`  ${p}`);
  console.error("Prefer withOrg(row.orgId). If the work is truly cross-organisation, add it to");
  console.error("§2b and to scripts/check-system-scope.ts in the same change, for review.");
  process.exit(1);
}
console.log("System scope call sites match the allow-list.");
