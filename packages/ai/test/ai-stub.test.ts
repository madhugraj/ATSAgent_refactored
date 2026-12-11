/**
 * AI stub (ai-stub.ts): every refusal condition (b) and the fixture builder (d).
 * Pure: no database, no gateway import.
 */
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  resolveAiStub,
  STUB_ACK,
  STUB_FEATURE_FIXTURES,
  STUB_FORBIDDEN_KEYS,
  stubFixture,
} from "../src/server/ai-stub";

const ON = {
  AI_STUB: "1",
  AI_STUB_ACK: STUB_ACK,
  DATABASE_URL: "postgres:///atsagent_cutover_test",
};

describe("AI stub: when it is on", () => {
  test("off unless asked", () => {
    expect(resolveAiStub({})).toBe(false);
    expect(resolveAiStub({ AI_STUB: "0" })).toBe(false);
    expect(resolveAiStub({ AI_STUB: "" })).toBe(false);
  });
  test("on with both flags on a socket or loopback database", () => {
    expect(resolveAiStub(ON)).toBe(true);
    for (const h of ["localhost", "127.0.0.1", "[::1]"])
      expect(resolveAiStub({ ...ON, DATABASE_URL: `postgres://u@${h}:5432/x` })).toBe(true);
  });
});

describe("AI stub: refuses to load (b)", () => {
  test("without the acknowledgement", () => {
    expect(() => resolveAiStub({ ...ON, AI_STUB_ACK: undefined })).toThrow(/AI_STUB_ACK/);
    expect(() => resolveAiStub({ ...ON, AI_STUB_ACK: "yes" })).toThrow(/AI_STUB_ACK/);
    expect(() => resolveAiStub({ ...ON, AI_STUB: "true" })).toThrow(/AI_STUB=1/);
  });
  for (const key of STUB_FORBIDDEN_KEYS)
    test(`with a real provider credential: ${key}`, () => {
      expect(() => resolveAiStub({ ...ON, [key]: "x" })).toThrow(/real provider credentials/);
    });
  test("inside Kubernetes", () => {
    expect(() => resolveAiStub({ ...ON, KUBERNETES_SERVICE_HOST: "10.0.0.1" })).toThrow(
      /Kubernetes/,
    );
  });
  test("with a database that is not local", () => {
    for (const url of [
      "postgres://u@ats-agent-db-rw.ats-agent-prod.svc:5432/scouts",
      "postgres://u@10.1.2.3/scouts",
      "postgres://u@localhost.attacker.com/x",
    ])
      expect(() => resolveAiStub({ ...ON, DATABASE_URL: url })).toThrow(/not a Unix socket/);
    expect(() => resolveAiStub({ ...ON, DATABASE_URL: "" })).toThrow(/not a URL/);
  });
});

describe("AI stub: fixtures pass the caller's schema (d)", () => {
  test("objects, enums, bounds, arrays, nullables, formats", () => {
    const S = z.object({
      score: z.number().int().min(0).max(100),
      ratio: z.number().gt(0).lte(1),
      verdict: z.enum(["strong", "weak"]),
      skills: z.array(z.object({ name: z.string().min(2), years: z.number().nullable() })).min(2),
      note: z.string().max(3).optional(),
      when: z.string().datetime(),
      flag: z.boolean(),
      kind: z.literal("x"),
      either: z.union([z.string(), z.number()]),
    });
    const f = stubFixture(S);
    expect(f.ok).toBe(true);
  });
  test("no schema gives an empty object", () => {
    expect(stubFixture(undefined)).toEqual({ ok: true, data: {} });
  });
  test("a schema no fixture can satisfy is refused, not faked", () => {
    const Impossible = z.object({ a: z.string() }).refine(() => false);
    expect(stubFixture(Impossible).ok).toBe(false);
  });
});

describe("AI stub: per-feature happy-path fixtures", () => {
  test("jd_import says it is a JD (the import flow proceeds)", () => {
    // Same shape as ImportedJdSchema (apps/web/src/lib/matching.functions.ts).
    const ImportedJd = z.object({
      is_job_description: z.boolean().catch(false),
      not_job_description_reason: z.string().catch(""),
      detected_title: z.string().catch(""),
    });
    const f = stubFixture(ImportedJd, "jd_import");
    expect(f.ok && f.data.is_job_description).toBe(true);
    expect(f.ok && f.data.detected_title.length > 0).toBe(true);
  });
  test("an override never adds keys the schema does not have", () => {
    const f = stubFixture(z.object({ full_name: z.string() }).strict(), "resume_parse");
    expect(f.ok && Object.keys(f.data)).toEqual(["full_name"]);
  });
  test("a happy path the schema rejects falls back to the plain fixture", () => {
    const f = stubFixture(z.object({ is_job_description: z.literal(false) }), "jd_import");
    expect(f.ok && f.data.is_job_description).toBe(false);
  });
  test("synthetic data only: every override email is a reserved test domain", () => {
    const json = JSON.stringify(STUB_FEATURE_FIXTURES);
    for (const m of json.matchAll(/[\w.+-]+@([\w.-]+)/g))
      expect(m[1]!.endsWith(".test")).toBe(true);
  });
});
