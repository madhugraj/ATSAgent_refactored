// Parity check for the sync procedure (phase-1 review C2): every file
// tracked in the source repo at SOURCE_SHA must exist in this repo at its
// new path, or appear on the written exclusion list
// (docs/refactor/sync-exclusions.txt). Exits 1 on any gap.
//
// Usage: node parity.mjs <source-checkout> [--cutover]
//   --cutover (Phase 10 gate): also fails while any live infra/k8s manifest
//   is still pending Helm conversion (ruling 27).
import { execSync } from "node:child_process";
import fs from "node:fs";

const SRC = process.argv.slice(2).find((a) => !a.startsWith("--"));
const CUTOVER = process.argv.includes("--cutover");
if (!SRC) {
  console.error("usage: node parity.mjs <source-checkout-at-SOURCE_SHA>");
  process.exit(2);
}

const git = (dir, cmd) =>
  execSync(`git -C ${dir} ${cmd}`, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const sourceFiles = git(SRC, "ls-files").trim().split("\n").filter(Boolean);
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
  if (!target || !newFiles.has(target)) missing.push(`${f}  ->  ${target ?? "(dropped)"}`);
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
