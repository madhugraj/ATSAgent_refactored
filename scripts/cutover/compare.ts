/**
 * Cut-over test plan §D: live vs refactored on the SAME restored DB copy.
 * Signs in as the same users on both apps, replays a fixed list of READ-ONLY
 * server functions, normalises the responses and diffs them.
 *
 * Output is counts and JSON paths only, never values (the DB copy holds
 * candidate PII; plan §0.4). Exit 1 if scores or shortlists differ.
 *
 *   LIVE_URL=http://localhost:9002  LIVE_FN_NAMES=<live>/.output/server/server-fn-names.json \
 *   NEW_URL=http://localhost:9001   NEW_FN_NAMES=apps/web/.output/server/server-fn-names.json \
 *   CUTOVER_USERS='[{"email":"cutover-recruiter-a@example.test"}, …]' CUTOVER_PASSWORD=… \
 *   bun scripts/cutover/compare.ts [--sample 10]
 *
 * Preconditions: both apps on the same DB, agent tick stopped, AGENT_INLINE_KICK=0,
 * SMTP_URL to a local sink. Only these functions are called; every one is a read.
 */
import { loadApp, Pacer, Session } from "./client";

type User = { email: string };
const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`set ${k}`);
  return v;
};
const live = loadApp("live", env("LIVE_URL"), env("LIVE_FN_NAMES"));
const next = loadApp("refactored", env("NEW_URL"), env("NEW_FN_NAMES"));
const users = JSON.parse(env("CUTOVER_USERS")) as User[];
const password = env("CUTOVER_PASSWORD");
const sampleArg = process.argv.indexOf("--sample");
const SAMPLE = sampleArg > 0 ? Number(process.argv[sampleArg + 1]) : 10;

/** Calls whose result must be IDENTICAL: same TS scoring code on both sides. */
const STRICT = new Set(["listMatchScores", "getShortlistFn", "listRankedRequisitionsFn"]);

type Call = { fn: string; data?: unknown; method?: "GET" | "POST"; label?: string };
const BASE: Call[] = [
  { fn: "listRequisitions" },
  { fn: "listCandidates", data: { view: "list" } },
  { fn: "listApplications" },
  { fn: "listMatchScores", data: { slim: false } },
  { fn: "listInterviews" },
  { fn: "listOffers" },
  { fn: "listRankedRequisitionsFn", method: "GET" },
  { fn: "listScreeningQueue", data: { bucket: "all" } },
  { fn: "getHrPerformance", data: { days: 90 } },
  { fn: "homePoolSummary" },
  { fn: "globalSearch", data: { term: "engineer" }, label: "globalSearch(engineer)" },
];

// Volatile fields: differ between two reads of the same row for reasons unrelated
// to the refactor (render time, signed URLs, request ids).
const VOLATILE = /^(generatedAt|now|serverTime|requestId|signedUrl|url|expiresAt|etag)$/i;

/** Sort arrays of objects by id (or a stable JSON key) and drop volatile fields. */
function normalise(v: unknown): unknown {
  if (Array.isArray(v)) {
    const items = v.map(normalise);
    const key = (x: unknown) =>
      x && typeof x === "object" && "id" in (x as object)
        ? String((x as { id: unknown }).id)
        : JSON.stringify(x);
    return items.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  }
  if (v && typeof v === "object" && !(v instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as object).sort())
      if (!VOLATILE.test(k)) out[k] = normalise((v as Record<string, unknown>)[k]);
    return out;
  }
  if (v instanceof Date) return v.toISOString();
  return v;
}

/** Paths where two values differ. Paths only: no values are ever returned. */
function diffPaths(a: unknown, b: unknown, path = "$", out: string[] = []): string[] {
  if (out.length > 50) return out;
  if (typeof a !== typeof b || Array.isArray(a) !== Array.isArray(b)) {
    out.push(`${path} (type)`);
    return out;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) out.push(`${path} (length ${a.length} vs ${b.length})`);
    for (let i = 0; i < Math.min(a.length, b.length); i++)
      diffPaths(a[i], b[i], `${path}[${i}]`, out);
    return out;
  }
  if (a && b && typeof a === "object") {
    const keys = new Set([...Object.keys(a as object), ...Object.keys(b as object)]);
    for (const k of keys) {
      const av = (a as Record<string, unknown>)[k];
      const bv = (b as Record<string, unknown>)[k];
      if (!(k in (a as object))) out.push(`${path}.${k} (only refactored)`);
      else if (!(k in (b as object))) out.push(`${path}.${k} (only live)`);
      else diffPaths(av, bv, `${path}.${k}`, out);
    }
    return out;
  }
  if (a !== b) out.push(path);
  return out;
}

/** Collapse array indices so 300 rows with the same differing field read as one line. */
const shape = (p: string) => p.replace(/\[\d+\]/g, "[]");

const pacer = new Pacer();
let strictFailures = 0;
let total = 0;
let equal = 0;

for (const [ui, user] of users.entries()) {
  const a = new Session(live);
  const b = new Session(next);
  await a.login(user.email, password);
  await b.login(user.email, password);
  console.log(`\n# user ${ui + 1} of ${users.length}`);

  const calls: Call[] = [...BASE];
  // Detail calls on a sample of ids taken from the LIVE list (same DB, same ids).
  await pacer.wait("listRequisitions");
  const reqs = await a.fn<Array<{ id: string }>>("listRequisitions");
  for (const r of (Array.isArray(reqs.value) ? reqs.value : []).slice(0, SAMPLE)) {
    calls.push({ fn: "getRequisition", data: { id: r.id }, label: `getRequisition#${r.id}` });
    calls.push({
      fn: "getShortlistFn",
      data: { requisitionId: r.id, filter: "all" },
      label: `getShortlistFn#${r.id}`,
    });
  }
  await pacer.wait("listCandidates");
  const cands = await a.fn<Array<{ id: string }>>("listCandidates", { view: "list" });
  for (const c of (Array.isArray(cands.value) ? cands.value : []).slice(0, SAMPLE))
    calls.push({ fn: "getCandidate", data: { id: c.id }, label: `getCandidate#${c.id}` });

  for (const c of calls) {
    total++;
    const label = c.label ?? c.fn;
    await pacer.wait(c.fn);
    const [ra, rb] = await Promise.all([
      a.fn(c.fn, c.data, c.method),
      b.fn(c.fn, c.data, c.method),
    ]);
    // The same refusal on both sides (e.g. an RBAC denial) is parity, not a diff.
    if (ra.status === rb.status && ra.error && ra.error === rb.error) {
      equal++;
      console.log(`SAME ${label} (same error on both)`);
      continue;
    }
    if (ra.status !== rb.status || ra.error || rb.error) {
      const strict = STRICT.has(c.fn);
      if (strict) strictFailures++;
      console.log(
        `${strict ? "FAIL" : "DIFF"} ${label}: status live=${ra.status}${ra.error ? ` (${ra.error})` : ""} refactored=${rb.status}${rb.error ? ` (${rb.error})` : ""}`,
      );
      continue;
    }
    const paths = diffPaths(normalise(ra.value), normalise(rb.value));
    if (!paths.length) {
      equal++;
      console.log(`SAME ${label}`);
      continue;
    }
    const strict = STRICT.has(c.fn);
    if (strict) strictFailures++;
    const shapes = new Map<string, number>();
    for (const p of paths) shapes.set(shape(p), (shapes.get(shape(p)) ?? 0) + 1);
    console.log(`${strict ? "FAIL" : "DIFF"} ${label}: ${paths.length} paths`);
    for (const [s, n] of shapes) console.log(`    ${n}× ${s}`);
  }
}

console.log(
  `\nsummary: ${equal}/${total} identical, ${strictFailures} strict failures (scores/shortlists)`,
);
process.exit(strictFailures ? 1 : 0);
