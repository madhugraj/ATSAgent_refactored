// Pre-upgrade guard (cut-over runbook §, reviewer-approved 2026-12-11): the
// database must never be ahead of the image. If pg_migrations records a name
// this image does not ship, the schema has changes this code does not know
// about, so the migrate job (and the release behind it) stops before applying
// anything.

/**
 * Names production recorded under an older number before the monorepo
 * renumbered them: the same SQL ships under the new name. Each entry is valid
 * only while its replacement file ships in the image.
 */
export const RENUMBERED = Object.freeze({
  "0046_org_agreements.sql": "0052_org_agreements.sql",
  "0068_panel_directory.sql": "0070_panel_directory.sql",
  "0094_candidate_identity.sql": "0095_candidate_identity.sql",
});

/**
 * Applied migration names the image does not ship (after the renumbered
 * allowlist). Empty means the image knows every change in the database.
 * @param {Iterable<string>} applied names recorded in pg_migrations
 * @param {Iterable<string>} shipped .sql file names in the image
 * @returns {string[]} sorted unknown names
 */
export function unknownMigrations(applied, shipped) {
  const ships = new Set(shipped);
  const unknown = [];
  for (const name of applied) {
    if (ships.has(name)) continue;
    const renamed = RENUMBERED[name];
    if (renamed && ships.has(renamed)) continue;
    unknown.push(name);
  }
  return unknown.sort();
}

// CLI, no database connection: compare a list of applied names (one per line on
// stdin, e.g. from a read-only psql on the standby) with the files this
// checkout ships. Exit 2 if the database is ahead.
//   kubectl -n ats-agent-prod exec ats-agent-db-1 -- psql -At -d scouts \
//     -c 'select name from pg_migrations' | node packages/db/scripts/migration-guard.mjs
// Compare real paths: on macOS /tmp is a symlink to /private/tmp, so comparing
// the URL to argv[1] as given silently skipped the check (exit 0, a false pass).
const { realpathSync } = await import("node:fs");
const { fileURLToPath: toPath } = await import("node:url");
const invokedDirectly = (() => {
  try {
    return (
      !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(toPath(import.meta.url))
    );
  } catch {
    return false;
  }
})();
if (invokedDirectly) {
  const { readdirSync, readFileSync } = await import("node:fs");
  const { dirname, join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "drizzle", "pg-migrations");
  const shipped = readdirSync(dir).filter((f) => f.endsWith(".sql"));
  const applied = readFileSync(0, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (!applied.length) {
    console.error("no applied names on stdin: refusing to pass an empty list");
    process.exit(1);
  }
  const unknown = unknownMigrations(applied, shipped);
  if (unknown.length) {
    console.error(
      `REFUSING: the database has ${unknown.length} migration(s) this checkout does not ship:`,
    );
    for (const name of unknown) console.error(`  ${name}`);
    process.exit(2);
  }
  const pending = shipped.filter((f) => !applied.includes(f));
  console.log(
    `ok: ${applied.length} applied, none unknown; ${pending.length} pending in this checkout`,
  );
}
