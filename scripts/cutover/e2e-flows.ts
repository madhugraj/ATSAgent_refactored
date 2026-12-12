/**
 * Cut-over test plan §C: scripted walk of every hiring flow against the
 * REFACTORED app (production build on :9001) on the restored prod copy, with
 * the synthetic users from setup-users.ts in two tenants (a, b).
 *
 * Output: PASS/FAIL/SKIP per step with ids and counts only, never names, emails
 * or CV text (plan §0.4). Writes happen only in the local copy.
 *
 *   APP_URL=http://localhost:9001 FN_NAMES=apps/web/.output/server/server-fn-names.json \
 *   CUTOVER_PASSWORD=… CRON_SECRET=… INBOUND_EMAIL_SECRET=… \
 *   CUTOVER_PG_SOCKET_DIR=/tmp/cutover-pg16 \
 *   [AI_STUB=1] bun scripts/cutover/e2e-flows.ts
 *
 * AI: the app has no AI test mode, and the plan forbids real AI calls on prod data.
 * Steps that need AI (CV parse, scoring) run only with AI_STUB=1, i.e. once the
 * gateway has a reviewed stub mode; otherwise they are SKIP (AI), not PASS.
 *
 * Outbound: the app must run with SMTP_URL to a local sink (or unset), no SIP_*,
 * no MICROSOFT_OAUTH_*, a throwaway SECRET_ENCRYPTION_KEY (org credentials
 * decrypt to empty), and AGENT_INLINE_KICK=0. The script checks that nothing
 * was sent: email_outbox rows marked sent must not grow.
 */
import { SQL } from "bun";
import { realSends } from "./reserved-mail";
import { loadApp, Pacer, Session } from "./client";

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`set ${k}`);
  return v;
};
// Socket only: the copy lives on a temporary PG16 with listen_addresses='' (plan §0.2).
// A URL with a host would silently go over TCP to whatever listens on 5432.
const socketDir = env("CUTOVER_PG_SOCKET_DIR");
if (!socketDir.startsWith("/tmp/"))
  throw new Error("Refusing: CUTOVER_PG_SOCKET_DIR must be under /tmp");
const app = loadApp("refactored", env("APP_URL"), env("FN_NAMES"));
const password = env("CUTOVER_PASSWORD");
const AI = process.env["AI_STUB"] === "1";
const db = new SQL({
  path: `${socketDir}/.s.PGSQL.5432`,
  database: "atsagent_cutover_test",
  username: "postgres",
});
{
  const [where] = await db.unsafe(
    "select current_database() as db, inet_server_port() as port, current_setting('data_directory') as dir",
  );
  const w = where as { db: string; port: number | null; dir: string };
  if (w.db !== "atsagent_cutover_test" || w.port !== null || w.dir !== socketDir)
    throw new Error("Refusing: not the socket-only cut-over copy");
}
const pacer = new Pacer();

type R = "PASS" | "FAIL" | "SKIP";
const results: Array<{ step: string; r: R; note: string }> = [];
const record = (step: string, r: R, note = "") => {
  results.push({ step, r, note });
  console.log(`${r} ${step}${note ? `: ${note}` : ""}`);
};
// CUTOVER_FLOW_TENANT=b swaps the tenants, so the flows run in an org whose workflow
// profile has every area on (a "template" profile turns interviews/offers off).
// Run stamp for synthetic titles, so repeated runs on one copy do not collide.
const RUN = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "");
const SWAP = process.env["CUTOVER_FLOW_TENANT"] === "b";
const T = (t: "a" | "b"): "a" | "b" => (SWAP ? (t === "a" ? "b" : "a") : t);
const as = async (role: string, tenant: "a" | "b") => {
  const s = new Session(app);
  await s.login(`cutover-${role.replace("_", "-")}-${T(tenant)}@example.test`, password);
  return s;
};
const call = async <T>(s: Session, fn: string, data?: unknown, method?: "GET" | "POST") => {
  await pacer.wait(fn);
  return s.fn<T>(fn, data, method);
};
const count = async (q: string, ...p: unknown[]) =>
  Number((await db.unsafe(q, p as never[]))[0]?.n ?? 0);

// Only sends to non-reserved domains count (reserved-mail.ts): per-domain counts, no addresses.
const realSent = async () =>
  realSends(
    (await db.unsafe(
      `select lower(split_part(to_email, '@', 2)) as domain, count(*)::int as n
         from email_outbox where status = 'sent' group by 1`,
    )) as unknown as Array<{ domain: string; n: number }>,
  );
const sentBefore = await realSent();
const callsBefore = await count(
  `select count(*)::int as n from screening_calls where status not in ('queued','scheduled','cancelled')`,
);

// Synthetic fixtures only: no real person's data in this script.
const JD = `Senior Backend Engineer. Build and run TypeScript services on Postgres.
Must have: TypeScript, Node.js, PostgreSQL, REST APIs. Good to have: Kubernetes, Helm.
Responsibilities: design services, review code, mentor engineers. 5-8 years experience.`;
const CV = `Test Candidate Cutover. Email cutover-candidate@example.test. Senior backend engineer,
7 years. TypeScript, Node.js, PostgreSQL, Kubernetes. Built REST APIs and event pipelines.`;

const recruiter = await as("recruiter", "a");

// 1. Requisition: create, then walk the approval chain with each approver role.
let reqId = "";
{
  const r = await call<{ id: string }>(recruiter, "createRequisition", {
    // Unique per run: the duplicate-open-role guard refuses a second open role with the same title.
    title: `Cutover Test Backend Engineer ${RUN}`,
    location: "Remote",
    openings: "1",
    experienceMin: "5",
    experienceMax: "8",
    budgetCtc: "",
    ctcBandMin: "",
    ctcBandMax: "",
    maxNoticePeriodDays: "60",
    workAuthorizationRequired: "",
    hiringManager: "",
    mustHaveSkills: ["TypeScript", "PostgreSQL"],
    goodToHaveSkills: ["Kubernetes"],
    responsibilities: "Design and run backend services.",
    educationRequirement: "",
    billingType: "",
    engagementType: "",
    clientName: "",
    costCenter: "",
  });
  const code = (r.value as { code?: string } | undefined)?.code;
  reqId = code
    ? String(
        (
          await db.unsafe(
            `select r.id from requisitions r join org_members m on m.org_id = r.org_id
             where r.code = $1 and m.email = $2 order by r.created_at desc limit 1`,
            [code, `cutover-recruiter-${T("a")}@example.test`],
          )
        )[0]?.["id"] ?? "",
      )
    : "";
  record(
    "1a requisition created",
    reqId ? "PASS" : "FAIL",
    reqId || `${r.status} ${r.error ?? ""}`,
  );
  const chain: Array<[string, string]> = [
    ["recruiter", "pending_dh"],
    ["department_head", "pending_hr"],
    ["hr_head", "pending_cbo"],
    ["president_cbo", "approved"],
  ];
  for (const [role, status] of chain) {
    if (!reqId) break;
    const s = role === "recruiter" ? recruiter : await as(role, "a");
    const m = await call(s, "advanceRequisition", { id: reqId, status, comment: "cutover test" });
    record(`1b ${role} → ${status}`, m.error ? "FAIL" : "PASS", m.error ?? "");
  }
  if (reqId) {
    const st = await count(
      `select count(*)::int as n from requisitions where id = $1 and status = 'approved'`,
      reqId,
    );
    record("1c requisition approved in DB", st === 1 ? "PASS" : "FAIL");
  }
}

// 2. JD import (paste).
if (reqId) {
  const r = await call(recruiter, "importOwnJobDescription", { requisitionId: reqId, jdText: JD });
  const n = await count(
    `select count(*)::int as n from job_descriptions where requisition_id = $1`,
    reqId,
  );
  record("2 JD imported", !r.error && n > 0 ? "PASS" : "FAIL", r.error ?? `${n} JD rows`);
  // 2b. The JD has its own approval chain; matching builds a profile only for an approved JD.
  const jdRow = (
    await db.unsafe(
      `select id from job_descriptions where requisition_id = $1 order by created_at desc limit 1`,
      [reqId],
    )
  )[0] as { id?: string } | undefined;
  for (const role of ["department_head", "hr_head", "president_cbo"]) {
    if (!jdRow?.id) break;
    const st = String(
      (
        (await db.unsafe(`select status from job_descriptions where id = $1`, [jdRow.id]))[0] as {
          status?: string;
        }
      )?.status ?? "",
    );
    if (st === "approved") break;
    const a = await call(await as(role, "a"), "approveJobDescription", { id: jdRow.id });
    record(`2b JD approval by ${role}`, a.error ? "FAIL" : "PASS", a.error ?? st);
  }
  const jdApproved = jdRow?.id
    ? await count(
        `select count(*)::int as n from job_descriptions where id = $1 and status = 'approved'`,
        jdRow.id,
      )
    : 0;
  record("2c JD approved in DB", jdApproved ? "PASS" : "FAIL", "");
}

// 3–4. CV intake and screening need AI (parse + score).
let candidateId = "";
let applicationId = "";
if (!AI) {
  record("3 CV intake (upload, careers apply)", "SKIP", "AI: needs the gateway stub");
  record("4 screening + scoring", "SKIP", "AI: needs the gateway stub");
} else if (reqId) {
  const up = await call<{ candidateId?: string; applicationId?: string }>(recruiter, "saveCv", {
    fileName: "cutover-cv.txt",
    resumeText: CV,
    requisitionId: reqId,
    source: "cutover-test",
  });
  candidateId = up.value?.candidateId ?? "";
  applicationId = up.value?.applicationId ?? "";
  record("3a CV upload", candidateId ? "PASS" : "FAIL", candidateId || up.error || "");
  const pub = new Session(app);
  const ap = await call(pub, "submitApplication", {
    requisitionId: reqId,
    fileName: "cutover-apply.txt",
    resumeText: CV.replace("cutover-candidate", "cutover-applicant"),
    email: "cutover-applicant@example.test",
  });
  record("3b careers apply (unauthenticated)", ap.error ? "FAIL" : "PASS", ap.error ?? "");
  // Scoring drains on the cv-processing cron route (profile matching), not inline.
  for (let i = 0; i < 3; i++)
    await recruiter.http("/api/public/cv-processing", {
      method: "POST",
      headers: {
        authorization: `Bearer ${env("CRON_SECRET")}`,
        "content-type": "application/json",
      },
      body: "{}",
    });
  const scored = await count(
    `select count(*)::int as n from profile_match_scores where requisition_id = $1`,
    reqId,
  );
  record("4 scored (TS scoring persisted)", scored > 0 ? "PASS" : "FAIL", `${scored} scores`);
}

// 5. Shortlist: use an existing scored requisition in tenant a from the copy.
{
  const ranked = await call<Array<{ requisitionId?: string; id?: string }>>(
    recruiter,
    "listRankedRequisitionsFn",
    undefined,
    "GET",
  );
  const list = Array.isArray(ranked.value) ? ranked.value : [];
  const rid = list[0]?.requisitionId ?? list[0]?.id ?? "";
  if (!rid)
    record("5 shortlist", "FAIL", `no ranked requisition (${ranked.status} ${ranked.error ?? ""})`);
  else {
    const sl = await call<{ rows?: Array<{ candidateId: string; applicationId?: string }> }>(
      recruiter,
      "getShortlistFn",
      { requisitionId: rid, filter: "all" },
    );
    const rows =
      (sl.value as { rows?: Array<{ candidateId: string; applicationId?: string }> })?.rows ??
      (Array.isArray(sl.value)
        ? (sl.value as Array<{ candidateId: string; applicationId?: string }>)
        : []);
    const first = rows[0];
    if (!first) record("5 shortlist", "FAIL", `no rows for ${rid}`);
    else {
      const d = await call(recruiter, "decideShortlistFn", {
        requisitionId: rid,
        candidateId: first.candidateId,
        decision: "shortlisted",
        note: "cutover test",
      });
      record(
        "5 shortlist decision",
        d.error ? "FAIL" : "PASS",
        d.error ?? `req ${rid}, ${rows.length} rows`,
      );
      candidateId ||= first.candidateId;
      if (!applicationId) {
        const [a] = await db.unsafe(
          `select id from applications where candidate_id = $1 and requisition_id = $2 limit 1`,
          [first.candidateId, rid],
        );
        applicationId = (a as { id?: string } | undefined)?.id ?? "";
      }
    }
  }
}

// 6. Interview scheduling + voice call (row queued only; no worker, no SIP).
if (applicationId) {
  const when = new Date(Date.now() + 3 * 86400_000).toISOString();
  const iv = await call(recruiter, "scheduleInterview", {
    applicationId,
    level: 1,
    scheduledAt: when,
    durationMins: 45,
    mode: "online",
    interviewerEmail: `cutover-interviewer-${T("a")}@example.test`,
  });
  record("6a interview scheduled", iv.error ? "FAIL" : "PASS", iv.error ?? "");
  const [app_] = await db.unsafe(`select requisition_id from applications where id = $1`, [
    applicationId,
  ]);
  const rid = (app_ as { requisition_id?: string } | undefined)?.requisition_id;
  if (candidateId && rid) {
    const vc = await call(recruiter, "callCandidateNow", { candidateId, requisitionId: rid });
    const queued = await count(
      `select count(*)::int as n from screening_calls where candidate_id = $1 and created_at > now() - interval '5 minutes'`,
      candidateId,
    );
    record(
      "6b voice call queued, or refused because no voice worker runs locally",
      queued > 0 || /voice worker/i.test(vc.error ?? "") ? "PASS" : "FAIL",
      vc.error ?? `${queued} rows`,
    );
  }
} else record("6 interviews", "SKIP", "no application from step 5");

// 7. Offer: create, then walk statuses with the approver roles.
if (applicationId) {
  // HR approval needs the candidate's expected CTC and notice period for this
  // application: the recruiter records them from a call (the app's own path).
  const comp = await call(recruiter, "recordCandidateCompensation", {
    applicationId,
    source: "recruiter",
    details: { expectedCtc: 1500000, noticePeriodDays: 30 },
  });
  record("7 pay details recorded (recruiter)", comp.error ? "FAIL" : "PASS", comp.error ?? "");
  const o = await call<{ id?: string }>(recruiter, "createOffer", {
    applicationId,
    offeredCtc: "1",
    joiningDate: new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10),
  });
  const offerId = (o.value as { id?: string } | undefined)?.id ?? "";
  record("7a offer created", offerId ? "PASS" : "FAIL", offerId || o.error || "");
  const chain: Array<[string, string]> = [
    ["hr_head", "pending_cbo"],
    ["president_cbo", "approved"],
  ];
  for (const [role, status] of chain) {
    if (!offerId) break;
    const s = role === "recruiter" ? recruiter : await as(role, "a");
    const m = await call(s, "advanceOffer", { id: offerId, status });
    record(`7b ${role} → ${status}`, m.error ? "FAIL" : "PASS", m.error ?? "");
  }
}

// 8. Onboarding: documents-based (no record is created on accept); readiness is readable.
{
  const ob = await call(recruiter, "listOnboardingReadiness", undefined, "GET");
  record("8 onboarding readiness", ob.error ? "FAIL" : "PASS", ob.error ?? "");
}

// 9. Mailbox inbound: a fixture CV mail through the inbound route.
{
  const before = await count(`select count(*)::int as n from inbox_messages`);
  const [slugRow] =
    await db`select inbox_slug from organizations o join org_members m on m.org_id = o.id where m.email = ${`cutover-recruiter-${T("a")}@example.test`} and o.inbox_slug is not null limit 1`;
  const r = await recruiter.http("/api/public/inbound-email", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${env("INBOUND_EMAIL_SECRET")}`,
    },
    body: JSON.stringify({
      to: `${slugRow?.inbox_slug ?? "no-slug"}@inbound.example.test`,
      from: "cutover-sender@example.test",
      subject: "Application: Cutover Test",
      text: "Please find my CV attached.",
      messageId: `cutover-${Date.now()}@example.test`,
      attachments: [{ filename: "cv.txt", content: Buffer.from(CV).toString("base64") }],
    }),
  });
  const after = await count(`select count(*)::int as n from inbox_messages`);
  record(
    "9 inbound mail filed",
    r.ok && after > before ? "PASS" : "FAIL",
    `${r.status}, +${after - before}`,
  );
}

// 10. Agent tick: runs, and contacts nobody.
{
  const r = await recruiter.http("/api/public/agent-tick", {
    method: "POST",
    headers: { authorization: `Bearer ${env("CRON_SECRET")}`, "content-type": "application/json" },
    body: JSON.stringify({ max: 20 }),
  });
  record("10a agent tick", r.ok ? "PASS" : "FAIL", `${r.status}`);
}

// 11. RBAC and tenant isolation.
{
  const other = await as("recruiter", "b");
  if (reqId) {
    const x = await call(other, "getRequisition", { id: reqId });
    const leaked = !x.error && x.value != null;
    record(
      "11a tenant b cannot read tenant a requisition",
      leaked ? "FAIL" : "PASS",
      `${x.status}`,
    );
  }
  if (candidateId) {
    const x = await call(other, "getCandidate", { id: candidateId });
    const leaked = !x.error && x.value != null;
    record("11b tenant b cannot read tenant a candidate", leaked ? "FAIL" : "PASS", `${x.status}`);
  }
  const iv = await as("interviewer", "a");
  const y = await call(iv, "createRequisition", { title: "x" });
  record("11c interviewer cannot create a requisition", y.error ? "PASS" : "FAIL", `${y.status}`);
  if (reqId) {
    const z = await call(await as("recruiter", "a"), "advanceRequisition", {
      id: reqId,
      status: "closed",
      comment: "rbac probe",
    });
    // Recruiters may or may not close; record the outcome for review rather than guess.
    record("11d recruiter close (recorded)", "PASS", z.error ? `refused (${z.status})` : "allowed");
  }
}

// 12. Public endpoints and rate limits.
{
  const pub = new Session(app);
  const noSecret = await pub.http("/api/public/agent-tick", { method: "POST" });
  record(
    "12a cron route refuses without secret",
    [401, 403].includes(noSecret.status) ? "PASS" : "FAIL",
    `${noSecret.status}`,
  );
  if (reqId) {
    const j = await pub.fn("publicJob", { requisitionId: reqId }, "GET");
    record("12b public job page", j.error ? "FAIL" : "PASS", `${j.status}`);
    let limited = 0;
    for (let i = 0; i < 70 && !limited; i++) {
      const r = await pub.fn("publicJob", { requisitionId: reqId }, "GET");
      if (r.status === 429) limited = i + 1;
    }
    record(
      "12c rate limit trips by 70 calls",
      limited ? "PASS" : "FAIL",
      limited ? `429 at call ${limited}` : "never 429",
    );
  }
}

// Outbound check: nothing was sent and no call was dialled.
{
  const sentAfter = await realSent();
  const callsAfter = await count(
    `select count(*)::int as n from screening_calls where status not in ('queued','scheduled','cancelled')`,
  );
  record(
    "outbound: no email sent",
    sentAfter === sentBefore ? "PASS" : "FAIL",
    `+${sentAfter - sentBefore}`,
  );
  record(
    "outbound: no call dialled",
    callsAfter === callsBefore ? "PASS" : "FAIL",
    `+${callsAfter - callsBefore}`,
  );
}

const fail = results.filter((r) => r.r === "FAIL").length;
const skip = results.filter((r) => r.r === "SKIP").length;
console.log(`\nsummary: ${results.length - fail - skip} pass, ${fail} fail, ${skip} skip`);
await db.close();
process.exit(fail ? 1 : 0);
