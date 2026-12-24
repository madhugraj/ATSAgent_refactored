/**
 * The parser parity harness (scripts/parity/parser.mjs) itself: the corpus is
 * deterministic and covers the 9c B.1 cases, a miss is counted and fails, and
 * the report carries counts only. The full TS-vs-Python run needs uv and is
 * run by hand: `bun scripts/parity/parser.mjs`.
 */
import { describe, expect, test } from "bun:test";

const { buildCorpus } = await import("./parser-parity-corpus.mjs");
const { compareResults, reportLines } = await import("./parity/parser.mjs");

type Doc = { name: string; kind: string[]; bytes: Uint8Array };

describe("parser parity corpus", () => {
  test("deterministic: the same names and bytes on every build", () => {
    const a: Doc[] = buildCorpus();
    const b: Doc[] = buildCorpus();
    expect(a.map((d) => d.name)).toEqual(b.map((d) => d.name));
    for (let i = 0; i < a.length; i++)
      expect(Buffer.from(a[i]!.bytes).equals(Buffer.from(b[i]!.bytes))).toBe(true);
  });

  test("the 200 base documents plus the mixed-background and Word hidden-run cases", () => {
    const docs: Doc[] = buildCorpus();
    const count = (tag: string) => docs.filter((d) => d.kind.includes(tag)).length;
    expect(docs.length).toBe(251);
    expect(count("mixed-background")).toBe(33);
    expect(count("hidden-run")).toBe(18);
    for (const tag of [
      "invisible-before-image",
      "invisible-after-dark-shape",
      "white-before-dark-shape",
      "white-split-by-image",
    ])
      expect(count(tag)).toBe(3);
  });
});

describe("parser parity comparison", () => {
  const docs = [
    { name: "a.pdf", kind: ["pdf", "plain"] },
    { name: "b.pdf", kind: ["pdf", "mixed-background"] },
    { name: "c.docx", kind: ["docx"] },
  ];

  test("all equal: no misses", () => {
    const same = { "a.pdf": "x", "b.pdf": "y", "c.docx": "z" };
    expect(compareResults(docs, same, same)).toMatchObject({ total: 3, exact: 3, misses: 0 });
  });

  test("a different text, or a failed parse on either side, is a miss", () => {
    const ts = { "a.pdf": "x", "b.pdf": "y", "c.docx": null };
    const py = { "a.pdf": "x", "b.pdf": "y2", "c.docx": null };
    const r = compareResults(docs, ts, py);
    expect(r).toMatchObject({ exact: 1, misses: 2 });
    expect(r.byFeature["mixed-background"]).toEqual({ n: 1, exact: 0 });
  });

  test("the report has counts only: no file names and no document text", () => {
    const ts = { "a.pdf": "Secret Person text", "b.pdf": "y", "c.docx": "z" };
    const out = reportLines(compareResults(docs, ts, { ...ts, "a.pdf": "other" })).join("\n");
    expect(out).toContain("2/3 exact, 1 missed");
    expect(out).not.toMatch(/a\.pdf|b\.pdf|c\.docx|Secret|other/);
  });
});
