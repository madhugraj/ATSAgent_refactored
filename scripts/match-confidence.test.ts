/**
 * Confidence v1 (docs/match-evaluation-plan.md §6): the pure rules, and the
 * stored parse confidence against the disposable database.
 * Run: DATABASE_URL=postgres://…/atsagent_test SESSION_SECRET=… bun test scripts/match-confidence.test.ts
 */
import { describe, expect, test } from "bun:test";

import {
  combine,
  confidenceBand,
  cvDate,
  parseConfidence,
  partConfidence,
  pipelineScoring,
  poolScoring,
  requirementConfidence,
  retrievalConfidence,
  withAgreement,
  withItemConfidence,
  yearsFromHistory,
} from "../apps/web/src/lib/match-confidence";
import { buildFormItems, textKey } from "../apps/web/src/lib/match-review";

const NOW = new Date("2026-12-21T00:00:00Z");
const cv = (extra = "") =>
  `Asha Rao  asha@example.com  +91 98450 00000\n` +
  `Senior Engineer at Acme Networks, February 2020 – Present. Ran Kubernetes and PostgreSQL in production.\n` +
  `Engineer at Globex, January 2016 – January 2020. Built Java services.\n`.repeat(12) +
  extra;

describe("parse confidence", () => {
  test("dates and years from roles", () => {
    expect(cvDate("February 2020", NOW)).toBeCloseTo(2020 + 1 / 12, 3);
    expect(cvDate("02/2020", NOW)).toBeCloseTo(2020 + 1 / 12, 3);
    expect(cvDate("Present", NOW)).toBeCloseTo(2026 + 11 / 12, 3);
    expect(cvDate("sometime", NOW)).toBeNull();
    // overlaps merged: 2016–2020 and 2019–2021 = 5 years
    expect(
      yearsFromHistory(
        [
          { start: "January 2016", end: "January 2020" },
          { start: "January 2019", end: "January 2021" },
        ],
        NOW,
      ),
    ).toBeCloseTo(5, 3);
  });

  test("a clean, grounded read is sure; an ungrounded one is not", () => {
    const good = parseConfidence(
      {
        text: cv(),
        email: "asha@example.com",
        phone: null,
        experienceYears: 10.9,
        history: [
          { start: "February 2020", end: "Present", company: "Acme Networks" },
          { start: "January 2016", end: "January 2020", company: "Globex" },
        ],
        skills: ["Kubernetes", "PostgreSQL", "Java"],
        currentEmployer: "Acme Networks",
      },
      NOW,
    );
    expect(good.value).toBeGreaterThanOrEqual(0.95);
    const bad = parseConfidence(
      {
        text: cv(),
        email: "other@example.com",
        phone: null,
        experienceYears: 3,
        history: [
          { start: "February 2024", end: "January 2020", company: "Initech" },
          { start: "January 2010", end: "January 2020", company: "Hooli" },
        ],
        skills: ["Rust", "Erlang", "Kubernetes"],
        currentEmployer: "Initech",
      },
      NOW,
    );
    expect(bad.value).toBeLessThan(0.7);
    const keys = bad.checks.filter((c) => !c.ok).map((c) => c.key);
    expect(keys).toEqual(
      expect.arrayContaining(["years", "dates", "email", "skills_grounded", "employers_grounded"]),
    );
    expect(bad.checks.find((c) => c.key === "email")?.score).toBe(0.85);
    expect(confidenceBand(0.5, 2)).toBe(0.15);
  });

  test("short or two-column text lowers it", () => {
    const short = parseConfidence({
      text: "Asha Rao, engineer",
      email: null,
      phone: null,
      experienceYears: null,
      history: [],
      skills: [],
      currentEmployer: null,
    });
    expect(short.checks.find((c) => c.key === "text_length")?.ok).toBe(false);
    const cols = parseConfidence({
      text: Array.from(
        { length: 20 },
        () => "Kubernetes in production      Languages: English",
      ).join("\n"),
      email: null,
      phone: null,
      experienceYears: null,
      history: [],
      skills: [],
      currentEmployer: null,
    });
    expect(cols.checks.find((c) => c.key === "two_columns")?.ok).toBe(false);
  });
});

describe("scoring and retrieval confidence", () => {
  test("requirement ratings: cited and demonstrated is surest, partial least", () => {
    const met = requirementConfidence({
      requirement: "K8s",
      kind: "must",
      verdict: "met",
      strength: "demonstrated",
      evidence: [{}],
    });
    const partial = requirementConfidence({
      requirement: "K8s",
      kind: "must",
      verdict: "partial",
      evidence: [],
    });
    expect(met).toBeGreaterThan(0.9);
    expect(partial).toBeLessThan(0.5);
  });

  test("borderline parts and cut-off margins are less sure", () => {
    expect(partConfidence(50)).toBeCloseTo(0.6, 3);
    expect(partConfidence(100)).toBeCloseTo(0.95, 3);
    expect(retrievalConfidence({ score: 61, mustShare: null }).value).toBeLessThan(0.6);
    expect(retrievalConfidence({ score: 95, mustShare: null }).value).toBe(1);
  });

  test("reviewer agreement counts only from 30 answers", () => {
    expect(withAgreement(0.9, { answers: 29, agreed: 0 })).toBe(0.9);
    expect(withAgreement(0.9, { answers: 30, agreed: 15 })).toBeCloseTo(0.7, 3);
  });

  test("overall is the weakest layer; band narrows with answers", () => {
    const c = combine({
      parse: { value: 0.95, checks: [] },
      retrieval: retrievalConfidence({ score: 62, mustShare: 0.5 }),
      scoring: pipelineScoring(
        [
          { key: "skills", score: 55, weight: 60 },
          { key: "social", score: 0, weight: 0 },
        ],
        2,
      ),
    });
    expect(c.value).toBe(Math.min(c.parse!, c.retrieval!, c.scoring!));
    expect(c.reasons.length).toBeGreaterThan(0);
    expect(confidenceBand(0.8, 0)).toBe(0.15);
    expect(confidenceBand(0.8, 100)).toBeLessThan(0.1);
    expect(poolScoring([]).value).toBe(1);
  });

  test("review questions get their own confidence", () => {
    const input = {
      subjectKind: "pool_rank" as const,
      candidate: { experience_years: 4 },
      pool: {
        requirements: [
          {
            requirement: "Kubernetes",
            kind: "must" as const,
            verdict: "partial" as const,
            evidence: [],
          },
        ],
      },
    };
    const items = withItemConfidence(
      buildFormItems(input),
      input,
      { value: 0.8, checks: [{ key: "years", ok: false, score: 0.5, detail: "" }] },
      70,
    );
    const by = new Map(items.map((i) => [i.key, i.confidence]));
    expect(by.get(`req:${textKey("Kubernetes")}`)).toBeCloseTo(0.45, 3);
    expect(by.get("experience_years")).toBe(0.5);
    expect(by.get("location")).toBe(0.8);
    expect(typeof by.get("belongs")).toBe("number");
  });
});

describe("workbench rules (phase 3)", () => {
  test("Wilson interval: none without answers, narrows with more", async () => {
    const { wilson } = await import("../apps/web/src/lib/match-confidence");
    expect(wilson(0, 0)).toBeNull();
    const few = wilson(4, 5)!;
    const many = wilson(80, 100)!;
    expect(few.p).toBe(0.8);
    expect(many.high - many.low).toBeLessThan(few.high - few.low);
    expect(few.low).toBeGreaterThanOrEqual(0);
    expect(few.high).toBeLessThanOrEqual(1);
  });

  test("priority puts unsure, important results first", async () => {
    const { evalPriority, evalImpact } = await import("../apps/web/src/lib/match-confidence");
    expect(evalImpact({ rank: 3, score: 90 })).toBe(1);
    expect(evalImpact({ rank: 30, score: 72 })).toBe(0.8);
    expect(evalImpact({ rank: 30, score: 30 })).toBe(0.5);
    expect(evalPriority(0.4, 1)).toBeGreaterThan(evalPriority(0.9, 1));
    expect(evalPriority(0.4, 1)).toBeGreaterThan(evalPriority(0.4, 0.5));
  });

  test("stop rule: measured layers high, estimate settled, or nothing left", async () => {
    const { stopReason } = await import("../apps/web/src/lib/match-confidence");
    expect(
      stopReason({
        layers: [
          { answers: 6, low: 0.9 },
          { answers: 2, low: 0.2 },
        ],
        progress: [],
        remaining: 4,
      }),
    ).toContain("0.85");
    expect(
      stopReason({
        layers: [{ answers: 6, low: 0.5 }],
        progress: [0.7, 0.7, 0.705, 0.7, 0.702],
        remaining: 4,
      }),
    ).toContain("last 5 answers");
    expect(stopReason({ layers: [], progress: [0.5, 0.9], remaining: 0 })).toContain("reviewed");
    expect(
      stopReason({ layers: [{ answers: 6, low: 0.5 }], progress: [0.5, 0.9], remaining: 3 }),
    ).toBeNull();
  });
});

describe("workbench sample (phase 3)", () => {
  test("strata: top 10, near the cut-offs, low confidence, a spot check, never shown", async () => {
    const { pickSample, isOverlap } =
      await import("../apps/web/src/server/match-eval/workbench.server");
    const ranked = Array.from({ length: 60 }, (_, i) => ({
      candidateId: `c${i}`,
      score: 95 - i,
      kind: "pool_rank" as const,
      rank: i + 1,
    }));
    const confidence = new Map(ranked.map((r, i) => [r.candidateId, i % 7 === 0 ? 0.5 : 0.9]));
    const never = Array.from({ length: 30 }, (_, i) => ({ candidateId: `n${i}` }));
    const s = pickSample(ranked, confidence, never, 10, () => 0.3);
    const count = (k: string) => s.filter((x) => x.stratum === k).length;
    expect(count("top")).toBe(10);
    expect(s.filter((x) => x.stratum === "top").map((x) => x.candidateId)).toEqual(
      ranked.slice(0, 10).map((r) => r.candidateId),
    );
    expect(count("cutoff")).toBe(10);
    expect(
      s
        .filter((x) => x.stratum === "cutoff")
        .every((x) => {
          const sc = ranked.find((r) => r.candidateId === x.candidateId)!.score;
          return Math.min(Math.abs(sc - 60), Math.abs(sc - 75)) <= 10;
        }),
    ).toBe(true);
    expect(count("low_confidence")).toBeGreaterThan(0);
    expect(
      s.filter((x) => x.stratum === "low_confidence").every((x) => (x.confidence ?? 1) < 0.65),
    ).toBe(true);
    expect(count("spot_check")).toBeGreaterThanOrEqual(1);
    expect(count("never_shown")).toBe(10);
    // Half are the next down the evidence ranking.
    expect(s.filter((x) => x.stratum === "never_shown").map((x) => x.candidateId)).toEqual(
      expect.arrayContaining(["n0", "n1", "n2", "n3", "n4"]),
    );
    expect(new Set(s.map((x) => x.candidateId)).size).toBe(s.length);
    // About one in five is also asked of a second reviewer, the same every time.
    const ids = Array.from(
      { length: 1000 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    );
    const share = ids.filter(isOverlap).length / ids.length;
    expect(share).toBeGreaterThan(0.1);
    expect(share).toBeLessThan(0.3);
    expect(isOverlap(ids[7]!)).toBe(isOverlap(ids[7]!));
  });
});

describe("calibration and trend (phase 5)", () => {
  test("isotonic fit is non-decreasing and follows the data", async () => {
    const { isotonicFit, calibrate } = await import("../apps/web/src/lib/match-confidence");
    // Shown 0.9 but reviewers agreed only half the time; shown 0.5, agreed rarely.
    const pts = [
      ...Array.from({ length: 10 }, (_, i) => ({ x: 0.5, y: i < 2 ? 1 : 0, w: 1 })),
      ...Array.from({ length: 10 }, (_, i) => ({ x: 0.9, y: i < 5 ? 1 : 0, w: 1 })),
      // A violator: low confidence that happened to agree.
      { x: 0.3, y: 1, w: 1 },
    ];
    const map = isotonicFit(pts);
    for (let i = 1; i < map.length; i++) expect(map[i]!.y).toBeGreaterThanOrEqual(map[i - 1]!.y);
    expect(calibrate(map, 0.9)).toBeCloseTo(0.5, 2);
    expect(calibrate(map, 0.95)).toBeCloseTo(0.5, 2);
    expect(calibrate(map, 0.5)).toBeLessThan(0.3);
    expect(calibrate(null, 0.7)).toBe(0.7);
    // Clamped away from 0 and 1.
    expect(isotonicFit([{ x: 0.9, y: 1, w: 5 }])[0]!.y).toBe(0.98);
  });

  test("a calibrated result takes the weakest calibrated layer and says so", async () => {
    const { combine, withCalibration } = await import("../apps/web/src/lib/match-confidence");
    const c = combine({
      parse: { value: 0.95, checks: [] },
      retrieval: { value: 0.8, checks: [] },
      scoring: { value: 0.9, reasons: [] },
    });
    expect(c.calibrated).toBe(false);
    const cal = withCalibration(c, { parse: [{ x: 1, y: 0.6 }] });
    expect(cal.parse).toBe(0.6);
    expect(cal.value).toBe(0.6);
    expect(cal.calibrated).toBe(true);
    expect(withCalibration(c, {})).toBe(c);
  });

  test("outcomes and the monthly trend", async () => {
    const { outcomeOf, qualityTrend } = await import("../apps/web/src/lib/match-confidence");
    expect(outcomeOf("hired")).toBe(true);
    expect(outcomeOf("l2")).toBe(true);
    expect(outcomeOf("rejected")).toBe(false);
    expect(outcomeOf("l1")).toBeNull();
    const t = qualityTrend(
      [
        { month: "2026-11", verdict: "up", shown: true, outcome: true },
        { month: "2026-11", verdict: "down", shown: true, outcome: true },
        { month: "2026-12", verdict: "up", shown: true, outcome: null },
        { month: "2026-12", verdict: "down", shown: false, outcome: null },
      ],
      [
        { month: "2026-12", layer: "rank", agreed: true, weight: 1 },
        { month: "2026-12", layer: "retrieval", agreed: false, weight: 1 },
      ],
    );
    expect(t.map((m) => m.month)).toEqual(["2026-11", "2026-12"]);
    expect(t[0]).toMatchObject({ reviews: 2, judgedGood: 0.5, outcomes: { linked: 2, agreed: 1 } });
    expect(t[1]!.judgedGood).toBe(1);
    expect(t[1]!.layers).toEqual({ parse: null, retrieval: 0.5, scoring: null });
  });
});
