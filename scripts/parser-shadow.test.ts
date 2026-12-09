/**
 * Phase 9b parser shadow hook (apps/web/src/server/parser/shadow.ts):
 * fire-and-forget — the served text never depends on the shadow, failures
 * never throw into the caller, and the diff log carries field names and
 * lengths only — never text, filenames or hashes of them.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";

// The structured logger loads the server env; give it throwaway values
// (CI sets real ones). No database is touched.
process.env["DATABASE_URL"] ??= "postgres://127.0.0.1:1/none";
process.env["SESSION_SECRET"] ??= crypto.randomUUID() + crypto.randomUUID();

const { shadowParseCompare, buildShadowDiff } =
  await import("../apps/web/src/server/parser/shadow");

// Generated per run — no credential-shaped literal in the repo.
const TOKEN = crypto.randomUUID();
const deps = { token: async () => TOKEN };

let fetchCalls: { url: string; init: RequestInit }[] = [];
const realFetch = globalThis.fetch;

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  fetchCalls.push({ url: String(input), init: init ?? {} });
  return new Response(JSON.stringify({ text: "hello" }), { status: 200 });
}) as typeof fetch;

afterAll(() => {
  globalThis.fetch = realFetch;
});

describe("parser shadow hook", () => {
  afterEach(() => {
    fetchCalls = [];
    delete process.env["PARSER_SHADOW_URL"];
  });

  test("calls the shadow URL with the worker's exact wire", async () => {
    process.env["PARSER_SHADOW_URL"] = "http://parser-shadow.internal";
    await shadowParseCompare("cv.pdf", new TextEncoder().encode("hello"), "hello", deps);
    expect(fetchCalls.length).toBe(1);
    expect(fetchCalls[0]!.url).toBe("http://parser-shadow.internal/parse");
    expect(fetchCalls[0]!.init.method).toBe("POST");
    const headers = fetchCalls[0]!.init.headers as Record<string, string>;
    expect(headers["authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(headers["x-parser-token"]).toBeUndefined();
    expect(headers["x-file-name"]).toBe(encodeURIComponent("cv.pdf"));
    expect(headers["content-type"]).toBe("application/octet-stream");
  });

  test("no-op without PARSER_SHADOW_URL (shadow off by default)", async () => {
    await shadowParseCompare("cv.pdf", new TextEncoder().encode("hello"), "hello", deps);
    expect(fetchCalls.length).toBe(0);
  });

  test("stays off when no parser service token is stored", async () => {
    process.env["PARSER_SHADOW_URL"] = "http://parser-shadow.internal";
    await shadowParseCompare("cv.pdf", new TextEncoder().encode("hello"), "hello", {
      token: async () => null,
    });
    expect(fetchCalls.length).toBe(0);
  });

  test("a shadow failure never throws into the caller", async () => {
    process.env["PARSER_SHADOW_URL"] = "http://parser-shadow.internal";
    globalThis.fetch = (async () => {
      throw new Error("connection refused");
    }) as typeof fetch;
    await expect(
      shadowParseCompare("cv.pdf", new Uint8Array([1]), "", deps),
    ).resolves.toBeUndefined();
  });
});

describe("comparison logs carry no document content", () => {
  const cvText = "Anita Das, platform engineer, Kubernetes and Go.";
  const cvFile = "anita-das-cv.pdf";

  test("the diff object holds only known field names with number/boolean values", () => {
    const diff = buildShadowDiff(cvFile, new TextEncoder().encode(cvText), cvText, "hello", 3);
    expect(Object.keys(diff).sort()).toEqual(
      ["bytes", "equal", "filenameLen", "firstDiffAt", "ms", "pyChars", "tsChars"].sort(),
    );
    for (const v of Object.values(diff)) expect(["number", "boolean"]).toContain(typeof v);
  });

  test("structured log lines (observability logger) never carry CV text or the filename", async () => {
    process.env["PARSER_SHADOW_URL"] = "http://parser-shadow.internal";
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ text: "hello" }), { status: 200 })) as typeof fetch;
    const lines: string[] = [];
    const [out, err] = [process.stdout.write, process.stderr.write];
    const capture = ((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    process.stdout.write = capture;
    process.stderr.write = capture;
    try {
      await shadowParseCompare(
        cvFile,
        new TextEncoder().encode(cvText),
        `${cvText}\n[Hidden text removed from this document: 57 characters]`,
        deps,
      );
    } finally {
      process.stdout.write = out;
      process.stderr.write = err;
    }
    const joined = lines.join("");
    expect(joined).toContain("parser.shadow_diff");
    expect(joined).toContain("firstDiffAt");
    expect(joined).not.toContain("Anita");
    expect(joined).not.toContain(cvFile);
    expect(joined).not.toContain("Hidden text removed");
    expect(joined).not.toMatch(/"\w*sha\w*":/i);
  });
});
