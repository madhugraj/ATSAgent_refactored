// Parity check for the sync procedure (phase-1 review C2): every file
// tracked in the source repo at SOURCE_SHA must exist in this repo at its
// new path, or appear on the written exclusion list
// (docs/refactor/sync-exclusions.txt). Exits 1 on any gap.
//
// Usage: node parity.mjs <source-repo> [--ref <ref>] [--cutover]
//   Reads the source tree at --ref (default SOURCE_REF, ruling 38:
//   origin/dev/combined), so a shared no-checkout clone works.
//   --cutover (Phase 10 gate): also fails while any live infra/k8s manifest
//   is still pending Helm conversion (ruling 27), or while any live
//   drizzle/pg-migrations file is missing from packages/db or differs from it
//   (same name, same content hash; ruling 38), or while live's branch tip
//   (ls-remote) differs from docs/refactor/SOURCE_SHA (the freeze check).
import { execSync } from "node:child_process";
import fs from "node:fs";
import { SOURCE_REF } from "./source-ref.mjs";

const SRC = process.argv
  .slice(2)
  .find((a, i, all) => !a.startsWith("--") && all[i - 1] !== "--ref");
const CUTOVER = process.argv.includes("--cutover");
if (!SRC) {
  console.error("usage: node parity.mjs <source-checkout-at-SOURCE_SHA>");
  process.exit(2);
}

const git = (dir, cmd) =>
  execSync(`git -C ${dir} ${cmd}`, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const refArg = process.argv.indexOf("--ref");
const REF = refArg > 0 ? process.argv[refArg + 1] : SOURCE_REF;
const SRC_SHA = git(SRC, `rev-parse ${REF}`).trim();
const sourceFiles = git(SRC, `ls-tree -r --name-only ${SRC_SHA}`)
  .trim()
  .split("\n")
  .filter(Boolean);
const newFiles = new Set(git(process.cwd(), "ls-files").trim().split("\n").filter(Boolean));

/**
 * old path -> new path. Everything the bootstrap moved: the app tree into
 * apps/web/, scripts/ to the root, .githooks to the root. Source root
 * dotfiles/config ride with the app.
 */
const mapPath = (p) => {
  if (p === "bun.lock") return "bun.lock"; // replaced by the root lockfile
  // moved to the repo root during bootstrap (configs consolidated, Phase 1)
  if ([".env.example", ".prettierrc", ".prettierignore", "eslint.config.js"].includes(p)) return p;
  if (p === ".github/dependabot.yml" || p === ".github/workflows/ci.yml") return p;
  if (p.startsWith("scripts/")) return p; // root scripts
  if (p === ".githooks/pre-commit") return p; // root hooks
  if (p.startsWith("infra/helm/")) return p; // Phase 8: charts at the repo root (#87)
  return `apps/web/${p}`;
};

/** Source paths intentionally not copied, with the reason (review C2). */
const EXCLUDED = {
  ".env":
    "vestigial Lovable/Supabase values; Lovable decoupled 2026-10-05 (roadmap.md); never tracked here",
  ".github/workflows/deploy.yml": "deploy wiring moves in Phase 8 (deviation 7)",
  ".github/workflows/deploy-gke.yml": "deploy wiring moves in Phase 8 (deviation 7)",
  ".github/workflows/fix-drift.yml":
    "live-repo release process (compares its dev/combined branch); no such branch here",
  "test_data/Mobile_Application_Developer_JD.docx":
    "refactor rule 5: never copy test_data/; fixture, unreferenced by the suite (89/89 green without it)",
  "test_data/Offer Letter - Template.pdf":
    "refactor rule 5: never copy test_data/; fixture, unreferenced by the suite (89/89 green without it)",
  "docs/release-notes/2026-12-15.md":
    "public repo: names the production host, Helm release, namespace, database owner role and revision numbers; withheld at sync 30d0f1f pending the product owner",
};

/**
 * Ruling 27: live's raw k8s manifests are deployed through the Helm chart,
 * never copied. A manifest counts only once Dev 3's conversion has landed:
 * list it here with the chart templates that render it (each must exist).
 * Every other live infra/k8s file is "pending Helm conversion (Dev 3)",
 * reported separately, and fails --cutover.
 */
const HELM_CONVERTED = {
  "infra/k8s/cronjobs.yaml": ["infra/helm/ats-agent/templates/cronjobs.yaml"], // #108
};

/**
 * Ruling 28: objects running in ats-agent-prod that no live source file
 * describes (applied by hand; found by the Phase 8 inventory, #109). Each
 * names the chart template that must render it; it stays pending, and fails
 * --cutover, until that template exists here.
 */
const PROD_ONLY_OBJECTS = {
  "Deployment/ats-agent-minio": "infra/helm/ats-agent/templates/minio.yaml",
};

/**
 * Prod objects intentionally NOT carried into the chart (PR #114 review).
 * Each records why. `ackedBy` stays empty until the product owner confirms the
 * decision, and --cutover fails while any entry is unacknowledged, so nothing
 * is dropped silently.
 */
const EXCLUDED_PROD_OBJECTS = {
  "CronJob/backfill-role-closed": {
    reason: "one-shot backfill; deleted from prod before inventory; run outcome unconfirmed",
    ackedBy: "", // product owner: name + date once the backfill is confirmed successful
  },
};

/** old_path -> new_path for every moved file (docs/refactor/inventory.csv). */
const movedTo = new Map(
  fs
    .readFileSync(new URL("../../docs/refactor/inventory.csv", import.meta.url), "utf8")
    .trim()
    .split("\n")
    .slice(1)
    .map((l) => l.split(","))
    .filter((r) => r[3] === "moved")
    .map((r) => [r[0], r[4]]),
);
const missing = [];
const reasons = new Set();
const pendingHelm = [];
let helmConverted = 0;
for (const f of sourceFiles) {
  if (EXCLUDED[f]) {
    reasons.add(f);
    continue;
  }
  if (f.startsWith("infra/k8s/")) {
    const templates = HELM_CONVERTED[f];
    if (!templates) pendingHelm.push(f);
    else {
      const absent = templates.filter((t) => !newFiles.has(t));
      if (absent.length) missing.push(`${f}  ->  Helm templates absent: ${absent.join(", ")}`);
      else helmConverted++;
    }
    continue;
  }
  const target = mapPath(f);
  if (target && newFiles.has(target)) continue;
  // Perf evidence: b330f00 (2026-12-14) renamed live's customer-named folder to pilot/
  // (the public repo must not name the customer), so match it without spelling it out.
  const evidence = f.match(/^docs\/perf-evidence\/[^/]+\/(ev-[\w-]+\.json)$/);
  if (evidence && newFiles.has(`apps/web/docs/perf-evidence/pilot/${evidence[1]}`)) continue;
  // Moved since bootstrap: the inventory (observed, kept fresh in CI) records
  // the package path; migrations/drizzle live in packages/db.
  const moved = movedTo.get(f) ?? (f.startsWith("drizzle/") ? `packages/db/${f}` : null);
  if (moved && (newFiles.has(moved) || moved.startsWith("@ats/"))) continue;
  // Phase 1–6 relocations outside src/: the extension app, and scripts tests/
  // tools that moved into their package (packages/<pkg>/test|scripts), found
  // by unique basename.
  if (f.startsWith("extension/") && newFiles.has(`apps/${f}`)) continue;
  if (f.startsWith("scripts/")) {
    const base = f.slice("scripts/".length);
    if (
      [...newFiles].some(
        (n) => /^packages\/[^/]+\/(test|scripts)\//.test(n) && n.endsWith(`/${base}`),
      )
    )
      continue;
  }
  missing.push(`${f}  ->  ${moved ?? target ?? "(dropped)"}`);
}

const exclusionList = new URL("../../docs/refactor/sync-exclusions.txt", import.meta.url).pathname;
fs.writeFileSync(
  exclusionList,
  [
    "# Source paths (at SOURCE_SHA) intentionally not in this repo. parity.mjs reads this list.",
    ...Object.entries(EXCLUDED).map(([f, why]) => `${f}  # ${why}`),
  ].join("\n") + "\n",
);

const pendingProd = Object.entries(PROD_ONLY_OBJECTS)
  .filter(([, template]) => !newFiles.has(template))
  .map(([obj, template]) => `${obj} (prod-only, ruling 28) -> ${template}`);
const pending = [...pendingHelm, ...pendingProd];
console.log(
  `parity: ${sourceFiles.length} source files -> ` +
    `${sourceFiles.length - missing.length - reasons.size - pendingHelm.length} matched ` +
    `(${helmConverted} via Helm), ${reasons.size} excluded, ` +
    `${pendingHelm.length} pending Helm conversion (Dev 3), ${pendingProd.length} prod-only objects pending, ` +
    `${missing.length} missing`,
);
if (pending.length) {
  console.error("\nPENDING HELM CONVERSION (Dev 3, ruling 27; not deployed by the chart yet):");
  for (const f of pending) console.error("  " + f);
}
if (missing.length) {
  console.error("\nMISSING (in source, not on the exclusion list, absent at the new path):");
  for (const m of missing) console.error("  " + m);
  process.exit(1);
}
// Ruling 38: every live migration must exist in packages/db with the same
// content (git blob hash), so prod's schema history is carried exactly.
const LIVE_MIG = "drizzle/pg-migrations/";
const OUR_MIG = "packages/db/drizzle/pg-migrations/";
const blobs = (dir, treeish, prefix) =>
  new Map(
    git(dir, `ls-tree -r ${treeish} -- ${prefix}`)
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [meta, file] = l.split("\t");
        return [file.slice(prefix.length), meta.split(" ")[2]];
      })
      .filter(([f]) => f.endsWith(".sql")),
  );
const liveMig = blobs(SRC, SRC_SHA, LIVE_MIG);
const ourMig = new Map(
  [...blobs(process.cwd(), "HEAD", OUR_MIG).keys()].map((f) => [
    f,
    git(process.cwd(), `hash-object ${OUR_MIG}${f}`).trim(),
  ]),
);
const migGaps = [];
for (const [f, hash] of liveMig) {
  if (!ourMig.has(f)) migGaps.push(`${f}: missing from ${OUR_MIG}`);
  else if (ourMig.get(f) !== hash) migGaps.push(`${f}: content differs from live`);
}
console.log(
  `migrations: ${liveMig.size} live at ${REF} (${SRC_SHA.slice(0, 7)}), ${migGaps.length} missing/different`,
);
if (migGaps.length) {
  console.error("\nMIGRATIONS NOT CARRIED EXACTLY (ruling 38):");
  for (const g of migGaps) console.error("  " + g);
}
if (CUTOVER && migGaps.length) {
  console.error(`\ncut-over blocked: ${migGaps.length} live migration(s) missing or different`);
  process.exit(1);
}
// Freeze check (product owner, 2026-12-11): live dev/combined is frozen until
// cut-over at docs/refactor/SOURCE_SHA. --cutover asks the live remote for the
// branch tip (ls-remote, so a stale clone cannot hide a change) and fails if
// it moved.
const SOURCE_SHA = fs
  .readFileSync(new URL("../../docs/refactor/SOURCE_SHA", import.meta.url), "utf8")
  .trim();
if (CUTOVER) {
  const branch = REF.replace(/^origin\//, "");
  let tip = "";
  try {
    tip = git(SRC, `ls-remote origin refs/heads/${branch}`).trim().split(/\s+/)[0] ?? "";
  } catch {
    tip = "";
  }
  if (tip !== SOURCE_SHA) {
    console.error(
      `\ncut-over blocked: live ${branch} tip is ${tip || "(unreachable)"}, not the synced SOURCE_SHA ${SOURCE_SHA}. Live changed during the freeze: sync again.`,
    );
    process.exit(1);
  }
  console.log(`freeze: live ${branch} tip = SOURCE_SHA ${SOURCE_SHA.slice(0, 7)}`);
}
const unacked = Object.entries(EXCLUDED_PROD_OBJECTS)
  .filter(([, e]) => !e.ackedBy.trim())
  .map(([obj, e]) => `${obj}: ${e.reason}`);
if (unacked.length) {
  console.error("\nPROD OBJECTS NOT CARRIED, awaiting product-owner acknowledgement (ackedBy):");
  for (const u of unacked) console.error("  " + u);
}
if (CUTOVER && unacked.length) {
  console.error(`\ncut-over blocked: ${unacked.length} prod exclusion(s) not acknowledged`);
  process.exit(1);
}
if (CUTOVER && pending.length) {
  console.error(
    `\ncut-over blocked: ${pending.length} live k8s object(s)/manifest(s) not in the chart`,
  );
  process.exit(1);
}
console.log(
  pending.length ? "ok — parity (Helm conversions pending; --cutover fails)" : "ok — full parity",
);
