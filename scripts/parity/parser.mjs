/**
 * Parser parity check (plan 9c section C): the TS extractor against the Python
 * parser service, on the synthetic corpus of scripts/parser-parity-corpus.mjs
 * (the 200 base documents plus the mixed-background PDF and Word hidden-run
 * cases).
 *
 * - The service runs in-process: FastAPI's TestClient posts each document to
 *   /parse with a throwaway service token and the identity headers. No network,
 *   no listening port. Documents go to Python over stdin, never to disk.
 * - Prints counts only (per feature and in total): never document text, file
 *   names or hashes (plan rule 7).
 * - Exits 1 on any miss: the parser's pass mark is an exact match (plan §5).
 *
 * Run: bun scripts/parity/parser.mjs   (needs uv; re-run after any parser or
 * hidden-text change, including the live sync PRs).
 */
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");

/** Feature tags of every document, with exact/n per tag, and the total. */
export function compareResults(docs, ts, py) {
  const byFeature = {};
  let exact = 0;
  for (const doc of docs) {
    const a = ts[doc.name];
    const b = py[doc.name];
    const equal = typeof a === "string" && typeof b === "string" && a === b;
    if (equal) exact++;
    for (const f of doc.kind) {
      const bucket = (byFeature[f] ??= { n: 0, exact: 0 });
      bucket.n++;
      if (equal) bucket.exact++;
    }
  }
  return { total: docs.length, exact, misses: docs.length - exact, byFeature };
}

/** The report lines: counts only. */
export function reportLines(result) {
  const lines = [`parser parity: ${result.exact}/${result.total} exact, ${result.misses} missed`];
  for (const [f, b] of Object.entries(result.byFeature).sort(([x], [y]) => x.localeCompare(y)))
    lines.push(`  ${f}: ${b.exact}/${b.n}`);
  return lines;
}

const PY = `
import base64, json, os, sys
sys.path.insert(0, "services/parser")
from fastapi.testclient import TestClient
from app.main import app
docs = json.load(sys.stdin)
token = os.environ["SERVICE_TOKENS"]
out = {}
with TestClient(app) as client:
    for d in docs:
        r = client.post(
            "/parse",
            content=base64.b64decode(d["b64"]),
            headers={
                "authorization": f"Bearer {token}",
                "content-type": "application/octet-stream",
                "x-file-name": d["name"],
                "x-org-id": os.environ["PARITY_ORG_ID"],
                "x-request-id": f"parity-{d['i']}",
            },
        )
        out[d["name"]] = r.json().get("text") if r.status_code == 200 else None
sys.stdout.write(json.dumps(out))
`;

/** Every document through the Python service, in-process. Name -> text (null on a non-200). */
export function runService(docs) {
  const input = JSON.stringify(
    docs.map((d, i) => ({ i, name: d.name, b64: Buffer.from(d.bytes).toString("base64") })),
  );
  const res = spawnSync("uv", ["run", "--project", "services/parser", "python", "-c", PY], {
    cwd: ROOT,
    input,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 600_000,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      SERVICE_TOKENS: randomBytes(24).toString("hex"),
      PARITY_ORG_ID: randomUUID(),
      // quiet the service's own per-request log lines
      LOG_LEVEL: "WARNING",
    },
  });
  // stderr may carry document-derived log fields; report only that it failed.
  if (res.status !== 0) throw new Error(`parser service run failed (exit ${res.status})`);
  return JSON.parse(res.stdout);
}

if (import.meta.main) {
  // The TS extractor's module graph validates the server env on import. It
  // never opens the database here: throwaway values, only when unset.
  process.env.DATABASE_URL ??= "postgres://parity@localhost/parity_test";
  process.env.SESSION_SECRET ??= randomBytes(32).toString("hex");
  const { buildCorpus } = await import("../parser-parity-corpus.mjs");
  const { extractTextLocal } = await import("../../apps/web/src/lib/cv-text.server.ts");
  const docs = buildCorpus();
  const ts = {};
  for (const d of docs) {
    try {
      ts[d.name] = await extractTextLocal(d.name, d.bytes);
    } catch {
      ts[d.name] = null;
    }
  }
  const result = compareResults(docs, ts, runService(docs));
  for (const line of reportLines(result)) console.log(line);
  process.exit(result.misses === 0 ? 0 : 1);
}
