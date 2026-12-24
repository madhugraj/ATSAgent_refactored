/**
 * Match evaluation, phase 4 rules (docs/match-evaluation-plan.md §8–§10):
 * when a review batch is due, its genuineness checks, and the fix proposals.
 */
import { describe, expect, test } from "bun:test";

import {
  batchDue,
  batchStats,
  proposeFixes,
  termOf,
  type BatchAnswer,
  type ProposalAnswer,
} from "../apps/web/src/lib/match-fixes";

const DAY = 86_400_000;
const now = new Date("2026-12-21T02:00:00Z");
const ago = (d: number) => new Date(now.getTime() - d * DAY);

describe("batch cadence", () => {
  test("nothing waiting is never due", () => {
    expect(
      batchDue({
        cadence: "dynamic",
        lastBatchAt: null,
        firstUnbatchedAt: null,
        unbatched: 0,
        now,
      }),
    ).toBe(false);
  });
  test("weekly and fortnightly count from the last batch", () => {
    const base = { firstUnbatchedAt: ago(30), unbatched: 3, now };
    expect(batchDue({ ...base, cadence: "weekly", lastBatchAt: ago(6) })).toBe(false);
    expect(batchDue({ ...base, cadence: "weekly", lastBatchAt: ago(7) })).toBe(true);
    expect(batchDue({ ...base, cadence: "fortnightly", lastBatchAt: ago(10) })).toBe(false);
    expect(batchDue({ ...base, cadence: "fortnightly", lastBatchAt: ago(14) })).toBe(true);
  });
  test("dynamic: 100 answers, or a week", () => {
    expect(
      batchDue({
        cadence: "dynamic",
        lastBatchAt: ago(1),
        firstUnbatchedAt: ago(1),
        unbatched: 100,
        now,
      }),
    ).toBe(true);
    expect(
      batchDue({
        cadence: "dynamic",
        lastBatchAt: ago(1),
        firstUnbatchedAt: ago(1),
        unbatched: 99,
        now,
      }),
    ).toBe(false);
    expect(
      batchDue({
        cadence: "dynamic",
        lastBatchAt: ago(8),
        firstUnbatchedAt: ago(1),
        unbatched: 1,
        now,
      }),
    ).toBe(true);
  });
});

const ans = (o: Partial<BatchAnswer> & { id: string; reviewer: string }): BatchAnswer => ({
  reviewId: o.id,
  subject: "s1",
  layer: "scoring",
  key: "req:abc",
  answer: "met",
  ai: "met",
  weight: 1,
  ...o,
});

describe("batch checks", () => {
  test("counted, rushed, unusual reviewers and overlap", () => {
    const rows: BatchAnswer[] = [];
    // Reviewer A disputes everything; B and C agree with the AI.
    for (let i = 0; i < 12; i++)
      rows.push(ans({ id: `a${i}`, reviewer: "A", answer: "missing", subject: `s${i}` }));
    for (let i = 0; i < 12; i++) rows.push(ans({ id: `b${i}`, reviewer: "B", subject: `s${i}` }));
    for (let i = 0; i < 12; i++) rows.push(ans({ id: `d${i}`, reviewer: "D", subject: `t${i}` }));
    rows.push(ans({ id: "c0", reviewer: "C", weight: 0.5, subject: "x" }));
    rows.push(ans({ id: "c1", reviewer: "C", weight: 0, subject: "y" }));
    const s = batchStats(rows);
    expect(s.answers).toBe(38);
    expect(s.counted).toBe(37);
    expect(s.notCounted).toBe(1);
    expect(s.lowEffort).toBe(1);
    expect(s.outliers.map((o) => o.reviewer)).toContain("A");
    expect(s.outliers.find((o) => o.reviewer === "A")?.disputeRate).toBe(1);
    expect(s.flagged).toContain("a0");
    expect(s.flagged).toContain("c0");
    expect(s.flagged).not.toContain("b0");
    expect(s.outliers.map((o) => o.reviewer)).toEqual(["A"]);
    // A and B answered the same 12 questions and disagreed on all of them.
    expect(s.overlap).toEqual({ pairs: 12, agreed: 0 });
    // Two reviewers alone can't tell who is unusual.
    expect(batchStats(rows.filter((r) => r.reviewer !== "D")).outliers).toHaveLength(0);
  });
});

const pa = (o: Partial<ProposalAnswer>): ProposalAnswer => ({
  requisitionId: "r1",
  reviewId: crypto.randomUUID(),
  layer: "scoring",
  key: "gap:k8s",
  answer: "present",
  ai: "absent",
  aiLabel: "The AI says this is missing: Kubernetes. Is it in the CV?",
  weight: 1,
  cited: "K8s",
  reasonCode: null,
  ...o,
});

describe("fix proposals", () => {
  test("the term a question is about", () => {
    expect(termOf("gap:x", "The AI says this is missing: Kubernetes. Is it in the CV?")).toBe(
      "Kubernetes",
    );
    expect(termOf("req:x", "Kubernetes in production")).toBe("Kubernetes in production");
    expect(termOf("dim:skills", "Skills")).toBeNull();
  });

  test("a glossary term needs two reviews citing the same other wording", () => {
    expect(proposeFixes([pa({})]).filter((p) => p.kind === "glossary_term")).toHaveLength(0);
    const two = proposeFixes([pa({}), pa({})]).filter((p) => p.kind === "glossary_term");
    expect(two).toHaveLength(1);
    expect(two[0]!.detail).toEqual({ label: "Kubernetes", term: "K8s" });
    expect(two[0]!.status).toBe("open");
    // The same words, an uncited answer, or a weight-0 answer suggest nothing.
    expect(proposeFixes([pa({ cited: "Kubernetes" }), pa({ cited: "kubernetes" })]).length).toBe(0);
    expect(proposeFixes([pa({ cited: null }), pa({ cited: null })]).length).toBe(0);
    expect(proposeFixes([pa({ weight: 0 }), pa({ weight: 0 })]).length).toBe(0);
  });

  test("a requirement rule: 15 answers and under 75% agreement", () => {
    const req = (answer: string) =>
      pa({ key: "req:pg", aiLabel: "PostgreSQL in production", ai: "met", answer, cited: null });
    const fine = [...Array(12)]
      .map(() => req("met"))
      .concat([...Array(3)].map(() => req("missing")));
    expect(proposeFixes(fine).filter((p) => p.kind === "requirement_rule")).toHaveLength(0);
    const bad = [...Array(10)]
      .map(() => req("met"))
      .concat([...Array(6)].map(() => req("missing")));
    const r = proposeFixes(bad).filter((p) => p.kind === "requirement_rule");
    expect(r).toHaveLength(1);
    expect(r[0]!.evidence).toMatchObject({ answers: 16 });
    expect(r[0]!.detail["mostCommonCorrection"]).toBe("met→missing");
  });

  test("a weight change is always locked", () => {
    const dim = (answer: string) => pa({ key: "dim:skills", answer, ai: "62", cited: null });
    const few = proposeFixes([...Array(10)].map(() => dim("too_high")));
    const w = few.find((p) => p.kind === "weight_change")!;
    expect(w.status).toBe("locked");
    expect(String(w.detail["lockedBecause"])).toContain("Needs 50");
    const many = proposeFixes([...Array(60)].map(() => dim("too_low")));
    const w2 = many.find((p) => p.kind === "weight_change")!;
    expect(w2.status).toBe("locked");
    expect(String(w2.detail["lockedBecause"])).toContain("adverse-impact");
    expect(w2.title).toContain("more weight on skills");
  });

  test("a parse issue needs three reviews on the same field", () => {
    const p = (n: number) =>
      proposeFixes(
        [...Array(n)].map(() =>
          pa({ layer: "parse", key: "experience_years", answer: "wrong", ai: "12", cited: null }),
        ),
      );
    expect(p(2).filter((x) => x.kind === "parse_issue")).toHaveLength(0);
    expect(p(3).filter((x) => x.kind === "parse_issue")).toHaveLength(1);
  });
});
