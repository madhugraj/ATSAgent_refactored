/**
 * The matching-ml parity check's own rules (scripts/parity/matching-ml.*): it
 * must fail on every kind of miss in phase9c-switchover-plan.md §5a. The check
 * itself needs the Python environment, so it is run by hand.
 */
import { describe, expect, test } from "bun:test";
import { matchingScenarios } from "./evals/matching-scenarios";
import { scenarioAnswer, syntheticCases } from "./parity/matching-ml.cases";
import { evaluate, spearman, type Pair, type ScoreSet } from "./parity/matching-ml.marks";

const set = (overall: number): ScoreSet => ({
  overall,
  skills: 50,
  experience: 50,
  career: 50,
  impactInnovation: 50,
  education: 50,
  social: 50,
});

/** 200 candidates in 10 requisitions, equal on both sides, none near the threshold. */
const equalPairs = (): Pair[] =>
  Array.from({ length: 200 }, (_, i) => ({
    requisition: `r${i % 10}`,
    ts: set(20 + Math.floor(i / 10)),
    py: set(20 + Math.floor(i / 10)),
    tsSelect: false,
    pySelect: false,
  }));

const failuresAfter = (change: (pairs: Pair[]) => void): string => {
  const pairs = equalPairs();
  change(pairs);
  return evaluate(pairs).failures.join("; ");
};

describe("the §5a marks", () => {
  test("equal scores pass; an empty run does not", () => {
    expect(evaluate(equalPairs()).failures).toEqual([]);
    expect(evaluate([]).failures).toEqual(["no cases were compared"]);
  });

  test("1 point apart passes within 1% of cases and fails above it", () => {
    const off = (n: number) => (pairs: Pair[]) => {
      for (let i = 0; i < n; i++) pairs[i]!.py!.skills = 51;
    };
    expect(failuresAfter(off(2))).toBe("");
    expect(failuresAfter(off(3))).toContain("skills: equal in fewer than 99%");
  });

  test("a single 2-point difference fails, and so does a score that is not a number", () => {
    expect(failuresAfter((p) => (p[0]!.py!.career = 52))).toContain("career: 1 cases more than 1");
    expect(failuresAfter((p) => (p[0]!.py!.career = NaN))).toContain("career: 1 cases more than 1");
  });

  test("a case without a servable answer fails", () => {
    expect(failuresAfter((p) => (p[0]!.py = null))).toContain("1 cases got no servable answer");
  });

  test("crossing the shortlist threshold or changing the recommendation fails", () => {
    const crossed = failuresAfter((p) => {
      p[199]!.ts = set(75);
      p[199]!.py = set(74);
    });
    expect(crossed).toContain("1 candidates changed shortlist side");
    expect(failuresAfter((p) => (p[0]!.pySelect = true))).toContain("changed shortlist side");
  });

  test("a changed order fails the ranking and the top 10", () => {
    const reversed = failuresAfter((p) => {
      const scores = p.filter((x) => x.requisition === "r0").map((x) => x.ts.overall);
      for (const x of p.filter((y) => y.requisition === "r0")) x.py = set(scores.pop()!);
    });
    expect(reversed).toContain("Spearman below 0.99 in 1 requisitions");
    expect(reversed).toContain("top 10 changed in 1 requisitions");
  });

  test("spearman averages tied ranks", () => {
    expect(spearman([1, 2, 3], [3, 2, 1])).toBe(-1);
    expect(spearman([1, 1, 2, 3], [1, 2, 3, 4])).toBeCloseTo(0.9487, 4);
    expect(spearman([5, 5, 5], [5, 5, 5])).toBe(1);
    expect(spearman([5, 5, 5], [5, 5, 6])).toBe(0);
  });
});

describe("the cases", () => {
  test("the synthetic set repeats for a seed and covers both history sources", () => {
    const cases = syntheticCases(1, 20);
    expect(syntheticCases(1, 20)).toEqual(cases);
    expect(syntheticCases(2, 20)).not.toEqual(cases);
    expect(new Set(cases.map((c) => c.segment)).size).toBe(2);
  });

  test("every eval:matching scenario has its own stand-in model answer", () => {
    const answers = matchingScenarios().map((s) => scenarioAnswer(s.name));
    expect(answers).not.toContain(null);
    expect(new Set(answers).size).toBe(answers.length);
  });
});
