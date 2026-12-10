/**
 * Self-test for the depcruise guard (PR #100 review: every guard needs a test
 * that proves it fires). Known-bad probe files are written into real package
 * paths, then depcruise runs over just those probes with the real config. Each
 * rule must report its probe; the probes are deleted afterwards, pass or fail.
 * Before ruling 20 these rules could never fire (unresolved @ats/* imports and
 * rule paths that never matched), and nothing noticed.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const APP_WEB = join(ROOT, "apps", "web");
const TAG = `__dcprobe_${process.pid}`;

/** probe file (repo-relative) → its content, and the rule it must trip. */
const PROBES: { file: string; body: string; rule: string }[] = [
  {
    file: `packages/config/src/server/${TAG}_l0.ts`,
    body: 'import "@ats/pipeline/server";\n', // L0 → L3
    rule: "layers-no-upward-imports-L0",
  },
  {
    // ruling 25: audit is L0 only because it imports nothing above L0.
    file: `packages/audit/src/server/${TAG}_audit.ts`,
    body: 'import "@ats/auth/server";\n', // L0 audit → L1
    rule: "layers-no-upward-imports-L0",
  },
  {
    // ruling 33: @ats/knowledge is L2 (org imports it), so it may not import L3.
    file: `packages/knowledge/src/server/${TAG}_knowledge.ts`,
    body: 'import "@ats/candidates/server";\n', // L2 knowledge → L3
    rule: "layers-no-upward-imports-L2",
  },
  {
    file: `packages/org/src/server/${TAG}_app.ts`,
    body: 'import "@/lib/lifecycle";\n', // package → apps/web
    rule: "packages-never-import-the-app",
  },
  {
    file: `packages/requisitions/src/server/${TAG}_l3.ts`,
    body: 'import "@ats/candidates/server";\n', // against the §4 L3 chain
    rule: "l3-chain-order-requisitions",
  },
  {
    file: `packages/std/src/shared/${TAG}_shared.ts`,
    body: 'import "@ats/db/server";\n', // /shared → /server
    rule: "shared-stays-out-of-server",
  },
  {
    file: `packages/std/src/server/${TAG}_cycle_a.ts`,
    body: `import "./${TAG}_cycle_b";\n`,
    rule: "no-cycles",
  },
  {
    file: `packages/std/src/server/${TAG}_cycle_b.ts`,
    body: `import "./${TAG}_cycle_a";\n`,
    rule: "", // the cycle is reported once, from cycle_a
  },
];

const createdDirs: string[] = [];

type Violation = { from: string; rule: { name: string } };

test(
  "every depcruise rule fires on a known-bad probe (resolved through @ats/* exports)",
  () => {
    try {
      for (const p of PROBES) {
        const dir = dirname(join(ROOT, p.file));
        // A package that has not landed yet (e.g. knowledge before its skeleton):
        // create its src dir for the probe and remove it afterwards.
        if (!existsSync(dir)) {
          const top = join(ROOT, p.file.split("/").slice(0, 2).join("/"));
          if (!existsSync(top)) createdDirs.push(top);
          mkdirSync(dir, { recursive: true });
        }
        writeFileSync(join(ROOT, p.file), p.body);
      }
      const out = execFileSync(
        "bunx",
        [
          "depcruise",
          "--config",
          "../../tools/depcruise.cjs",
          "--output-type",
          "json",
          ...PROBES.map((p) => `../../${p.file}`),
        ],
        { cwd: APP_WEB, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
      );
      const json = JSON.parse(out) as {
        summary: { violations: Violation[] };
        modules: { source: string; dependencies: { module: string; couldNotResolve: boolean }[] }[];
      };
      // The probes' @ats/* and @/ imports must resolve, or no rule can see them.
      const unresolved = json.modules
        .filter((m) => m.source.includes(TAG))
        .flatMap((m) => m.dependencies.filter((d) => d.couldNotResolve).map((d) => d.module));
      expect(unresolved).toEqual([]);
      const missed = PROBES.filter(
        (p) =>
          p.rule !== "" &&
          !json.summary.violations.some((v) => v.rule.name === p.rule && v.from.endsWith(p.file)),
      ).map((p) => `${p.rule} (${p.file})`);
      expect(missed).toEqual([]);
    } finally {
      for (const p of PROBES) {
        const f = join(ROOT, p.file);
        if (existsSync(f)) rmSync(f);
      }
      for (const d of createdDirs) rmSync(d, { recursive: true, force: true });
    }
  },
  { timeout: 120_000 },
);
