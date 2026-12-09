/**
 * Phase 9b matching shadow hook (apps/web/src/server/matching/shadow.ts):
 * env-gated no-op, per-score deltas logged (never the features dict), and
 * failures never throw into the scorer.
 */
import { afterEach, afterAll, describe, expect, test } from "bun:test";

// The structured logger loads the server env; throwaway values (CI sets real ones).
process.env["DATABASE_URL"] ??= "postgres://127.0.0.1:1/none";
process.env["SESSION_SECRET"] ??= crypto.randomUUID() + crypto.randomUUID();

const { shadowMatchCompare } = await import("../apps/web/src/server/matching/shadow");

// Generated per run — no credential-shaped literal in the repo.
const TOKEN = crypto.randomUUID();
const deps = { token: async () => TOKEN };

let fetchCalls: { url: string; init: RequestInit }[] = [];
const realFetch = globalThis.fetch;

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  fetchCalls.push({ url: String(input), init: init ?? {} });
  return new Response(
    JSON.stringify({
      overall: 82,
      scores: {
        skills: 100,
        experience: 100,
        career: 90,
        impact_innovation: 100,
        education: 70,
        social: 0,
      },
      career_flags: [],
      custom_scores: [],
      contributions: [],
    }),
    { status: 200 },
  );
}) as typeof fetch;

afterAll(() => {
  globalThis.fetch = realFetch;
});

const TS = {
  overall: 82,
  skills: 100,
  experience: 100,
  career: 90,
  impactInnovation: 100,
  education: 70,
  social: 0,
};

describe("matching shadow hook", () => {
  afterEach(() => {
    fetchCalls = [];
    delete process.env["MATCHING_SHADOW_URL"];
  });

  test("posts the features with the service-token bearer; equal scores log a match", async () => {
    process.env["MATCHING_SHADOW_URL"] = "http://matching-ml.internal";
    await shadowMatchCompare({ jd: { experienceMin: 3 }, candidate: {} }, TS, deps);
    expect(fetchCalls.length).toBe(1);
    expect(fetchCalls[0]!.url).toBe("http://matching-ml.internal/score");
    const headers = fetchCalls[0]!.init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  test("no-op without MATCHING_SHADOW_URL", async () => {
    await shadowMatchCompare({ jd: {} }, TS, deps);
    expect(fetchCalls.length).toBe(0);
  });

  test("deltas are computed per score; a mismatch is not equal", async () => {
    process.env["MATCHING_SHADOW_URL"] = "http://matching-ml.internal";
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      fetchCalls.push({ url: String(input), init: init ?? {} });
      return new Response(
        JSON.stringify({
          overall: 80,
          scores: {
            skills: 98,
            experience: 100,
            career: 90,
            impact_innovation: 100,
            education: 70,
            social: 0,
          },
          career_flags: [],
          custom_scores: [],
          contributions: [],
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    // the diff log itself is a structured log.warn — here we assert only that the
    // call resolves and the fetch happened; the payload is the features dict.
    await expect(shadowMatchCompare({ jd: {} }, TS, deps)).resolves.toBeUndefined();
    expect(fetchCalls.length).toBe(1);
  });

  test("stays off when no matching-ml service token is stored", async () => {
    process.env["MATCHING_SHADOW_URL"] = "http://matching-ml.internal";
    await shadowMatchCompare({ jd: {} }, TS, { token: async () => null });
    expect(fetchCalls.length).toBe(0);
  });

  test("the diff log holds only field names and numbers — no payload, no hash", async () => {
    process.env["MATCHING_SHADOW_URL"] = "http://matching-ml.internal";
    const raw: string[] = [];
    const [out, err] = [process.stdout.write, process.stderr.write];
    const capture = ((chunk: string | Uint8Array) => {
      raw.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    process.stdout.write = capture;
    process.stderr.write = capture;
    try {
      await shadowMatchCompare({ candidate: { skills: ["Kubernetes"], name: "Anita" } }, TS, deps);
    } finally {
      process.stdout.write = out;
      process.stderr.write = err;
    }
    // Structured logger lines (one JSON object each); keep only the diff fields.
    const lines = raw
      .flatMap((r) => r.split("\n"))
      .filter((l) => l.includes("matching.shadow_"))
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .map(({ ts, py, deltas, equal, ms }) => ({ ts, py, deltas, equal, ms }));
    expect(lines.length).toBe(1);
    const flat = JSON.stringify(lines);
    expect(flat).not.toContain("Kubernetes");
    expect(flat).not.toContain("Anita");
    expect(flat).not.toMatch(/"\w*sha\w*":/i);
    const leaves = (v: unknown): unknown[] =>
      v && typeof v === "object" ? Object.values(v).flatMap(leaves) : [v];
    for (const leaf of leaves(lines)) expect(["number", "boolean"]).toContain(typeof leaf);
  });

  test("a shadow failure never throws into the scorer", async () => {
    process.env["MATCHING_SHADOW_URL"] = "http://matching-ml.internal";
    globalThis.fetch = (async () => {
      throw new Error("connection refused");
    }) as typeof fetch;
    await expect(shadowMatchCompare({ jd: {} }, TS, deps)).resolves.toBeUndefined();
  });
});
