/**
 * Phase 9c parity check for services/analytics-ml (switchover plan §B.3, §C, §5).
 *
 * Feeds one fixed synthetic snapshot plus generated edge cases to the REAL
 * TypeScript computations and to the Python service in-process (FastAPI
 * TestClient through scripts/parity/analytics-ml.py: no network, no listening
 * port), then compares the served fields exactly. Pass mark (§5): the same
 * numbers as TypeScript. Any difference exits non-zero.
 *
 *   selection parity  packages/matching/src/server/bias.server.ts selectionParity
 *                     (reads applications: synthetic rows go into a throwaway
 *                     organisation in the LOCAL test database, then are deleted)
 *   pool coverage     apps/web/src/lib/pool-coverage.ts computeCoverage + summariseCoverage
 *   demand outlook    apps/web/src/lib/demand-outlook.ts roleTrends, historyQuarters, rankOutlook
 *
 * Output is counts and numeric deltas only (plan rule 7): no labels, skills or
 * role names are printed. Synthetic data only.
 *
 * Run from the repo root (needs bun, uv and a local Postgres with migrations):
 *   DATABASE_URL=postgres://…@127.0.0.1:…/<test db> bun scripts/parity/analytics-ml.ts
 * Options: --seed <n> (default 9301), --cases <n> generated cases per computation
 * (default 60), --keep <dir> keeps the case/response files for inspection.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sql } from "drizzle-orm";

import {
  computeCoverage,
  summariseCoverage,
  type CoverageDemand,
  type PoolPerson,
} from "../../apps/web/src/lib/pool-coverage";
import {
  historyQuarters,
  rankOutlook,
  roleTrends,
  type ClassifiedRequisition,
  type MarketSignal,
} from "../../apps/web/src/lib/demand-outlook";

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
};
const SEED = Number(arg("--seed", "9301"));
const GENERATED = Number(arg("--cases", "60"));
const KEEP = arg("--keep", "");
const ORG = "00000000-0000-4000-8000-000000000001";

/* ------------------------------------------------------------ synthetic data */

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(SEED);
const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
const some = <T>(xs: readonly T[], n: number): T[] => Array.from({ length: n }, () => pick(xs));

const SOURCES = ["careers_inbox", "linkedin", "referral", "naukri", "direct", "agency", "indeed"];
const STAGES = [
  "sourced",
  "applied",
  "ai_screened",
  "shortlisted",
  "l1",
  "l2",
  "l3",
  "offer",
  "hired",
  "rejected",
  "offer_pending",
  "offer_released",
  "offer_accepted",
  "offer_declined",
  "joined",
  "no_show",
  "withdrawn",
  "on_hold",
  "reserve",
] as const;
const SKILLS = [
  "Go",
  "go",
  "Golang",
  "C",
  "c",
  "C++",
  "c#",
  "C#",
  ".NET",
  "R",
  "React",
  "react.js",
  "Node.js",
  "Postgres",
  "PostgreSQL",
  "SQL",
  "Kafka",
  "AWS",
  "  AWS ",
  "Kubernetes",
  "k8s",
  "Java",
  "JavaScript",
  "TypeScript",
  "Python",
  "py",
  "Spark",
  "dbt",
  "Excel",
  "CI/CD",
  "Docker",
  "",
  "   ",
  "Machine Learning",
  "ML",
  "Data Engineering",
];
const ROLES = [
  "Data Engineer",
  "data engineer",
  "Data-Engineer",
  "Backend Engineer",
  "backend engineer",
  "SDE",
  "sde",
  "Software Engineer",
  "QA Analyst",
  "Product Manager",
  "ML Engineer",
  "Site Reliability Engineer",
  "Ab",
  "aB",
  "AB",
  "ab",
  "a b",
  "a-b",
  "Engineer 2",
  "Engineer 10",
];

const NOW_FIXED = new Date("2026-12-14T10:30:00.000Z");
const DAY = 86_400_000;

/* ---------------------------------------------------------- the three cases */

type Pair = { source: string; stage: string };
type SelectionCase = { name: string; pairs: Pair[] };
type CoverageCase = { name: string; now: Date; demands: CoverageDemand[]; pool: PoolPerson[] };
type OutlookCase = {
  name: string;
  now: Date;
  requisitions: ClassifiedRequisition[];
  market: MarketSignal[];
  emerging: { name: string; status: "signal" | "emerging" | "established" }[];
  coverage: { label: string; status: "green" | "amber" | "red" }[];
  marketGrounded: boolean;
  limit?: number;
};

const n = (source: string, stage: string, count: number): Pair[] =>
  Array.from({ length: count }, () => ({ source, stage }));

function selectionCases(): SelectionCase[] {
  const fixed: SelectionCase = {
    name: "snapshot",
    pairs: [
      ...n("careers_inbox", "applied", 22),
      ...n("careers_inbox", "shortlisted", 12),
      ...n("careers_inbox", "hired", 6),
      ...n("careers_inbox", "rejected", 9),
      ...n("linkedin", "sourced", 15),
      ...n("linkedin", "l1", 7),
      ...n("linkedin", "offer_accepted", 3),
      ...n("referral", "applied", 4),
      ...n("referral", "l2", 7),
      ...n("referral", "joined", 1),
      ...n("naukri", "applied", 8),
      ...n("naukri", "shortlisted", 1),
      ...n("direct", "ai_screened", 24),
      ...n("direct", "l3", 5),
      ...n("direct", "withdrawn", 7),
    ],
  };
  const edges: SelectionCase[] = [
    { name: "empty", pairs: [] },
    {
      name: "only excluded stages",
      pairs: [...n("linkedin", "rejected", 12), ...n("direct", "withdrawn", 20)],
    },
    {
      name: "every source under ten",
      pairs: [...n("linkedin", "applied", 9), ...n("direct", "hired", 9)],
    },
    { name: "exactly ten", pairs: [...n("linkedin", "applied", 5), ...n("linkedin", "l1", 5)] },
    {
      name: "zero advanced everywhere",
      pairs: [...n("linkedin", "applied", 12), ...n("direct", "sourced", 15)],
    },
    {
      name: "parity exactly 0.8",
      pairs: [...n("a", "hired", 10), ...n("b", "hired", 8), ...n("b", "applied", 2)],
    },
    {
      name: "rate ties keep first-seen order",
      pairs: [
        ...n("x", "l1", 5),
        ...n("x", "applied", 5),
        ...n("y", "l1", 6),
        ...n("y", "applied", 6),
        ...n("z", "l1", 1),
        ...n("z", "applied", 9),
      ],
    },
    {
      name: "awkward fractions",
      pairs: [
        ...n("p", "l1", 1),
        ...n("p", "applied", 2),
        ...n("p", "applied", 7),
        ...n("q", "l2", 7),
        ...n("q", "applied", 4),
        ...n("r", "offer", 3),
        ...n("r", "sourced", 8),
      ],
    },
    { name: "single source", pairs: [...n("only", "applied", 10), ...n("only", "l1", 3)] },
  ];
  const gen: SelectionCase[] = Array.from({ length: GENERATED }, (_, i) => {
    const sources = SOURCES.slice(0, int(1, SOURCES.length));
    const pairs: Pair[] = [];
    for (const s of sources)
      for (let k = int(0, 40); k > 0; k--) pairs.push({ source: s, stage: pick(STAGES) });
    for (let k = pairs.length - 1; k > 0; k--) {
      const j = int(0, k);
      [pairs[k], pairs[j]] = [pairs[j]!, pairs[k]!];
    }
    return { name: `generated ${i}`, pairs };
  });
  return [fixed, ...edges, ...gen];
}

function person(
  skills: string[],
  seenDaysAgo: number,
  internal = false,
  now = NOW_FIXED,
): PoolPerson {
  return {
    id: `p${int(0, 1e9)}`,
    skills,
    isInternal: internal,
    seenAt: new Date(now.getTime() - seenDaysAgo * DAY),
  };
}

function coverageCases(): CoverageCase[] {
  const pool = [
    person(["Go", "Postgres", "Kafka", "AWS"], 20, true),
    person(["golang", "PostgreSQL", "Docker"], 400),
    person(["Python", "Spark", "dbt", "SQL"], 100),
    person(["C++", "C", "Linux"], 30),
    person(["React", "TypeScript", "Node.js", "CI/CD"], 365),
    person(["react.js", "JavaScript"], 366, true),
    person(["Java", "Kafka", "Kubernetes"], 2),
    person(["Machine Learning", "Python", "R"], 50),
  ];
  const fixed: CoverageCase = {
    name: "snapshot",
    now: NOW_FIXED,
    pool,
    demands: [
      {
        key: "r1",
        kind: "requisition",
        label: "Backend Engineer",
        skills: ["Go", "Postgres", "Kafka"],
        demand: 2,
      },
      {
        key: "r2",
        kind: "requisition",
        label: "Data Engineer",
        skills: ["Python", "Spark", "SQL", "dbt", "Airflow"],
        demand: 1,
      },
      {
        key: "r3",
        kind: "requisition",
        label: "Frontend",
        skills: ["React", "TypeScript"],
        demand: 4,
      },
      {
        key: "role:ml",
        kind: "role",
        label: "ML Engineer",
        skills: ["Machine Learning", "Python", "R"],
        demand: 3,
      },
      { key: "role:none", kind: "role", label: "Nothing", skills: [], demand: 1 },
    ],
  };
  const edges: CoverageCase[] = [
    { name: "empty", now: NOW_FIXED, pool: [], demands: [] },
    { name: "empty pool", now: NOW_FIXED, pool: [], demands: fixed.demands },
    {
      name: "whitespace-only skills",
      now: NOW_FIXED,
      pool,
      demands: [{ key: "w", kind: "role", label: "W", skills: ["  ", ""], demand: 2 }],
    },
    {
      name: "zero and negative demand",
      now: NOW_FIXED,
      pool,
      demands: [
        { key: "z", kind: "requisition", label: "Z", skills: ["Go"], demand: 0 },
        { key: "m", kind: "requisition", label: "M", skills: ["Python"], demand: -3 },
      ],
    },
    {
      name: "more than fifteen skills, duplicates",
      now: NOW_FIXED,
      pool,
      demands: [
        { key: "many", kind: "role", label: "Many", skills: [...SKILLS, "Go", " Go "], demand: 1 },
      ],
    },
    {
      name: "short tokens",
      now: NOW_FIXED,
      pool: [person(["c"], 1), person(["r language"], 1), person(["go"], 1), person(["Cobol"], 1)],
      demands: [{ key: "s", kind: "role", label: "S", skills: ["C", "R", "Go"], demand: 1 }],
    },
    {
      name: "fresh boundary",
      now: NOW_FIXED,
      pool: [person(["Go"], 365), person(["Go"], 365.0000001), person(["Go"], 364.9999999)],
      demands: [{ key: "f", kind: "role", label: "F", skills: ["Go"], demand: 1 }],
    },
    {
      name: "rounding at .5",
      now: NOW_FIXED,
      pool: [...Array.from({ length: 8 }, (_, i) => person(["Go"], i < 1 ? 10 : 500))],
      demands: [
        { key: "q1", kind: "requisition", label: "Q1", skills: ["Go"], demand: 16 },
        { key: "q2", kind: "requisition", label: "Q2", skills: ["Go"], demand: 32 },
        { key: "q3", kind: "requisition", label: "Q3", skills: ["Go"], demand: 3 },
      ],
    },
    {
      name: "sort ties",
      now: NOW_FIXED,
      pool,
      demands: [
        { key: "t1", kind: "role", label: "T1", skills: ["Excel"], demand: 2 },
        { key: "t2", kind: "role", label: "T2", skills: ["Excel"], demand: 5 },
        { key: "t3", kind: "requisition", label: "T3", skills: ["Excel"], demand: 2 },
      ],
    },
  ];
  const gen: CoverageCase[] = Array.from({ length: GENERATED }, (_, i) => {
    const now = new Date(NOW_FIXED.getTime() - int(0, 900) * DAY);
    const people = Array.from({ length: int(0, 30) }, () =>
      person(some(SKILLS, int(0, 6)), int(0, 800), rand() < 0.2, now),
    );
    const demands: CoverageDemand[] = Array.from({ length: int(0, 8) }, (_, k) => ({
      key: `d${k}`,
      kind: rand() < 0.5 ? "requisition" : "role",
      label: pick(ROLES),
      skills: some(SKILLS, int(0, 18)),
      demand: int(-1, 12),
    }));
    return { name: `generated ${i}`, now, pool: people, demands };
  });
  return [fixed, ...edges, ...gen];
}

function outlookCases(): OutlookCase[] {
  const at = (iso: string, role: string, openings = 1) => ({
    role,
    createdAt: new Date(iso),
    openings,
  });
  const fixed: OutlookCase = {
    name: "snapshot",
    now: NOW_FIXED,
    requisitions: [
      at("2026-11-20T09:00:00Z", "Data Engineer", 3),
      at("2026-10-02T09:00:00Z", "Data Engineer", 2),
      at("2026-07-15T09:00:00Z", "Data Engineer", 1),
      at("2026-04-01T00:00:00Z", "Data Engineer", 1),
      at("2026-12-01T09:00:00Z", "Backend Engineer", 0),
      at("2025-12-31T23:59:59Z", "Backend Engineer", 4),
      at("2025-03-15T09:00:00Z", "QA Analyst", 2),
      at("2024-11-01T09:00:00Z", "QA Analyst", 5),
    ],
    market: [
      { role: "data engineer", outlook: "rising", reason: "demand up" },
      { role: "Product Manager", outlook: "steady", reason: "flat" },
      { role: "QA Analyst", outlook: "falling", reason: "automation" },
    ],
    emerging: [
      { name: "ML Engineer", status: "emerging" },
      { name: "Backend Engineer", status: "established" },
    ],
    coverage: [
      { label: "Data Engineer", status: "red" },
      { label: "backend engineer", status: "green" },
    ],
    marketGrounded: true,
  };
  const edges: OutlookCase[] = [
    {
      name: "empty",
      now: NOW_FIXED,
      requisitions: [],
      market: [],
      emerging: [],
      coverage: [],
      marketGrounded: false,
    },
    {
      name: "quarter boundaries",
      now: new Date("2027-01-01T00:00:00.000Z"),
      requisitions: [
        at("2026-12-31T23:59:59.999Z", "A"),
        at("2026-10-01T00:00:00.000Z", "A"),
        at("2026-09-30T23:59:59.999Z", "A"),
        at("2025-01-01T00:00:00.000Z", "A"),
        at("2024-12-31T23:59:59.999Z", "A"),
        at("2027-03-01T00:00:00.000Z", "A"),
      ],
      market: [],
      emerging: [],
      coverage: [],
      marketGrounded: true,
    },
    {
      name: "time zone: late on the last day of a quarter in UTC",
      now: new Date("2026-04-01T02:00:00.000Z"),
      requisitions: [
        at("2026-03-31T20:30:00.000Z", "B", 2),
        at("2026-01-01T00:00:00.000Z", "B"),
        at("2025-12-31T18:45:00.000Z", "B"),
      ],
      market: [],
      emerging: [],
      coverage: [],
      marketGrounded: true,
    },
    {
      name: "growth rounding at .5",
      now: NOW_FIXED,
      requisitions: [
        at("2026-12-01T00:00:00Z", "C"),
        ...Array.from({ length: 8 }, () => at("2026-05-01T00:00:00Z", "C")),
        ...Array.from({ length: 3 }, () => at("2026-11-01T00:00:00Z", "D")),
        ...Array.from({ length: 8 }, () => at("2026-06-01T00:00:00Z", "D")),
      ],
      market: [],
      emerging: [],
      coverage: [],
      marketGrounded: true,
    },
    {
      name: "role keys collide (last trend wins the name)",
      now: NOW_FIXED,
      requisitions: [
        at("2026-12-01T00:00:00Z", "Data Engineer"),
        at("2026-11-01T00:00:00Z", "data-engineer", 2),
        at("2026-02-01T00:00:00Z", "DATA ENGINEER"),
      ],
      market: [{ role: "Data engineer", outlook: "rising", reason: "x" }],
      emerging: [],
      coverage: [],
      marketGrounded: true,
    },
    {
      name: "score ties sorted by name",
      now: NOW_FIXED,
      requisitions: [],
      market: ["ab", "Ab", "aB", "AB", "a b", "a-b", "Engineer 10", "Engineer 2"].map((role) => ({
        role,
        outlook: "rising" as const,
        reason: "r",
      })),
      emerging: [],
      coverage: [],
      marketGrounded: false,
    },
    {
      name: "thin history, ungrounded market",
      now: NOW_FIXED,
      requisitions: [at("2026-11-01T00:00:00Z", "E", 3)],
      market: [{ role: "E", outlook: "falling", reason: "f" }],
      emerging: [{ name: "E", status: "signal" }],
      coverage: [{ label: "E", status: "amber" }],
      marketGrounded: false,
    },
    {
      name: "limit 1",
      now: NOW_FIXED,
      requisitions: [],
      market: [
        { role: "F", outlook: "rising", reason: "a" },
        { role: "G", outlook: "rising", reason: "b" },
      ],
      emerging: [],
      coverage: [],
      marketGrounded: true,
      limit: 1,
    },
    {
      name: "limit 0",
      now: NOW_FIXED,
      requisitions: [],
      market: [{ role: "F", outlook: "rising", reason: "a" }],
      emerging: [],
      coverage: [],
      marketGrounded: true,
      limit: 0,
    },
  ];
  const gen: OutlookCase[] = Array.from({ length: GENERATED }, (_, i) => {
    const now = new Date(Date.UTC(int(2025, 2027), int(0, 11), int(1, 28), int(0, 23), int(0, 59)));
    return {
      name: `generated ${i}`,
      now,
      requisitions: Array.from({ length: int(0, 25) }, () => ({
        role: pick(ROLES),
        createdAt: new Date(now.getTime() - int(-40, 1000) * DAY - int(0, DAY)),
        openings: int(-1, 6),
      })),
      market: Array.from({ length: int(0, 4) }, () => ({
        role: pick(ROLES),
        outlook: pick(["rising", "steady", "falling"] as const),
        reason: "synthetic",
      })),
      emerging: Array.from({ length: int(0, 3) }, () => ({
        name: pick(ROLES),
        status: pick(["signal", "emerging", "established"] as const),
      })),
      coverage: Array.from({ length: int(0, 3) }, () => ({
        label: pick(ROLES),
        status: pick(["green", "amber", "red"] as const),
      })),
      marketGrounded: rand() < 0.5,
      ...(rand() < 0.3 ? { limit: int(0, 5) } : {}),
    };
  });
  return [fixed, ...edges, ...gen];
}

/* ------------------------------------------------- the real TypeScript side */

async function tsSelection(cases: SelectionCase[]) {
  const url = process.env["DATABASE_URL"] ?? "";
  if (!["127.0.0.1", "localhost", "::1"].includes(new URL(url).hostname))
    throw new Error("selection parity needs a LOCAL test database (DATABASE_URL on loopback)");
  const { db } = await import("@ats/db/server");
  const { selectionParity } = await import("@ats/matching/server");
  const out: unknown[] = [];
  const stamp = Date.now();
  for (const [i, c] of cases.entries()) {
    const org = (await db.execute<{ id: string }>(sql`
        insert into organizations (name, slug, status)
        values ('Parity synthetic', ${`parity-${stamp}-${i}`}, 'active') returning id`)) as unknown as {
      id: string;
    }[];
    const orgId = (Array.isArray(org) ? org : (org as { rows: { id: string }[] }).rows)[0]!.id;
    try {
      if (c.pairs.length) {
        const req = await db.execute<{ id: string }>(sql`
          insert into requisitions (org_id, code, title, status)
          values (${orgId}::uuid, 'PAR', 'Synthetic', 'approved') returning id`);
        const reqId = (
          (Array.isArray(req) ? req : (req as { rows: { id: string }[] }).rows) as { id: string }[]
        )[0]!.id;
        // One candidate per application, in order, so rows read back in insertion order.
        const values = c.pairs.map(
          (p, k) =>
            sql`(${orgId}::uuid, ${reqId}::uuid, ${p.source}, ${p.stage}::app_stage, ${k}::int)`,
        );
        await db.execute(sql`
          with c as (
            insert into candidates (org_id, full_name, email)
            select ${orgId}::uuid, 'Synthetic ' || g, 'synthetic-' || g || '@parity.invalid'
            from generate_series(0, ${c.pairs.length - 1}) g
            returning id, (regexp_replace(full_name, '\\D', '', 'g'))::int as k
          )
          insert into applications (org_id, requisition_id, candidate_id, source, stage)
          select v.org, v.req, c.id, v.source, v.stage
          from (values ${sql.join(values, sql`, `)}) as v(org, req, source, stage, k)
          join c on c.k = v.k
          order by v.k`);
      }
      // The pairs the shadow caller sends are the rows the TS query read, in
      // the order it read them: captured through the registered hook.
      const { registerSelectionParityHook } = await import("@ats/matching/server");
      let seen: Pair[] = [];
      registerSelectionParityHook(async (_org, pairs, ts) => {
        seen = pairs;
        return ts;
      });
      const ts = await selectionParity(orgId);
      registerSelectionParityHook(null);
      out.push({ request: { orgId: ORG, pairs: seen }, ts });
    } finally {
      await db.execute(sql`delete from organizations where id = ${orgId}::uuid`);
    }
  }
  return out;
}

const iso = (d: Date) => d.toISOString();

function tsCoverage(cases: CoverageCase[]) {
  return cases.map((c) => {
    const rows = computeCoverage(c.demands, c.pool, c.now);
    return {
      request: {
        orgId: ORG,
        now: iso(c.now),
        demands: c.demands.map(({ key, kind, label, skills, demand }) => ({
          key,
          kind,
          label,
          skills,
          demand,
        })),
        pool: c.pool.map((p) => ({
          skills: p.skills,
          isInternal: p.isInternal,
          seenAt: iso(p.seenAt),
        })),
      },
      ts: { rows, summary: summariseCoverage(rows) },
    };
  });
}

function tsOutlook(cases: OutlookCase[]) {
  return cases.map((c) => {
    const trends = roleTrends(c.requisitions, c.now);
    const horizon = historyQuarters(c.requisitions, c.now);
    const rows = rankOutlook({
      trends,
      market: c.market,
      emerging: c.emerging,
      coverage: c.coverage,
      historyQuarters: horizon,
      marketGrounded: c.marketGrounded,
      ...(c.limit !== undefined ? { limit: c.limit } : {}),
    });
    return {
      request: {
        orgId: ORG,
        now: iso(c.now),
        requisitions: c.requisitions.map((r) => ({
          role: r.role,
          createdAt: iso(r.createdAt),
          openings: r.openings,
        })),
        market: c.market,
        emerging: c.emerging,
        coverage: c.coverage,
        marketGrounded: c.marketGrounded,
        // Required by the contract; the copilot caller always sends it (TS default 10).
        limit: c.limit ?? 10,
      },
      ts: {
        rows,
        trends,
        historyQuarters: horizon,
        thinHistory: horizon < 4,
        marketGrounded: c.marketGrounded,
        marketAvailable: c.market.length > 0,
      },
    };
  });
}

/* ---------------------------------------------------------- comparing */

type Diff = { paths: number; maxDelta: number };

/** Exact structural comparison: counts differing leaves and the largest numeric gap. */
function compare(a: unknown, b: unknown, d: Diff = { paths: 0, maxDelta: 0 }): Diff {
  if (typeof a === "number" && typeof b === "number") {
    if (!Object.is(a, b)) {
      d.paths++;
      d.maxDelta = Math.max(d.maxDelta, Math.abs(a - b));
    }
    return d;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) d.paths++;
    for (let i = 0; i < Math.min(a.length, b.length); i++) compare(a[i], b[i], d);
    return d;
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys)
      compare((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], d);
    return d;
  }
  if (a !== b) d.paths++;
  return d;
}

/** The fields each TS caller serves or compares (shadow.ts); generatedAt is a clock. */
const served: Record<string, (r: Record<string, unknown>) => unknown> = {
  "selection-parity": (r) => ({ rows: r["rows"], breaches: r["breaches"] }),
  "pool-coverage": (r) => ({ rows: r["rows"], summary: r["summary"] }),
  "demand-outlook": (r) => ({
    rows: r["rows"],
    trends: r["trends"],
    historyQuarters: r["historyQuarters"],
    thinHistory: r["thinHistory"],
    marketGrounded: r["marketGrounded"],
    marketAvailable: r["marketAvailable"],
  }),
};

/* ---------------------------------------------------------------- run */

const work = KEEP || mkdtempSync(join(tmpdir(), "analytics-parity-"));
try {
  const suites: Record<string, { request: unknown; ts: unknown }[]> = {
    "selection-parity": (await tsSelection(selectionCases())) as {
      request: unknown;
      ts: unknown;
    }[],
    "pool-coverage": tsCoverage(coverageCases()),
    "demand-outlook": tsOutlook(outlookCases()),
  };
  const input = join(work, "requests.json");
  const output = join(work, "responses.json");
  writeFileSync(
    input,
    JSON.stringify(
      Object.fromEntries(Object.entries(suites).map(([k, v]) => [k, v.map((c) => c.request)])),
    ),
  );
  const py = spawnSync(
    "uv",
    [
      "run",
      "--quiet",
      "--project",
      "services/analytics-ml",
      "python",
      "scripts/parity/analytics-ml.py",
      input,
      output,
    ],
    { stdio: ["ignore", "inherit", "inherit"] },
  );
  if (py.status !== 0) throw new Error(`python side failed (exit ${py.status})`);
  const responses = JSON.parse(readFileSync(output, "utf8")) as Record<
    string,
    { status: number; body: Record<string, unknown> }[]
  >;

  let failed = false;
  for (const [name, cases] of Object.entries(suites)) {
    let differing = 0;
    let errors = 0;
    let fields = 0;
    let maxDelta = 0;
    const firstBad: number[] = [];
    cases.forEach((c, i) => {
      const r = responses[name]![i]!;
      if (r.status !== 200) {
        errors++;
        if (firstBad.length < 5) firstBad.push(i);
        return;
      }
      const d = compare(served[name]!(c.ts as Record<string, unknown>), served[name]!(r.body));
      if (d.paths) {
        differing++;
        fields += d.paths;
        maxDelta = Math.max(maxDelta, d.maxDelta);
        if (firstBad.length < 5) firstBad.push(i);
      }
    });
    const ok = differing === 0 && errors === 0;
    failed ||= !ok;
    console.log(
      `${ok ? "PASS" : "FAIL"} ${name}: ${cases.length} cases, ${differing} differing, ${errors} service errors, ${fields} differing fields, max numeric delta ${maxDelta}${firstBad.length ? `, first differing case indexes ${firstBad.join(",")}` : ""}`,
    );
  }
  console.log(`seed ${SEED}, ${GENERATED} generated cases per computation`);
  process.exitCode = failed ? 1 : 0;
} finally {
  if (!KEEP) rmSync(work, { recursive: true, force: true });
  const { db } = await import("@ats/db/server");
  await (db as unknown as { $client?: { end?: () => Promise<void> } }).$client?.end?.();
}
