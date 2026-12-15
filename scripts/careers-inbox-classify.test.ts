/**
 * Careers inbox: classify before filing, and match the role by meaning.
 *
 * - A résumé becomes a talent-pool candidate.
 * - An offer letter from a known candidate never replaces their CV.
 * - An invoice is skipped (no candidate).
 * - "SDE" in the subject finds the "Software Engineer" role through the
 *   organisation's thesaurus (@ats/knowledge), not a title substring.
 *
 * The AI gateway is mocked: inbound_doc_classify answers from a marker in the
 * attachment text; resume_parse fails, so identity comes from the mail (as in
 * production when the parse fails). Local test database only; no prod data.
 *
 * Run: DATABASE_URL=postgres://…/atsagent_test bun test scripts/careers-inbox-classify.test.ts
 */
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { and, eq, sql } from "drizzle-orm";

// Fake OAuth app values for the Connect URL test (read when config loads).
process.env["MICROSOFT_OAUTH_CLIENT_ID"] ??= "test-client-id";
process.env["MICROSOFT_OAUTH_CLIENT_SECRET"] ??= "test-client-secret";
process.env["OAUTH_STATE_SECRET"] ??= "test-oauth-state-secret-at-least-32-characters";
// held_text is encrypted at rest (a test key; data-at-rest.test.ts does the same).
process.env["SECRET_ENCRYPTION_KEY"] ??= Buffer.alloc(32, 7).toString("base64");

const realGateway = await import("@ats/ai/server");
const classified: string[] = [];
/** Simulates an AI gateway outage for the classifier. */
let gatewayDown = false;
mock.module("@ats/ai/server", () => ({
  ...realGateway,
  aiJson: async (opts: { feature: string; prompt: string; system: string }) => {
    if (opts.feature !== "inbound_doc_classify")
      return { ok: false, status: 500, message: `no AI in this test (${opts.feature})` };
    classified.push(opts.feature);
    if (gatewayDown) return { ok: false, status: 503, message: "gateway unavailable" };
    // The attachment text reaches the model fenced as untrusted data.
    expect(opts.prompt).toContain("attachment");
    expect(opts.system).toContain(realGateway.INJECTION_RULES);
    const kind = opts.prompt.includes("OFFER OF EMPLOYMENT")
      ? "offer_letter"
      : opts.prompt.includes("INVOICE")
        ? "invoice"
        : "resume";
    return {
      ok: true,
      data: { kind, suspected_prompt_injection: false },
      model: "m",
      provider: "openai",
      usage: null,
    };
  },
}));

// Embeddings need a provider: semanticMatch is mocked to the concepts a
// subject or title reaches by meaning (set per test in `nearBy`).
const realKnowledge = await import("@ats/knowledge/server");
const nearBy = new Map<string, { id: string; label: string; similarity: number }[]>();
mock.module("@ats/knowledge/server", () => ({
  ...realKnowledge,
  semanticMatch: async (_org: string, text: string) => ({
    asked: text,
    named: null,
    concepts: nearBy.get(text) ?? [],
    terms: [],
    candidateIds: new Set<string>(),
  }),
}));

await import("../apps/web/src/server/candidates/identity-effects.server");
const { db } = await import("../apps/web/src/server/db");
const { candidates, inboxMessages, organizations, requisitions, users } =
  await import("../apps/web/drizzle/schema");
const inbox = await import("../apps/web/src/lib/local-inbox.server");
const { upsertConcept, addLabels } = realKnowledge;

const stamp = Date.now();
const to = `careers-cls-${stamp}@example.com`;
let orgId: string;
let userId: string;
let sdeReqId: string;
let conceptId: string;

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const CV = (name: string) =>
  [
    name.toUpperCase(),
    "Software engineer",
    "",
    "EXPERIENCE",
    "2020-present: Backend engineer on the payments platform, Go and Postgres.",
    "2017-2020: Developer, billing APIs.",
    "SKILLS: Go, Postgres, Kafka",
  ].join("\n");

beforeAll(async () => {
  const url = process.env["DATABASE_URL"] ?? "";
  if (!["127.0.0.1", "localhost", "::1"].includes(new URL(url).hostname))
    throw new Error("Refusing non-local database");
  userId = (
    await db
      .insert(users)
      .values({ email: `cls-owner-${stamp}@test.example` })
      .returning({ id: users.id })
  )[0]!.id;
  orgId = (
    await db
      .insert(organizations)
      .values({
        name: "Classify Org",
        slug: `cls-${stamp}`,
        careersEmail: to,
        inboxSlug: `cls-${stamp}`,
        status: "active",
        ownerUserId: userId,
      })
      .returning({ id: organizations.id })
  )[0]!.id;
  sdeReqId = (
    await db
      .insert(requisitions)
      .values({ orgId, code: `SE-${stamp}`, title: "Software Engineer", status: "approved" })
      .returning({ id: requisitions.id })
  )[0]!.id;
  // The organisation's thesaurus knows SDE means Software Engineer.
  const concept = await upsertConcept(orgId, "Software Engineer", "title");
  conceptId = concept;
  await addLabels(orgId, concept, [
    { text: "Software Engineer", type: "preferred", source: "person", trust: "approved" },
    { text: "SDE", type: "abbreviation", source: "person", trust: "approved" },
  ]);
});

afterAll(async () => {
  await db.delete(users).where(eq(users.id, userId));
  await db.delete(organizations).where(eq(organizations.id, orgId));
});

const candidateByEmail = async (email: string) =>
  (
    await db
      .select()
      .from(candidates)
      .where(and(eq(candidates.orgId, orgId), eq(candidates.email, email)))
  )[0];

describe("careers inbox classifies before filing", () => {
  test("a résumé becomes a candidate", async () => {
    const res = await inbox.receiveMail({
      to,
      from: "Ravi Kumar <ravi.kumar@example.com>",
      subject: "Application",
      text: "CV attached.",
      messageId: `cls-cv-${stamp}@mail.example`,
      attachments: [
        { filename: "ravi-cv.txt", contentType: "text/plain", content: b64(CV("Ravi Kumar")) },
      ],
    });
    expect(res.status).toBe("imported");
    const cand = await candidateByEmail("ravi.kumar@example.com");
    expect(cand).toBeDefined();
    expect(cand!.resumeText).toContain("payments platform");
  });

  test("an offer letter never replaces an existing CV", async () => {
    const before = await candidateByEmail("ravi.kumar@example.com");
    const letter = [
      "OFFER OF EMPLOYMENT",
      "Dear Ravi Kumar, we are pleased to offer you the position of Software Engineer.",
      "Annual compensation: 2400000. Joining date: 1 February.",
      "Please sign and return this letter.",
    ].join("\n");
    const res = await inbox.receiveMail({
      to,
      from: "Ravi Kumar <ravi.kumar@example.com>",
      subject: "Signed offer letter",
      text: "Signed letter attached.",
      messageId: `cls-offer-${stamp}@mail.example`,
      attachments: [
        { filename: "offer-letter.txt", contentType: "text/plain", content: b64(letter) },
      ],
    });
    expect(["skipped", "stored"]).toContain(res.status);
    const after = await candidateByEmail("ravi.kumar@example.com");
    expect(after!.resumeText).toBe(before!.resumeText);
    expect(after!.resumeText).not.toContain("OFFER OF EMPLOYMENT");
  });

  test("an invoice is skipped: no candidate", async () => {
    const invoice = [
      "INVOICE #4471",
      "Bill to: Classify Org. Recruitment advertising, December.",
      "Amount due: 1200.00. Payment terms: 30 days.",
    ].join("\n");
    const res = await inbox.receiveMail({
      to,
      from: "Billing <billing@vendor.example>",
      subject: "Invoice 4471",
      text: "Please find the invoice attached.",
      messageId: `cls-inv-${stamp}@mail.example`,
      attachments: [{ filename: "invoice.txt", contentType: "text/plain", content: b64(invoice) }],
    });
    expect(res.status).toBe("skipped");
    expect(await candidateByEmail("billing@vendor.example")).toBeUndefined();
    const [msg] = await db
      .select()
      .from(inboxMessages)
      .where(eq(inboxMessages.providerMessageId, `cls-inv-${stamp}@mail.example`));
    expect(msg!.status).toBe("skipped");
    expect(msg!.candidateId).toBeNull();
  });

  test("the role is matched by meaning: SDE finds Software Engineer", async () => {
    expect(await inbox.matchRequisition(orgId, "Application for SDE II — CV attached")).toBe(
      sdeReqId,
    );
    // Whole phrases only: a title inside another word is not a match.
    expect(await inbox.matchRequisition(orgId, "Re: SDEX tooling newsletter")).toBeNull();
    const res = await inbox.receiveMail({
      to,
      from: "Meera Nair <meera.nair@example.com>",
      subject: "Applying for SDE",
      text: "Hello, my résumé is attached.",
      messageId: `cls-sde-${stamp}@mail.example`,
      attachments: [
        { filename: "meera-cv.txt", contentType: "text/plain", content: b64(CV("Meera Nair")) },
      ],
    });
    expect(res.status).toBe("imported");
    const [msg] = await db
      .select()
      .from(inboxMessages)
      .where(eq(inboxMessages.providerMessageId, `cls-sde-${stamp}@mail.example`));
    expect(msg!.requisitionId).toBe(sdeReqId);
    expect(classified.length).toBeGreaterThan(0);
  });
});

describe("careers mailbox Connect", () => {
  test("asks which Microsoft account (prompt=select_account)", async () => {
    const { buildAuthorizeUrl } = await import("@ats/integrations/server");
    const url = new URL(
      buildAuthorizeUrl("microsoft", "state", "https://app.example", {
        scope: "offline_access Mail.Read",
        prompt: "select_account",
      }),
    );
    expect(url.searchParams.get("prompt")).toBe("select_account");
    // Meetings connect is unchanged (no prompt unless asked).
    const meetings = new URL(buildAuthorizeUrl("microsoft", "state", "https://app.example"));
    expect(meetings.searchParams.get("prompt")).toBeNull();
    // The mailbox Connect server function passes it.
    const fn = readFileSync(
      join(import.meta.dir, "../apps/web/src/lib/integrations-oauth.functions.ts"),
      "utf8",
    );
    expect(fn).toContain('prompt: "select_account"');
  });
});

describe("role match by meaning when no label matches", () => {
  test("the subject's nearest concept finds the role; nothing confident goes to the pool", async () => {
    const sde1 = "Looking for SDE-1 roles";
    nearBy.set(sde1, [{ id: conceptId, label: "Software Engineer", similarity: 0.9 }]);
    nearBy.set("Software Engineer", [{ id: conceptId, label: "Software Engineer", similarity: 1 }]);
    expect(await inbox.matchRequisition(orgId, `${sde1} — CV attached`, { subject: sde1 })).toBe(
      sdeReqId,
    );
    // Nothing near enough by meaning: the talent pool.
    const vague = "Interested in Classify Org | hello";
    expect(await inbox.matchRequisition(orgId, vague, { subject: vague })).toBeNull();
  });
});

describe("AI outage: held, retried automatically, then left for HR", () => {
  const hours = (h: number) => new Date(Date.now() + h * 3_600_000);
  const rowOf = async (providerId: string) =>
    (
      await db
        .select()
        .from(inboxMessages)
        .where(and(eq(inboxMessages.orgId, orgId), eq(inboxMessages.providerMessageId, providerId)))
    )[0]!;
  const send = (providerId: string, from: string, name: string) =>
    inbox.receiveMail({
      to,
      from: `${name} <${from}>`,
      subject: "Application",
      text: "CV attached.",
      messageId: providerId,
      attachments: [{ filename: "cv.txt", contentType: "text/plain", content: b64(CV(name)) }],
    });

  test("gives up after 3 tries over about a day, keeping the text for a manual retry", async () => {
    gatewayDown = true;
    const id = `cls-held-${stamp}@mail.example`;
    const res = await send(id, "held.one@example.com", "Held One");
    expect(res.status).toBe("error");
    let row = await rowOf(id);
    expect(row.status).toBe("held");
    expect(row.heldText).toContain("payments platform");
    expect(row.retryAttempts).toBe(0);
    expect(await candidateByEmail("held.one@example.com")).toBeUndefined();

    // Not due yet: nothing happens.
    await inbox.retryHeldMail({ orgId, now: new Date() });
    expect((await rowOf(id)).retryAttempts).toBe(0);

    // Three tries, still down: waiting, waiting, then given up for HR.
    await inbox.retryHeldMail({ orgId, now: hours(2) });
    row = await rowOf(id);
    expect([row.status, row.retryAttempts]).toEqual(["held", 1]);
    await inbox.retryHeldMail({ orgId, now: hours(9) });
    row = await rowOf(id);
    expect([row.status, row.retryAttempts]).toEqual(["held", 2]);
    await inbox.retryHeldMail({ orgId, now: hours(27) });
    row = await rowOf(id);
    expect(row.status).toBe("error");
    expect(row.retryAttempts).toBe(3);
    expect(row.retryAfter).toBeNull();
    expect(row.detail).toContain("Upload it by hand");
    expect(row.heldText).toContain("payments platform");
    // Nothing more is retried automatically.
    const again = await inbox.retryHeldMail({ orgId, now: hours(100) });
    expect(again.gaveUp + again.waiting + again.filed).toBe(0);

    // HR's manual retry files it from the kept text once the gateway is back.
    gatewayDown = false;
    const manual = await inbox.retryMessage(orgId, row.id);
    expect(manual.status).toBe("imported");
    expect((await candidateByEmail("held.one@example.com"))?.resumeText).toContain(
      "payments platform",
    );
  });

  test("files the résumé on the next sync once the gateway is back", async () => {
    gatewayDown = true;
    const id = `cls-held2-${stamp}@mail.example`;
    await send(id, "held.two@example.com", "Held Two");
    expect((await rowOf(id)).status).toBe("held");
    gatewayDown = false;
    const run = await inbox.retryHeldMail({ orgId, now: hours(2) });
    expect(run.filed).toBe(1);
    expect((await rowOf(id)).status).toBe("imported");
    expect(await candidateByEmail("held.two@example.com")).toBeDefined();
  });
});

describe("held text is personal data", () => {
  test("stored encrypted, and cleared when the sender is erased", async () => {
    const { eraseCandidatesCore } = await import("@ats/candidates/server");
    const id = `cls-held3-${stamp}@mail.example`;
    // Their CV was filed earlier; a later mail is held during an outage.
    gatewayDown = false;
    await inbox.receiveMail({
      to,
      from: "Held Three <held.three@example.com>",
      subject: "Application",
      text: "CV attached.",
      messageId: `cls-held3a-${stamp}@mail.example`,
      attachments: [
        { filename: "cv.txt", contentType: "text/plain", content: b64(CV("Held Three")) },
      ],
    });
    gatewayDown = true;
    await inbox.receiveMail({
      to,
      from: "Held Three <held.three@example.com>",
      subject: "Updated CV",
      text: "New CV attached.",
      messageId: id,
      attachments: [
        { filename: "cv2.txt", contentType: "text/plain", content: b64(CV("Held Three")) },
      ],
    });
    gatewayDown = false;
    const raw = await db.execute<{ held_text: string | null }>(
      sql`select held_text from inbox_messages where provider_message_id = ${id}`,
    );
    const stored = (Array.isArray(raw) ? raw : (raw as { rows: unknown[] }).rows)[0] as {
      held_text: string | null;
    };
    expect(stored.held_text).toStartWith("enc:");
    expect(stored.held_text).not.toContain("payments platform");
    const [row] = await db
      .select({ heldText: inboxMessages.heldText })
      .from(inboxMessages)
      .where(eq(inboxMessages.providerMessageId, id));
    expect(row!.heldText).toContain("payments platform");

    const cand = await candidateByEmail("held.three@example.com");
    await eraseCandidatesCore(orgId, [cand!.id]);
    const [after] = await db
      .select({ heldText: inboxMessages.heldText, retryAfter: inboxMessages.retryAfter })
      .from(inboxMessages)
      .where(eq(inboxMessages.providerMessageId, id));
    expect(after!.heldText).toBeNull();
    expect(after!.retryAfter).toBeNull();
  });
});
