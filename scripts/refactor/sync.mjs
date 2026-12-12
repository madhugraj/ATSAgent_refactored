// Path-mapped sync from the live repo (restart plan 2026-12-09, step 1).
//
// Replays the NET per-file diff SOURCE_SHA -> <live ref> onto this repo,
// rewriting every path to the file's current home:
//   1. bootstrap map (parity.mjs): scripts/ + root configs stay, the rest -> apps/web/
//   2. move map: git rename/copy detection over this repo's history since the
//      bootstrap commit. A copy only counts when the old path is now a shim
//      ("// SHIM") or gone, so shims at old paths resolve to the new home.
//   3. directory moves: a NEW file whose live directory was moved wholesale
//      follows it (e.g. drizzle/pg-migrations -> packages/db/drizzle/pg-migrations).
// Modified files are merged with `git merge-file` (3-way: ours / SOURCE_SHA / live).
// New files land at their mapped path (app-side by default) and the report
// names their domain per domains.mjs. Deleted files are removed only when ours
// still equals the base.
//
// Usage (from the repo root, on a sync branch):
//   node scripts/refactor/sync.mjs --live ../ATSAgent [--to origin/dev/combined] [--dry-run]
//   (default --to is SOURCE_REF, ruling 38: origin/dev/combined)
// Writes docs/refactor/sync-reports/<from>..<to>.md and, unless --dry-run,
// moves docs/refactor/SOURCE_SHA to the synced SHA. Re-runnable: run it every
// 2–3 days; each run only replays SOURCE_SHA -> live HEAD.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { domainOf } from "./domains.mjs";
import { SOURCE_REF } from "./source-ref.mjs";

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};
const LIVE = path.resolve(opt("live", "../ATSAgent"));
const TO_REF = opt("to", SOURCE_REF);
const DRY = args.includes("--dry-run");
const ROOT = process.cwd();
const BOOTSTRAP = "653ef1f"; // "Phase 1: bootstrap the monorepo at SOURCE_SHA dcb6a4b"

const git = (dir, ...a) =>
  execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
const gitBuf = (dir, ...a) =>
  execFileSync("git", ["-C", dir, ...a], { maxBuffer: 256 * 1024 * 1024 });

const shaFile = path.join(ROOT, "docs/refactor/SOURCE_SHA");
const FROM = fs.readFileSync(shaFile, "utf8").trim();
const TO = git(LIVE, "rev-parse", TO_REF).trim();
if (FROM === TO && !args.includes("--rewrite-scripts")) {
  console.log(`sync: already at ${TO.slice(0, 7)}`);
  process.exit(0);
}

// ---- exclusions (rule 5 + sync-exclusions.txt) ---------------------------
const exclusions = fs
  .readFileSync(path.join(ROOT, "docs/refactor/sync-exclusions.txt"), "utf8")
  .split("\n")
  .map((l) => l.replace(/#.*/, "").trim())
  .filter(Boolean);
const EXCLUDE_RE =
  /^(ai_interviewer\/|test_data\/|SECURITY_AUDIT_REPORT|\.env(?!\.example)|node_modules\/|\.output\/)/;
const excluded = (f) => exclusions.includes(f) || EXCLUDE_RE.test(f);

// ---- 1. bootstrap map (same as parity.mjs) -------------------------------
const ROOT_FILES = new Set([
  ".env.example",
  ".prettierrc",
  ".prettierignore",
  "eslint.config.js",
  "bun.lock",
  ".github/dependabot.yml",
  ".github/workflows/ci.yml",
  ".githooks/pre-commit",
]);
const bootstrapPath = (p) =>
  ROOT_FILES.has(p) ||
  p.startsWith("scripts/") ||
  p.startsWith(".github/") ||
  p.startsWith("infra/helm/") // Phase 8: charts live at the repo root (#87)
    ? p
    : `apps/web/${p}`;

// ---- 2. move map from this repo's history -------------------------------
const exists = (p) => fs.existsSync(path.join(ROOT, p));
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const isShim = (p) => exists(p) && /^\/\/ SHIM/m.test(read(p).slice(0, 400));

// ---- script path rewrite (also: --rewrite-scripts re-applies it to every
// tracked scripts/ file, e.g. after fixing a rule; idempotent) -------------
const SHIM_TARGET = /^\/\/ SHIM[^\n]*\n(?:\/\/[^\n]*\n)*export \* from "([^"]+)";\s*$/;
const resolveSrc = (p) => {
  const base = `apps/web/src/${p}`;
  for (const c of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`])
    if (exists(c) && fs.statSync(path.join(ROOT, c)).isFile()) return c;
  return null;
};
const rewriteScriptPaths = (s, file) => {
  // scripts/x.ts -> "../", scripts/evals/x.ts -> "../../"
  const up = "../".repeat(file.split("/").length - 1);
  const esc = up.replace(/\./g, "\\.");
  return (
    s
      // module specifiers "<up>src/<p>": shim -> its target, else apps/web/src
      .replace(new RegExp(`(["'\`])${esc}src/([^"'\`]+?)\\1`, "g"), (_, q, p) => {
        const plain = /^[\w./-]+$/.test(p);
        const f = plain && resolveSrc(p);
        const m = f && read(f).match(SHIM_TARGET);
        return m ? `${q}${m[1]}${q}` : `${q}${up}apps/web/src/${p}${q}`;
      })
      // "<up>drizzle/<p>" -> apps/web/drizzle (the schema shim the suite uses)
      .replace(new RegExp(`(["'\`])${esc}drizzle/`, "g"), `$1${up}apps/web/drizzle/`)
      // cwd-relative file reads of the app tree: fs.*("src/…"), join("src/…")
      .replace(
        /((?:readFileSync|readdirSync|existsSync|statSync|join|resolve)\(\s*)(["'`])(src|drizzle)\//g,
        "$1$2apps/web/$3/",
      )
      // an app path whose module moved with no shim left: follow the move map
      .replace(new RegExp(`(["'\`])${esc}apps/web/src/([\\w./-]+)\\1`, "g"), (all, q, p) => {
        if (resolveSrc(p)) return all;
        for (const ext of [".ts", ".tsx", "/index.ts"]) {
          const r = resolve(`apps/web/src/${p}${ext}`);
          if (r !== `apps/web/src/${p}${ext}` && exists(r))
            return `${q}${up}${r.replace(/(\/index)?\.tsx?$/, "")}${q}`;
        }
        return all;
      })
      // a source read (lockdown tests) of a file that is now a shim: read the new home
      .replace(
        /(readFileSync\(\s*)(["'`])(apps\/web\/src\/[\w./-]+\.tsx?)\2/g,
        (all, pre, q, p) => {
          const r = resolve(p);
          return r !== p && exists(r) ? `${pre}${q}${r}${q}` : all;
        },
      )
      // migrations moved with @ats/db
      .replace(/apps\/web\/drizzle\/pg-migrations\//g, "packages/db/drizzle/pg-migrations/")
  );
};

const moves = new Map(); // old -> new (latest wins; chains resolved below)
const log = git(
  ROOT,
  "log",
  "--reverse",
  "-M",
  "-C",
  "--name-status",
  "--format=@%H",
  `${BOOTSTRAP}..HEAD`,
);
for (const line of log.split("\n")) {
  const m = line.match(/^([RC])\d*\t(.+)\t(.+)$/);
  if (!m) continue;
  const [, kind, from, to] = m;
  if (kind === "C" && exists(from) && !isShim(from)) continue; // a real copy, not a move
  if (from !== to) moves.set(from, to);
}
const resolve = (p) => {
  const seen = new Set();
  let cur = p;
  while ((!exists(cur) || isShim(cur)) && moves.has(cur) && !seen.has(cur)) {
    seen.add(cur);
    cur = moves.get(cur);
  }
  return cur;
};

if (args.includes("--rewrite-scripts")) {
  const files = git(ROOT, "ls-files", "scripts")
    .split("\n")
    .filter((f) => /\.(ts|tsx|mjs|js)$/.test(f) && !f.startsWith("scripts/refactor/"));
  let n = 0;
  for (const f of files) {
    const s = read(f);
    const out = rewriteScriptPaths(s, f);
    if (out !== s) (fs.writeFileSync(path.join(ROOT, f), out), n++);
  }
  console.log(`rewrote ${n} scripts/ files`);
  process.exit(0);
}

// ---- 3. directory moves for new files -----------------------------------
// A live dir counts as moved when nothing real is left at its bootstrap path
// and its moved files share one new dir.
const dirMove = (p) => {
  for (let dir = path.dirname(p); dir !== "." && dir !== "apps/web"; dir = path.dirname(dir)) {
    const targets = new Map();
    let staying = 0;
    for (const [from, to] of moves) {
      if (path.dirname(from) !== dir) continue;
      if (exists(from) && !isShim(from)) staying++;
      else {
        const d = path.dirname(resolve(from));
        targets.set(d, (targets.get(d) || 0) + 1);
      }
    }
    const live = exists(dir)
      ? fs.readdirSync(path.join(ROOT, dir)).filter((f) => {
          const q = `${dir}/${f}`;
          return fs.statSync(path.join(ROOT, q)).isFile() && !isShim(q);
        }).length
      : 0;
    if (targets.size === 1 && staying === 0 && live === 0) {
      const [newDir] = targets.keys();
      return path.join(newDir, path.relative(dir, p));
    }
  }
  return p;
};

// ---- classification ------------------------------------------------------
const stageWriters = (() => {
  try {
    const s = read("scripts/pipeline.test.ts");
    const m = s.match(/KNOWN_STAGE_WRITERS[^=]*=\s*(?:new Set\()?\[([\s\S]*?)\]/);
    return new Set([...(m?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((x) => x[1]));
  } catch {
    return new Set();
  }
})();
const isDomainLogic = (live, target) =>
  [...stageWriters].some((w) => live.endsWith(w) || target.endsWith(w)) ||
  /^packages\/(?!db\/)/.test(target) ||
  /(pipeline|lifecycle|stage-events)/.test(live);

// ---- replay --------------------------------------------------------------
const changes = git(LIVE, "diff", "--no-renames", "--name-status", FROM, TO)
  .trim()
  .split("\n")
  .filter(Boolean)
  .map((l) => l.split("\t"));

const R = {
  applied: [],
  clean: [],
  conflicts: [],
  added: [],
  deleted: [],
  skipped: [],
  unresolved: [],
  helm: [],
};
const tmp = fs.mkdtempSync("/tmp/ats-sync-");
const blob = (sha, f) => gitBuf(LIVE, "show", `${sha}:${f}`);
const write = (p, buf) => {
  if (DRY) return;
  fs.mkdirSync(path.dirname(path.join(ROOT, p)), { recursive: true });
  fs.writeFileSync(path.join(ROOT, p), buf);
};

for (const [status, f] of changes) {
  if (excluded(f)) {
    R.skipped.push(`${f} (excluded)`);
    continue;
  }
  // Ruling 27: live's raw k8s manifests are deployed here through the Helm
  // chart (infra/helm/ats-agent). Never place them in the tree; Dev 3
  // converts each change into chart templates + values-prod.
  if (f.startsWith("infra/k8s/")) {
    R.helm.push({ f, status });
    continue;
  }
  const target = resolve(bootstrapPath(f));
  if (status === "A") {
    let dest = exists(target) ? target : dirMove(target);
    const theirs = blob(TO, f);
    if (exists(dest) && Buffer.compare(fs.readFileSync(path.join(ROOT, dest)), theirs) === 0) {
      R.clean.push(f);
      continue;
    }
    if (exists(dest)) {
      R.conflicts.push({
        f,
        target: dest,
        why: "added in live, already present here with other content",
      });
      continue;
    }
    write(dest, theirs);
    R.added.push({ f, target: dest, domain: domainOf(f) });
    continue;
  }
  if (!exists(target)) {
    if (status === "D") R.clean.push(f);
    else
      R.unresolved.push({ f, target, why: "no current home found (moved without rename trace?)" });
    continue;
  }
  const ours = fs.readFileSync(path.join(ROOT, target));
  const base = blob(FROM, f);
  if (status === "D") {
    if (Buffer.compare(ours, base) === 0) {
      if (!DRY) git(ROOT, "rm", "-q", target);
      R.deleted.push({ f, target });
    } else R.conflicts.push({ f, target, why: "deleted in live, changed here" });
    continue;
  }
  const theirs = blob(TO, f);
  if (Buffer.compare(ours, theirs) === 0) {
    R.clean.push(f);
    continue;
  }
  if (Buffer.compare(ours, base) === 0) {
    write(target, theirs);
    R.applied.push({ f, target, how: "fast-forward" });
    continue;
  }
  const [o, b, t] = ["ours", "base", "theirs"].map((n) => path.join(tmp, n));
  fs.writeFileSync(o, ours);
  fs.writeFileSync(b, base);
  fs.writeFileSync(t, theirs);
  const r = spawnSync(
    "git",
    [
      "merge-file",
      "-p",
      "--diff3",
      "-L",
      "refactor",
      "-L",
      FROM.slice(0, 7),
      "-L",
      `live ${TO.slice(0, 7)}`,
      o,
      b,
      t,
    ],
    { maxBuffer: 256 * 1024 * 1024 },
  );
  write(target, r.stdout);
  if (r.status === 0) R.applied.push({ f, target, how: "3-way" });
  else
    R.conflicts.push({
      f,
      target,
      why: `${r.status} conflict hunk(s)`,
      domain: isDomainLogic(f, target),
    });
}
fs.rmSync(tmp, { recursive: true, force: true });

// ---- root scripts: rewrite "../src/<p>" specifiers ----------------------
// Live tests sit in scripts/ next to src/; here src/ is apps/web/src. A
// specifier that lands on a shim is rewritten to the shim's target, so
// `mock.module(...)` matches the module the code really imports (rule 7).
const rewritten = [];
const touched = [...R.applied, ...R.added, ...R.conflicts].map((x) => x.target);
for (const t of new Set(touched)) {
  if (DRY || !/^scripts\/.*\.(ts|tsx|mjs|js)$/.test(t) || !exists(t)) continue;
  const s = read(t);
  const out = rewriteScriptPaths(s, t);
  if (out !== s) {
    fs.writeFileSync(path.join(ROOT, t), out);
    rewritten.push(t);
  }
}

// ---- table owners --------------------------------------------------------
const owners = spawnSync("node", ["scripts/refactor/table-owners.mjs"], {
  cwd: ROOT,
  encoding: "utf8",
});

// ---- report --------------------------------------------------------------
const short = (s) => s.slice(0, 7);
const lines = [
  `# Sync ${short(FROM)} -> ${short(TO)} (${new Date().toISOString().slice(0, 10)})`,
  "",
  `Live: \`${TO_REF}\` = \`${TO}\`. ${changes.length} changed paths.`,
  "",
  `| result | count |`,
  `| --- | --- |`,
  `| applied (fast-forward / 3-way clean) | ${R.applied.length} |`,
  `| already identical | ${R.clean.length} |`,
  `| new files placed | ${R.added.length} |`,
  `| deleted | ${R.deleted.length} |`,
  `| conflicts | ${R.conflicts.length} |`,
  `| unresolved paths | ${R.unresolved.length} |`,
  `| excluded | ${R.skipped.length} |`,
  `| Helm conversions for Dev 3 (infra/k8s) | ${R.helm.length} |`,
  `| scripts/ with ../src specifiers rewritten | ${rewritten.length} |`,
  "",
  "## Conflicts: domain logic (Developer 2)",
  ...R.conflicts.filter((c) => c.domain).map((c) => `- \`${c.target}\` ← \`${c.f}\` — ${c.why}`),
  "",
  "## Conflicts: mechanical",
  ...R.conflicts.filter((c) => !c.domain).map((c) => `- \`${c.target}\` ← \`${c.f}\` — ${c.why}`),
  "",
  "## Unresolved paths",
  ...R.unresolved.map((c) => `- \`${c.f}\` → \`${c.target}\` — ${c.why}`),
  "",
  "## New files (placed app-side unless their directory moved; `domain` per domains.mjs)",
  ...R.added.map((a) => `- \`${a.target}\` (${a.domain})`),
  "",
  "## Helm: Dev 3 converts (live infra/k8s/*, ruling 27; not placed)",
  ...R.helm.map(
    (h) => `- \`${h.f}\` (${h.status}) → templates in \`infra/helm/ats-agent\`, on in values-prod`,
  ),
  "",
  "## Deleted",
  ...R.deleted.map((d) => `- \`${d.target}\``),
  "",
  "## Applied",
  ...R.applied.map((a) => `- \`${a.target}\` (${a.how})`),
  "",
  "## Table owners",
  "```",
  (owners.stdout + owners.stderr).trim(),
  "```",
  "",
];
const reportPath = `docs/refactor/sync-reports/${short(FROM)}..${short(TO)}.md`;
if (!DRY) {
  write(reportPath, lines.join("\n"));
  fs.writeFileSync(shaFile, TO + "\n");
  // Keep the inventory honest: rebuild graph.json from live at TO (an archive
  // export; the live repo is read-only) and regenerate inventory.csv from it
  // and this tree. inventory-fresh.test.ts fails CI if the two ever drift.
  const snap = fs.mkdtempSync("/tmp/ats-sync-graph-");
  execFileSync("sh", ["-c", `git -C "${LIVE}" archive ${TO} src drizzle | tar -x -C "${snap}"`]);
  execFileSync("node", [path.join(ROOT, "scripts/refactor/graph.mjs"), snap], {
    cwd: path.join(ROOT, "scripts/refactor"),
    stdio: "ignore",
  });
  const inv = spawnSync("node", [path.join(ROOT, "scripts/refactor/inventory.mjs")], {
    cwd: ROOT,
    encoding: "utf8",
  });
  fs.rmSync(snap, { recursive: true, force: true });
  console.log((inv.stdout + inv.stderr).trim());
}
// A dry run writes nothing, so it prints the whole report (conflicts and
// placements included); a real run prints the summary and writes the file.
console.log((DRY ? lines : lines.slice(0, 16)).join("\n"));
console.log(DRY ? "(dry run: nothing written)" : `report: ${reportPath}`);
if (owners.status !== 0) console.log("table owners: MISSING owners, see report");
