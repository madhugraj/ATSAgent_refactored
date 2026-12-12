/**
 * Cut-over §C addendum (live #253, synced in #140): the candidate document upload
 * link, end to end, on the socket-only prod copy and the refactored app on :9001.
 *
 *   APP_URL=http://localhost:9001 FN_NAMES=apps/web/.output/server/server-fn-names.json \
 *   CUTOVER_PASSWORD=… CUTOVER_PG_SOCKET_DIR=/tmp/cutover-pg16 CUTOVER_FLOW_TENANT=b \
 *   bun scripts/cutover/upload-link-flow.ts
 *
 * Uses the latest offer the §C walk approved in the flow tenant. Every file is
 * generated here (a tiny PNG and a one-line PDF): no real person's documents.
 * Prints counts and ids only.
 */
import { SQL } from "bun";
import { randomBytes } from "node:crypto";
import { loadApp, Pacer, Session } from "./client";

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`set ${k}`);
  return v;
};
const socketDir = env("CUTOVER_PG_SOCKET_DIR");
if (!socketDir.startsWith("/tmp/"))
  throw new Error("Refusing: CUTOVER_PG_SOCKET_DIR must be under /tmp");
const app = loadApp("refactored", env("APP_URL"), env("FN_NAMES"));
const password = env("CUTOVER_PASSWORD");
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
const results: Array<{ step: string; r: R }> = [];
const record = (step: string, r: R, note = "") => {
  results.push({ step, r });
  console.log(`${r} ${step}${note ? `: ${note}` : ""}`);
};
const SWAP = process.env["CUTOVER_FLOW_TENANT"] === "b";
const tenant = SWAP ? "b" : "a";
const call = async <T>(s: Session, fn: string, data?: unknown, method?: "GET" | "POST") => {
  await pacer.wait(fn);
  return s.fn<T>(fn, data, method);
};
const err = (e: unknown) => String(e ?? "").slice(0, 80);

// Synthetic files.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const pdf = (text: string) => {
  const body = `BT /F1 12 Tf 20 100 Td (${text}) Tj ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${body.length} >>\nstream\n${body}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offs: number[] = [];
  objs.forEach((o, i) => {
    offs.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const o of offs) out += `${String(o).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return Buffer.from(out);
};

const hr = new Session(app);
await hr.login(`cutover-recruiter-${tenant}@example.test`, password);
const [offer] = (await db`
  select o.application_id as app from offers o
    join org_members m on m.org_id = o.org_id
   where m.email = ${`cutover-recruiter-${tenant}@example.test`} and o.status = 'approved'
   order by o.created_at desc limit 1`) as Array<{ app: string }>;
const applicationId = offer?.app ?? "";
record("13 onboarding candidate found", applicationId ? "PASS" : "FAIL", applicationId);
if (!applicationId) process.exit(1);

// a. HR creates the link.
const link = await call<{ url: string }>(hr, "createUploadLink", { applicationId, docTypes: [] });
const token = (link.value as { url?: string } | undefined)?.url?.split("/documents/")[1] ?? "";
record(
  "13a HR creates upload link",
  /^[a-f0-9]{64}$/.test(token) ? "PASS" : "FAIL",
  err(link.error),
);

// b. The public page.
const pub = new Session(app);
const page = await pub.http(`/documents/${token}`);
record(
  "13b public /documents/$token page",
  page.status === 200 ? "PASS" : "FAIL",
  `${page.status}`,
);
type View = {
  canSubmit: boolean;
  slots: Array<{ key: string; required: boolean; later: boolean; state: string }>;
};
const view = async () => (await call<View>(pub, "getUploadPage", { token }, "GET")).value as View;

// c. Consent, details, then one generated file per required slot.
const c = await call(pub, "consentWithLink", { token, agree: true });
record("13c consent", c.error ? "FAIL" : "PASS", err(c.error));
const d = await call(pub, "declareWithLink", {
  token,
  noExperience: true,
  education: {
    level: "bachelor",
    degree: "B.E.",
    field: "Computer Science",
    institution: "Cutover Test College",
    university: "Cutover Test University",
    startYear: "2014",
    year: "2018",
    mode: "Full-time",
  },
});
record("13d declarations saved", d.error ? "FAIL" : "PASS", err(d.error));
const v0 = await view();
const need = (v0?.slots ?? []).filter((s) => s.required && !s.later);
let uploaded = 0;
const upErrors: string[] = [];
for (const s of need) {
  const photo = s.key === "photo";
  const u = await call(pub, "uploadWithLink", {
    token,
    docType: s.key,
    declared:
      s.key === "id_proof"
        ? { idType: "passport", name: "Cutover Test", idNumber: "Z0000000" }
        : s.key === "education_certificate"
          ? {
              qualification: "B.E. Computer Science",
              institution: "Cutover Test College",
              year: "2018",
            }
          : null,
    fileName: photo ? "photo.png" : `${s.key}.pdf`,
    base64: (photo
      ? PNG
      : pdf(`Cutover synthetic ${s.key} ${randomBytes(4).toString("hex")}`)
    ).toString("base64"),
  });
  if (u.error) upErrors.push(`${s.key}: ${err(u.error)}`);
  else uploaded++;
}
record(
  "13e upload generated files",
  uploaded > 0 && !upErrors.length ? "PASS" : "FAIL",
  `${uploaded}/${need.length}${upErrors.length ? `; ${upErrors.join(" | ")}` : ""}`,
);

// With AI stubbed, the automatic document checks cannot pass a synthetic file
// (the photo check reads "stub"), so HR verifies each file by hand: the app's
// own review path, as HR would after "HR will check it by eye".
const listed = await call<{ docs: Array<{ id: string; status: string }> }>(
  hr,
  "listOnboardingDocs",
  { applicationId },
);
const pending = (
  (listed.value as { docs?: Array<{ id: string; status: string }> })?.docs ?? []
).filter((x) => x.status === "pending");
let verified = 0;
for (const x of pending) {
  const r = await call(hr, "reviewOnboardingDoc", { id: x.id, decision: "verified" });
  if (!r.error) verified++;
}
record(
  "13e2 HR verifies the uploaded files",
  pending.length && verified === pending.length ? "PASS" : "FAIL",
  `${verified}/${pending.length}${listed.error ? `; ${err(listed.error)}` : ""}`,
);

// d. Submit, and HR sees it.
const sub = await call(pub, "submitWithLink", { token, attest: true });
record("13f candidate submits", sub.error ? "FAIL" : "PASS", err(sub.error));
const decl = await call<{ sentToHrAt: string | null }>(hr, "getDeclaration", { applicationId });
const sent = (decl.value as { sentToHrAt?: string | null } | null)?.sentToHrAt;
record("13g HR sees submitted", sent ? "PASS" : "FAIL", err(decl.error));

// e. Refusals: an unknown token, and an expired one (a fresh link, expired in the copy).
const bogus = await call(pub, "getUploadPage", { token: randomBytes(32).toString("hex") }, "GET");
record("13h invalid token refused", bogus.error ? "PASS" : "FAIL", err(bogus.error));
const l2 = await call<{ url: string }>(hr, "createUploadLink", { applicationId, docTypes: [] });
const t2 = (l2.value as { url?: string } | undefined)?.url?.split("/documents/")[1] ?? "";
await db`update document_upload_links set expires_at = now() - interval '1 minute'
          where application_id = ${applicationId} and revoked_at is null`;
const exp = await call(pub, "getUploadPage", { token: t2 }, "GET");
record("13i expired token refused", t2 && exp.error ? "PASS" : "FAIL", err(exp.error));
const old = await call(pub, "getUploadPage", { token }, "GET");
record("13j superseded (revoked) token refused", old.error ? "PASS" : "FAIL", err(old.error));

const fail = results.filter((r) => r.r === "FAIL").length;
console.log(`\nsummary: ${results.length - fail} pass, ${fail} fail, 0 skip`);
await db.close();
process.exit(fail ? 1 : 0);
