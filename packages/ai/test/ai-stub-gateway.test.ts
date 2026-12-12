/**
 * AI stub through the real gateway: (a) it lives inside aiJson / aiResearchJson /
 * aiAgentStep, (c) one zero-token "stub" ledger row per call and NO training
 * capture, and it short-circuits BEFORE any organisation key (BYO) or fallback
 * path: the database is a trap that records any touch.
 *
 * Runs in its own bun process (package test script: one file per process), so
 * the env and mocks below cannot leak into other suites.
 */
import { expect, mock, test } from "bun:test";
import { z } from "zod";

process.env["SESSION_SECRET"] ??= "ai-stub-test-session-secret-0123456789abcdef";
process.env["AI_STUB"] = "1";
process.env["AI_STUB_ACK"] = "local-cutover-test";
process.env["DATABASE_URL"] = "postgres:///ai_stub_never_connected";
for (const k of [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GOOGLE_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "VERTEX_PROJECT",
  "KUBERNETES_SERVICE_HOST",
])
  delete process.env[k];

const touched: string[] = [];
const trap: unknown = new Proxy(() => trap, {
  get: (_t, p) => {
    if (typeof p === "string" && p !== "then") touched.push(p);
    return trap;
  },
  apply: () => trap,
});
const realDb = await import("@ats/db/server");
mock.module("@ats/db/server", () => ({ ...realDb, db: trap }));

const ledger: Array<Record<string, unknown>> = [];
mock.module("../src/server/ai-usage", () => ({
  recordAiUsage: async (row: Record<string, unknown>) => {
    ledger.push(row);
  },
}));
let captured = 0;
mock.module("../src/server/training/capture.server", () => ({
  withInferenceCapture: async (fn: () => unknown) => {
    captured++;
    return fn();
  },
  describeAttachment: () => ({}),
  noteUsageEvent: () => {},
}));

const warn: string[] = [];
const origWarn = console.warn;
console.warn = (...a: unknown[]) => warn.push(a.join(" "));
const { aiJson, aiResearchJson, aiAgentStep } = await import("../src/server/ai-gateway.server");
console.warn = origWarn;

const ORG = "00000000-0000-4000-8000-0000000000aa";

test("one loud startup warning", () => {
  expect(warn.filter((w) => w.includes("AI STUB ACTIVE: no real AI calls"))).toHaveLength(1);
});

test("aiJson answers from a fixture its schema accepts", async () => {
  const Score = z.object({
    score: z.number().int().min(0).max(100),
    reasons: z.array(z.string()).min(1),
  });
  const r = await aiJson({
    system: "s",
    prompt: "p",
    orgId: ORG,
    feature: "candidate_score",
    schema: Score,
  });
  expect(r.ok).toBe(true);
  if (r.ok) {
    expect(Score.safeParse(r.data).success).toBe(true);
    expect(r.provider as string).toBe("stub");
  }
});

test("aiResearchJson and aiAgentStep are stubbed too", async () => {
  const r = await aiResearchJson({
    system: "s",
    prompt: "p",
    orgId: ORG,
    feature: "role_research",
  });
  expect(r.ok && r.grounded === false).toBe(true);
  const a = await aiAgentStep({
    system: "s",
    messages: [],
    orgId: ORG,
    feature: "agent_requisition",
  } as never);
  expect(a.ok && a.toolCalls.length === 0 && a.stopReason === "end").toBe(true);
});

test("(c) a zero-token 'stub' ledger row per call, no training capture", () => {
  expect(ledger).toHaveLength(3);
  for (const row of ledger) {
    expect(row["provider"]).toBe("stub");
    expect(row["model"]).toBe("stub");
    expect(row["promptTokens"]).toBe(0);
    expect(row["completionTokens"]).toBe(0);
    expect(row["totalTokens"]).toBe(0);
  }
  expect(captured).toBe(0);
});

test("short-circuits before any org key, settings or fallback lookup", () => {
  expect(touched).toEqual([]);
});
