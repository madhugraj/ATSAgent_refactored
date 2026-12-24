/**
 * matching-ml parity: the real TypeScript scorer against the Python service
 * (docs/refactor/phase9c-switchover-plan.md, sections C and 5a).
 *
 *   (cd services/matching-ml && uv sync --locked)      # once
 *   bun scripts/parity/matching-ml.ts [--seed=1] [--requisitions=400]
 *
 * Runs scoreCandidate itself on the eval:matching scenarios and on a seeded
 * synthetic set. Only its model call and the organisation-profile lookup are
 * replaced, so the scores, the request payload, the gates and the
 * recommendation are the app's own. Each payload the scorer builds for the
 * service goes to the FastAPI app in-process (matching-ml.py), and the scorer
 * then runs again serving the Python scores, as in "on" mode.
 *
 * No network, no port, no database, no AI call. Prints counts and numeric
 * deltas only. Exits 1 when a pass mark is missed.
 */
import { plugin } from "bun";
import { fileURLToPath } from "node:url";
import type { MatchScoreSet } from "../../packages/matching/src/server/match-shadow-hook";
import type { MatchResult } from "../../packages/matching/src/server/matching.server";
import { scenarioAnswer, syntheticCases, type ParityCase } from "./matching-ml.cases";
import { evaluate, MARKS, SCORE_NAMES, type Pair, type Report } from "./matching-ml.marks";

const arg = (name: string, fallback: number): number => {
  const raw = process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
  const n = raw === undefined ? fallback : Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a whole number above 0`);
  return n;
};
const SEED = arg("seed", 1);
const REQUISITIONS = arg("requisitions", 400);

// The scorer reads CV dates in the process's time zone and the service in UTC;
// the app's image sets no zone, so it runs in UTC. A developer's laptop does not.
process.env["TZ"] = "UTC";
// The logger loads the server env at import; nothing connects to this address.
process.env["DATABASE_URL"] = "postgres://127.0.0.1:1/none";
process.env["SESSION_SECRET"] = crypto.randomUUID() + crypto.randomUUID();
globalThis.fetch = (() => {
  throw new Error("the parity check makes no network call");
}) as unknown as typeof fetch;

let answer: Record<string, unknown> = {};
const realAi = await import("@ats/ai/server");
const realOrg = await import("@ats/org/server");
plugin({
  name: "matching-ml-parity-stubs",
  setup(build) {
    build.module("@ats/ai/server", () => ({
      loader: "object",
      exports: {
        ...realAi,
        aiJson: async (o: { schema: { parse: (v: unknown) => unknown } }) => ({
          ok: true,
          model: "stub",
          data: o.schema.parse(answer),
        }),
      },
    }));
    build.module("@ats/org/server", () => ({
      loader: "object",
      exports: { ...realOrg, orgContextFor: async () => ({ blocks: null }) },
    }));
  },
});
const { scoreCandidate, DEFAULT_WEIGHTS } =
  await import("../../packages/matching/src/server/matching.server");
const { registerMatchServeHook } =
  await import("../../packages/matching/src/server/match-shadow-hook");
const { MatchingShadowResponse } = await import("../../apps/web/src/lib/matching-shadow.contract");
const { matchingScenarios } = await import("../evals/matching-scenarios");

// Pin the clock per case, so a run is repeatable and both engines see one instant.
const RealDate = Date;
let clock = RealDate.now();
globalThis.Date = class extends RealDate {
  constructor(...args: unknown[]) {
    super(...((args.length ? args : [clock]) as [number]));
  }
  static override now() {
    return clock;
  }
} as DateConstructor;

const ORG = crypto.randomUUID();
const run = (c: ParityCase): Promise<MatchResult> => {
  clock = c.now;
  answer = c.answer;
  return scoreCandidate({
    jd: c.jd,
    candidate: c.candidate,
    weights: c.weights,
    customDimensions: c.customDimensions,
    includeSocial: c.includeSocial,
    orgId: ORG,
  });
};

/* The cases: the eval:matching scenarios, then the synthetic set. */
const missingAnswers: string[] = [];
const scenarios = matchingScenarios().flatMap((s) => {
  const a = scenarioAnswer(s.name);
  if (!a) {
    missingAnswers.push(s.name);
    return [];
  }
  const c: ParityCase = {
    requisition: `eval:${s.name}`,
    segment: "eval",
    now: RealDate.UTC(2026, 11, 24, 12),
    jd: {
      ...s.jd,
      goodToHave: s.jd.goodToHave ?? [],
      responsibilities: null,
      education: s.jd.education ?? null,
      constraints: s.jd.constraints ?? null,
    },
    candidate: s.candidate,
    weights: (s.weights ?? DEFAULT_WEIGHTS) as typeof DEFAULT_WEIGHTS,
    customDimensions: s.customDimensions ?? [],
    includeSocial: false,
    answer: a,
  };
  return [{ c, expect: s.expect }];
});
const cases = [...scenarios.map((s) => s.c), ...syntheticCases(SEED, REQUISITIONS)];

/* Pass 1: TypeScript scores, and the exact payload the scorer would send. */
const captured: { features: string; ts: MatchScoreSet }[] = [];
registerMatchServeHook((features, ts) => {
  captured.push({ features: JSON.stringify(features), ts });
  return null;
});
const tsResults: MatchResult[] = [];
for (const c of cases) tsResults.push(await run(c));

/* The Python service, in-process on its side of a pipe. */
const root = fileURLToPath(new URL("../../", import.meta.url));
const child = Bun.spawn(
  [`${root}services/matching-ml/.venv/bin/python`, `${root}scripts/parity/matching-ml.py`],
  {
    stdin: new Blob([captured.map((x) => x.features).join("\n")]),
    stdout: "pipe",
    stderr: "inherit",
    env: { PATH: process.env["PATH"], PYTHONPATH: `${root}services/matching-ml` },
  },
);
const lines = (await new Response(child.stdout).text()).trim().split("\n");
if ((await child.exited) !== 0 || lines.length !== cases.length) {
  console.error("matching-ml parity: the Python side did not answer every case");
  process.exit(1);
}
/** The service's scores by the app's own rule: contract-valid and each in 0–100, else none. */
const served = lines.map((line): MatchScoreSet | null => {
  const parsed = MatchingShadowResponse.safeParse(JSON.parse(line).body);
  if (!parsed.success) return null;
  const { impact_innovation: impactInnovation, ...rest } = parsed.data.scores;
  const set = { overall: parsed.data.overall, ...rest, impactInnovation };
  return Object.values(set).every((n) => n >= 0 && n <= 100) ? set : null;
});

/* Pass 2: the scorer again, serving the Python scores ("on" mode). */
const pairs: Pair[] = [];
const pyResults: MatchResult[] = [];
for (const [i, c] of cases.entries()) {
  const py = served[i]!;
  registerMatchServeHook(py ? async () => py : null);
  const result = await run(c);
  pyResults.push(result);
  pairs.push({
    requisition: c.requisition,
    ts: captured[i]!.ts,
    py,
    tsSelect: tsResults[i]!.recommendation === "select",
    pySelect: result.recommendation === "select",
  });
}
registerMatchServeHook(null);

/* The report: counts, rates and deltas only. */
function print(title: string, r: Report): void {
  console.log(`\n${title}: ${r.cases} cases, ${r.unanswered} without a servable answer`);
  const answered = r.cases - r.unanswered;
  for (const name of SCORE_NAMES) {
    const s = r.perScore[name];
    const rate = answered ? ((100 * s.equal) / answered).toFixed(3) : "0";
    console.log(
      `  ${name.padEnd(17)} equal ${rate.padStart(7)}%  1 point ${s.offByOne}  2+ points ${s.offByMore}  max ${s.max}`,
    );
  }
  console.log(
    `  Spearman          lowest ${r.minSpearman?.toFixed(4) ?? "n/a"} over ${r.rankedRequisitions} requisitions of ${MARKS.minRankedCandidates}+, ${r.requisitionsBelowSpearman} below ${MARKS.minSpearman}`,
  );
  console.log(
    `  decisions         ${r.shortlistChanges} shortlist changes, ${r.top10Changes} top-${MARKS.topN} changes`,
  );
}

console.log(`matching-ml parity: seed ${SEED}, ${REQUISITIONS} synthetic requisitions`);
for (const segment of ["eval", "history from the model", "history on file"] as const)
  print(segment, evaluate(pairs.filter((_, i) => cases[i]!.segment === segment)));
const total = evaluate(pairs);
print("all", total);

const failures = [...total.failures];
const fails = (results: MatchResult[]) =>
  scenarios.filter((s, i) => s.expect(results[i]!).length > 0).length;
const [tsFailed, pyFailed] = [fails(tsResults), fails(pyResults)];
console.log(
  `\neval:matching scenarios (stand-in model answers): ${scenarios.length - tsFailed}/${scenarios.length} pass with TypeScript scores, ${scenarios.length - pyFailed}/${scenarios.length} with Python scores`,
);
if (tsFailed) failures.push(`${tsFailed} scenarios fail with the TypeScript scores`);
if (pyFailed) failures.push(`${pyFailed} scenarios fail with the Python scores`);
if (missingAnswers.length)
  failures.push(
    `${missingAnswers.length} eval:matching scenarios have no stand-in answer: add them to SCENARIO_ANSWERS in matching-ml.cases.ts`,
  );

if (failures.length) console.log(`\nFAIL\n${failures.map((f) => `  - ${f}`).join("\n")}`);
else console.log("\nPASS: every §5a mark is met");
process.exit(failures.length ? 1 : 0);
