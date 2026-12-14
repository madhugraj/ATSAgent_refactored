/**
 * The hiring journey's later steps (src/server/desk/journey-steps.ts): each live
 * candidate sits in one step; a step is current while someone is in it.
 * Pure — no database. Run: bun test scripts/journey-steps.test.ts
 */
import { describe, expect, test } from "bun:test";
import {
  candidateStep,
  laterStepStates,
  type CandidateFacts,
} from "../apps/web/src/server/desk/journey-steps";

const f = (o: Partial<CandidateFacts>): CandidateFacts => ({
  stage: "l1",
  offers: [],
  decision: null,
  heldLevel: 0,
  finalLevel: 3,
  ...o,
});

describe("which step a candidate is in", () => {
  test("rounds still to hold → Interviews; all held → Hiring decision", () => {
    expect(candidateStep(f({ stage: "l2", heldLevel: 1 }))).toBe("interviews");
    expect(candidateStep(f({ stage: "l3", heldLevel: 3 }))).toBe("decision");
  });
  test("a sent-back decision that added a round goes back to Interviews", () => {
    expect(
      candidateStep(f({ stage: "l3", heldLevel: 2, finalLevel: 3, decision: "rejected" })),
    ).toBe("interviews");
  });
  test("an approved decision, a live offer or offer_pending → Offer", () => {
    expect(candidateStep(f({ stage: "l3", heldLevel: 3, decision: "approved" }))).toBe("offer");
    expect(candidateStep(f({ stage: "l3", offers: ["draft"] }))).toBe("offer");
    expect(candidateStep(f({ stage: "offer_pending", offers: ["pending_cbo"] }))).toBe("offer");
  });
  test("released or accepted → Pre-onboarding & joining; joined and stopped are out", () => {
    expect(candidateStep(f({ stage: "offer_released", offers: ["released"] }))).toBe("joining");
    expect(candidateStep(f({ stage: "l3", offers: ["accepted"] }))).toBe("joining");
    expect(candidateStep(f({ stage: "joined" }))).toBe("joined");
    expect(candidateStep(f({ stage: "rejected" }))).toBeNull();
    expect(candidateStep(f({ stage: "on_hold" }))).toBeNull();
  });
});

describe("the later steps' states", () => {
  test("from stored facts: two candidates at different steps of one role", () => {
    const where = [
      f({ stage: "l2", heldLevel: 1 }),
      f({ stage: "offer_released", heldLevel: 3, offers: ["released"], decision: "approved" }),
    ].map(candidateStep);
    expect(where).toEqual(["interviews", "joining"]);
    const s = laterStepStates(where);
    expect([s.interviews.state, s.decision.state, s.offer.state, s.joining.state]).toEqual([
      "current",
      "done",
      "done",
      "current",
    ]);
  });
  test("one in rounds, one in pre-onboarding: 6 and 9 current, 7 and 8 done", () => {
    expect(laterStepStates(["interviews", "joining"])).toEqual({
      interviews: { state: "current", here: 1 },
      decision: { state: "done", here: 0 },
      offer: { state: "done", here: 0 },
      joining: { state: "current", here: 1 },
    });
  });
  test("the second candidate reaching the decision makes step 7 current again", () => {
    const s = laterStepStates(["decision", "joining"]);
    expect(s.interviews.state).toBe("done");
    expect(s.decision.state).toBe("current");
    expect(s.offer.state).toBe("done");
  });
  test("nobody past screening: all to come; everyone joined: all done", () => {
    expect(Object.values(laterStepStates([null])).map((x) => x.state)).toEqual([
      "todo",
      "todo",
      "todo",
      "todo",
    ]);
    expect(Object.values(laterStepStates(["joined"])).map((x) => x.state)).toEqual([
      "done",
      "done",
      "done",
      "done",
    ]);
  });
});
