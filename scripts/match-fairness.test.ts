/**
 * Match evaluation follow-ups (docs/match-evaluation-plan.md §8–§9): the
 * fairness check that unlocks weight changes, reviewer weights, the
 * contradiction rule, requirement-rule direction and watched CV fields.
 */
import { describe, expect, test } from "bun:test";

import {
  fieldMatters,
  fieldSettled,
  watchParse,
  WATCHED_PARSE,
} from "../apps/web/src/lib/match-confidence";
import {
  experienceBand,
  fairnessCheck,
  proposeWeights,
  type FairnessCandidate,
} from "../apps/web/src/lib/match-fairness";
import {
  cohenKappa,
  proposeFixes,
  reviewerWeight,
  type ProposalAnswer,
} from "../apps/web/src/lib/match-fixes";
import { contradictsEvidence } from "../apps/web/src/lib/match-review";

const W = { skills: 40, experience: 20, career: 15, impact: 10, education: 10, social: 5 };

describe("proposed weights", () => {
  test("move the leaning part by a step and keep the total", () => {
    const p = proposeWeights(W, [{ dim: "skills", direction: "up" }])!;
    expect(p.skills).toBe(45);
    expect(Object.values(p).reduce((a, b) => a + b, 0)).toBe(100);
    const d = proposeWeights(W, [{ dim: "experience", direction: "down" }])!;
    expect(d.experience).toBe(15);
    expect(Object.values(d).reduce((a, b) => a + b, 0)).toBe(100);
  });
  test("custom weights shrink the built-in total", () => {
    const cur = { ...W, skills: 30 };
    const p = proposeWeights(cur, [{ dim: "skills", direction: "up" }], 5, 90)!;
    expect(Object.values(p).reduce((a, b) => a + b, 0)).toBe(90);
  });
  test("no lean, no proposal", () => {
    expect(proposeWeights(W, [])).toBeNull();
  });
});

const cand = (
  i: number,
  skills: number,
  experience: number,
  source: string,
): FairnessCandidate => ({
  id: `c${i}`,
  parts: { skills, experience, career: 50, impact: 50, education: 50, social: 50 },
  groups: { source, language: "en", country: "in", experience: experienceBand(5) },
});

describe("fairness check", () => {
  test("too few candidates is not checked", () => {
    const r = fairnessCheck([cand(1, 50, 50, "a")], W, W);
    expect(r.checked).toBe(false);
    expect(r.passed).toBe(false);
  });
  test("a change that empties one group's selections fails", () => {
    // Referrals are strong on experience, sourced candidates on skills.
    const cs = [
      ...[...Array(20)].map((_, i) => cand(i, 40, 90, "referral")),
      ...[...Array(20)].map((_, i) => cand(100 + i, 90, 20, "sourced")),
    ];
    const toSkills = { ...W, skills: 80, experience: 0 };
    const r = fairnessCheck(cs, { ...W, skills: 20, experience: 60 }, toSkills);
    expect(r.checked).toBe(true);
    expect(r.passed).toBe(false);
    expect(r.problems.join(" ")).toMatch(/referral/);
  });
  test("a change that moves no one passes", () => {
    const cs = [...Array(40)].map((_, i) => cand(i, i, i, i % 2 ? "a" : "b"));
    const r = fairnessCheck(cs, W, W);
    expect(r.checked).toBe(true);
    expect(r.passed).toBe(true);
    expect(r.moved).toBe(0);
  });
  test("experience bands", () => {
    expect(experienceBand(1)).toBe("0–2 yrs");
    expect(experienceBand(5)).toBe("3–7 yrs");
    expect(experienceBand(10)).toBe("8–14 yrs");
    expect(experienceBand(20)).toBe("15+ yrs");
    expect(experienceBand(null)).toBeNull();
  });
});

describe("reviewer weight", () => {
  test("kappa: perfect, chance and none", () => {
    expect(
      cohenKappa([
        ["a", "a"],
        ["b", "b"],
      ]),
    ).toBe(1);
    expect(
      cohenKappa([
        ["a", "b"],
        ["b", "a"],
      ]),
    ).toBeLessThan(0);
    expect(cohenKappa([])).toBeNull();
  });
  test("neutral until enough, then clamped", () => {
    expect(reviewerWeight({ overlaps: 5, kappa: 0, outcomes: 0, outcomeAgreement: null })).toBe(1);
    expect(reviewerWeight({ overlaps: 25, kappa: 0.1, outcomes: 0, outcomeAgreement: null })).toBe(
      0.3,
    );
    expect(reviewerWeight({ overlaps: 25, kappa: 0.8, outcomes: 0, outcomeAgreement: null })).toBe(
      0.8,
    );
    expect(reviewerWeight({ overlaps: 25, kappa: 0.8, outcomes: 12, outcomeAgreement: 0.5 })).toBe(
      0.56,
    );
  });
});

describe("contradiction of cited evidence", () => {
  const item = { layer: "scoring" as const, key: "req:pg", ai: "met", aiEvidence: ["claim1"] };
  test("missing against the candidate's own cited line contradicts", () => {
    expect(contradictsEvidence(item, "missing", new Set(["claim1"]))).toBe(true);
  });
  test("partial, another candidate's line, or no citation does not", () => {
    expect(contradictsEvidence(item, "partial", new Set(["claim1"]))).toBe(false);
    expect(contradictsEvidence(item, "missing", new Set(["other"]))).toBe(false);
    expect(contradictsEvidence({ ...item, aiEvidence: [] }, "missing", new Set(["claim1"]))).toBe(
      false,
    );
    expect(contradictsEvidence({ ...item, ai: "missing" }, "missing", new Set(["claim1"]))).toBe(
      false,
    );
  });
});

const pa = (o: Partial<ProposalAnswer>): ProposalAnswer => ({
  requisitionId: "r1",
  reviewId: Math.random().toString(),
  layer: "scoring",
  key: "req:pg",
  answer: "met",
  ai: "met",
  aiLabel: "PostgreSQL in production",
  weight: 1,
  cited: null,
  reasonCode: null,
  ...o,
});

describe("requirement rule direction", () => {
  test("reviewers rating down make it strict", () => {
    const xs = [...Array(10)]
      .map(() => pa({}))
      .concat([...Array(6)].map(() => pa({ answer: "missing" })));
    const r = proposeFixes(xs).find((p) => p.kind === "requirement_rule")!;
    expect(r.detail["rule"]).toBe("strict");
    expect(r.detail["key"]).toBe("req:pg");
  });
  test("reviewers rating up make it lenient", () => {
    const xs = [...Array(10)]
      .map(() => pa({ ai: "partial", answer: "partial" }))
      .concat([...Array(6)].map(() => pa({ ai: "partial", answer: "met" })));
    const r = proposeFixes(xs).find((p) => p.kind === "requirement_rule")!;
    expect(r.detail["rule"]).toBe("lenient");
  });
});

describe("watched CV fields", () => {
  test("lower the CV-read confidence and say which field", () => {
    const w = watchParse({ value: 0.9, checks: [] }, ["experience_years"])!;
    expect(w.value).toBe(WATCHED_PARSE);
    expect(w.checks[0]!.detail).toContain("experience years");
    expect(watchParse({ value: 0.9, checks: [] }, [])!.value).toBe(0.9);
  });
});

describe("where a watched field is flagged", () => {
  const role = {
    location: "Oberursel, Germany",
    workMode: "onsite",
    experienceMin: 0,
    weights: { experience: 15, education: 10, career: 0 },
  };
  test("only where the role uses the field", () => {
    expect(fieldMatters("location", role)).toBe(true);
    expect(fieldMatters("location", { ...role, workMode: "remote" })).toBe(false);
    expect(fieldMatters("location", { ...role, location: null })).toBe(false);
    expect(fieldMatters("experience_years", role)).toBe(true);
    expect(
      fieldMatters("experience_years", { ...role, weights: { ...role.weights, experience: 0 } }),
    ).toBe(false);
    expect(fieldMatters("current_employer", role)).toBe(false);
    expect(fieldMatters("skills", role)).toBe(true);
  });
  test("not for a candidate a reviewer has settled", () => {
    expect(fieldSettled(undefined)).toBe(false);
    expect(fieldSettled({ answer: "correct", corrected: null, current: "Madrid" })).toBe(true);
    expect(
      fieldSettled({ answer: "wrong", corrected: "Barcelona, Spain", current: "barcelona, spain" }),
    ).toBe(true);
    // Corrected but not yet written to the record: still worth a look.
    expect(fieldSettled({ answer: "wrong", corrected: "Barcelona", current: "Madrid" })).toBe(
      false,
    );
    expect(fieldSettled({ answer: "wrong", corrected: null, current: "Madrid" })).toBe(false);
  });
});
