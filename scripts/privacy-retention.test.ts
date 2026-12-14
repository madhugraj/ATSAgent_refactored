/**
 * Candidate privacy rights and retention (docs/security/dpdp-rights-retention.md):
 *  - the privacy page never reveals who is a candidate; links are single-use,
 *    capped per hour and never cross organisations;
 *  - requests are acknowledged at once and due within 7–30 days; one
 *    extension before the deadline; refusals need a reason;
 *  - access exports download once and are deleted; corrections are audited
 *    before/after; erasure keeps the request row without personal content;
 *  - consent: withdrawal stops contact at once and opens a request; the
 *    organisation can never grant consent; every candidate e-mail carries
 *    the privacy footer;
 *  - retention: periods only within floor/ceiling; preview never deletes;
 *    holds, open applications, open requests and talent-pool opt-ins protect;
 *    pauses are bounded and resume; holds end within 12 months;
 *  - health rules flag overdue and unacknowledged requests.
 *
 * Run: DATABASE_URL=postgres://…/atsagent_test bun --env-file=.env.local test scripts/privacy-retention.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";

process.env["LOCAL_STORAGE_DIR"] ??= mkdtempSync(path.join(tmpdir(), "atsiq-privacy-"));
process.env["SECRET_ENCRYPTION_KEY"] ??= Buffer.alloc(32, 5).toString("base64");
process.env["SESSION_SECRET"] ??= "privacy-test-secret-privacy-test-secret";
process.env["SMTP_URL"] ??= "smtp://localhost:2525";

const { db } = await import("@ats/db/server");
const {
  applications,
  auditLog,
  candidates,
  consentEvents,
  dataPrincipalRequests,
  organizations,
  privacyRequestLinks,
  requisitions,
  retentionRuns,
} = await import("../apps/web/drizzle/schema");
const privacy = await import("../apps/web/src/lib/privacy.server");
const retention = await import("../apps/web/src/lib/retention.server");
const comms = await import("@ats/comms/server");
const { RULES } = await import("../apps/web/src/server/agents/health.server");

const stamp = Date.now();
const DAY = 86_400_000;
let orgId: string;
let otherOrg: string;
let slug: string;
let actor: string;

async function mkOrg(s: string) {
  const [o] = await db
    .insert(organizations)
    .values({ name: `Org ${s}`, slug: s, status: "active", hqCountry: "India" })
    .returning({ id: organizations.id });
  return o!.id;
}

async function mkCandidate(org: string, name: string, extra: Record<string, unknown> = {}) {
  const [c] = await db
    .insert(candidates)
    .values({
      orgId: org,
      fullName: `${name} Kumar`,
      email: `${name}-${stamp}@cand.local`,
      ...extra,
    } as never)
    .returning({ id: candidates.id, email: candidates.email });
  return c!;
}

async function mkApp(org: string, candidateId: string, stage: string, lastActivityAt = new Date()) {
  const [r] = await db
    .insert(requisitions)
    .values({
      orgId: org,
      code: `REQ-PR-${stamp}-${Math.random()}`,
      title: "Analyst",
      status: "approved",
    } as never)
    .returning({ id: requisitions.id });
  const [a] = await db
    .insert(applications)
    .values({ orgId: org, requisitionId: r!.id, candidateId, stage, lastActivityAt } as never)
    .returning({ id: applications.id });
  return a!.id;
}

async function linkFor(org: string, candidateId: string): Promise<string> {
  // Issue a link the way requestPrivacyLink does, returning the raw token.
  const { createHash, randomBytes } = await import("node:crypto");
  const token = randomBytes(24).toString("base64url");
  await db.insert(privacyRequestLinks).values({
    orgId: org,
    candidateId,
    tokenHash: createHash("sha256").update(token).digest("hex"),
    purpose: "request",
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  return token;
}

beforeAll(async () => {
  slug = `privacy-${stamp}`;
  orgId = await mkOrg(slug);
  otherOrg = await mkOrg(`privacy-other-${stamp}`);
  actor = crypto.randomUUID();
});

afterAll(async () => {
  await db.delete(organizations).where(eq(organizations.id, orgId));
  await db.delete(organizations).where(eq(organizations.id, otherOrg));
});

describe("privacy page link", () => {
  test("unknown emails get no link; known ones do; capped per hour; never another org's", async () => {
    const c = await mkCandidate(orgId, "asha");
    const foreign = await mkCandidate(otherOrg, "ravi");
    await privacy.requestPrivacyLink({ slug, email: "nobody@nowhere.local" });
    await privacy.requestPrivacyLink({ slug, email: foreign.email! });
    const none = await db
      .select()
      .from(privacyRequestLinks)
      .where(eq(privacyRequestLinks.orgId, orgId));
    expect(none).toHaveLength(0);
    for (let i = 0; i < 5; i++)
      await privacy.requestPrivacyLink({ slug, email: c.email!.toUpperCase() });
    const links = await db
      .select()
      .from(privacyRequestLinks)
      .where(eq(privacyRequestLinks.candidateId, c.id));
    expect(links).toHaveLength(privacy.LINK_EMAILS_PER_HOUR);
  });

  test("a link opens one request, acknowledged at once and due within the response days", async () => {
    const c = await mkCandidate(orgId, "meena");
    const token = await linkFor(orgId, c.id);
    const view = await privacy.linkView(token);
    expect(view.firstName).toBe("meena");
    const r = await privacy.submitFromLink({
      token,
      kind: "access",
      details: { text: "all of it" },
    });
    expect(r.reference).toMatch(/^PR-\d{4}-\d{6}/);
    const [row] = await db
      .select()
      .from(dataPrincipalRequests)
      .where(eq(dataPrincipalRequests.reference, r.reference));
    expect(row!.acknowledgedAt).not.toBeNull();
    const days = (row!.dueAt.getTime() - row!.receivedAt.getTime()) / DAY;
    expect(Math.round(days)).toBe(30);
    await expect(privacy.linkView(token)).rejects.toThrow(/closed/);
    expect(
      comms.testOutbox.some((m) => m.to === c.email && /received your request/.test(m.subject)),
    ).toBe(true);
  });
});

describe("the queue", () => {
  test("response days stay within 7–30", async () => {
    await expect(
      privacy.setPrivacySettings({
        orgId,
        actorUserId: actor,
        responseDays: 45,
        grievanceContact: null,
      }),
    ).rejects.toThrow(/7 to 30/);
    await privacy.setPrivacySettings({
      orgId,
      actorUserId: actor,
      responseDays: 21,
      grievanceContact: { name: "DPO", email: "dpo@org.local" },
    });
    expect((await privacy.privacySettings(orgId)).responseDays).toBe(21);
  });

  test("one extension, before the deadline, with a reason; refusals need a reason", async () => {
    const c = await mkCandidate(orgId, "kiran");
    const r = await privacy.createRequest({
      orgId,
      candidateId: c.id,
      kind: "grievance",
      source: "hr_logged",
      details: { text: "Called twice" },
    });
    await expect(
      privacy.extendRequest({
        orgId,
        actorUserId: actor,
        id: r.id,
        days: 45,
        reason: "needs legal review",
      }),
    ).rejects.toThrow(/1 to 30/);
    await privacy.extendRequest({
      orgId,
      actorUserId: actor,
      id: r.id,
      days: 20,
      reason: "Needs records from two teams",
    });
    await expect(
      privacy.extendRequest({
        orgId,
        actorUserId: actor,
        id: r.id,
        days: 5,
        reason: "Needs records again",
      }),
    ).rejects.toThrow(/only once/);
    await expect(
      privacy.refuseRequest({
        orgId,
        actorUserId: actor,
        id: r.id,
        reason: "legal_duty",
        note: "no",
      }),
    ).rejects.toThrow(/Explain/);
    await privacy.answerRequest({
      orgId,
      actorUserId: actor,
      id: r.id,
      text: "We are sorry; it will not happen again.",
    });
    const [row] = await db
      .select()
      .from(dataPrincipalRequests)
      .where(eq(dataPrincipalRequests.id, r.id));
    expect(row!.status).toBe("answered");
    expect(row!.extensionReason).toContain("two teams");
  });

  test("access: the export downloads once and is deleted", async () => {
    const c = await mkCandidate(orgId, "dev", { phone: "+91 90000 00000" });
    const r = await privacy.createRequest({
      orgId,
      candidateId: c.id,
      kind: "access",
      source: "portal",
    });
    await privacy.answerRequest({ orgId, actorUserId: actor, id: r.id, text: "" });
    const [link] = await db
      .select()
      .from(privacyRequestLinks)
      .where(
        and(eq(privacyRequestLinks.requestId, r.id), eq(privacyRequestLinks.purpose, "export")),
      );
    expect(link).toBeDefined();
    // The raw token is only in the e-mail; mint a known one for the test.
    const { createHash } = await import("node:crypto");
    const token = "t".repeat(32);
    await db
      .update(privacyRequestLinks)
      .set({ tokenHash: createHash("sha256").update(token).digest("hex") })
      .where(eq(privacyRequestLinks.id, link!.id));
    const file = await privacy.downloadExport(token);
    const { unzipSync, strFromU8 } = await import("fflate");
    const data = JSON.parse(strFromU8(unzipSync(file.bytes)["data.json"]!)) as {
      profile: { phone: string };
    };
    expect(data.profile.phone).toBe("+91 90000 00000");
    await expect(privacy.downloadExport(token)).rejects.toThrow(/closed/);
    const [row] = await db
      .select()
      .from(dataPrincipalRequests)
      .where(eq(dataPrincipalRequests.id, r.id));
    expect(row!.exportPath).toBeNull();
    expect(row!.exportDownloadedAt).not.toBeNull();
  });

  test("correction is applied with a before/after audit", async () => {
    const c = await mkCandidate(orgId, "lata", { location: "Pune" });
    const r = await privacy.createRequest({
      orgId,
      candidateId: c.id,
      kind: "correction",
      source: "portal",
      details: { field: "location", value: "Chennai" },
    });
    await privacy.answerRequest({ orgId, actorUserId: actor, id: r.id, text: "" });
    const [after] = await db
      .select({ l: candidates.location })
      .from(candidates)
      .where(eq(candidates.id, c.id));
    expect(after!.l).toBe("Chennai");
    const [a] = await db
      .select({ d: auditLog.detail })
      .from(auditLog)
      .where(and(eq(auditLog.orgId, orgId), eq(auditLog.action, "privacy.request.corrected")));
    expect(a!.d).toMatchObject({ before: "Pune", after: "Chennai" });
  });

  test("erasure removes the person; the request row stays without personal content", async () => {
    const c = await mkCandidate(orgId, "nila");
    const r = await privacy.createRequest({
      orgId,
      candidateId: c.id,
      kind: "erasure",
      source: "portal",
      details: { text: "please delete" },
    });
    await privacy.answerRequest({ orgId, actorUserId: actor, id: r.id, text: "" });
    expect(await db.select().from(candidates).where(eq(candidates.id, c.id))).toHaveLength(0);
    const [row] = await db
      .select()
      .from(dataPrincipalRequests)
      .where(eq(dataPrincipalRequests.id, r.id));
    expect(row!.status).toBe("answered");
    expect(row!.candidateId).toBeNull();
    expect(row!.details).toBeNull();
  });
});

describe("consent", () => {
  test("withdrawal stops contact at once and opens a request; HR can never grant", async () => {
    const c = await mkCandidate(orgId, "uma");
    await privacy.applyWithdrawal(orgId, c.id, "email_link");
    const [row] = await db
      .select({ opt: candidates.contactOptOutAt, ai: candidates.aiCallOptOutAt })
      .from(candidates)
      .where(eq(candidates.id, c.id));
    expect(row!.opt).not.toBeNull();
    expect(row!.ai).not.toBeNull();
    const state = await privacy.consentState(orgId, c.id);
    expect(state.talent_pool?.action).toBe("withdrawn");
    const reqs = await db
      .select()
      .from(dataPrincipalRequests)
      .where(
        and(
          eq(dataPrincipalRequests.candidateId, c.id),
          eq(dataPrincipalRequests.kind, "withdraw_consent"),
        ),
      );
    expect(reqs).toHaveLength(1);
    await privacy.applyWithdrawal(orgId, c.id, "email_link"); // idempotent while open
    expect(
      await db
        .select()
        .from(dataPrincipalRequests)
        .where(
          and(
            eq(dataPrincipalRequests.candidateId, c.id),
            eq(dataPrincipalRequests.kind, "withdraw_consent"),
          ),
        ),
    ).toHaveLength(1);
    await expect(
      privacy.recordConsent({
        orgId,
        candidateId: c.id,
        purpose: "talent_pool",
        action: "granted",
        source: "hr_logged",
      }),
    ).rejects.toThrow(/Only the candidate/);
  });

  test("the withdrawal link is signed and names one person", async () => {
    const c = await mkCandidate(orgId, "zoya");
    const t = comms.withdrawToken(c.id);
    expect(comms.verifyWithdrawToken(t)).toBe(c.id);
    expect(comms.verifyWithdrawToken(`${c.id}.forged`)).toBeNull();
    expect((await privacy.withdrawTarget(t))?.orgId).toBe(orgId);
  });

  test("every candidate e-mail template carries the privacy footer", async () => {
    const c = await mkCandidate(orgId, "isha");
    const footer = await comms.privacyFooterFor({ orgId, toEmail: c.email! });
    expect(footer?.privacyUrl).toContain(`/privacy/${slug}`);
    expect(footer?.withdrawUrl).toContain("/api/public/consent-withdraw?t=");
    const candidateTemplates = [
      "application_ack",
      "stage_update",
      "interview_invite",
      "offer_released",
      "assessment_invite",
      "document_request",
      "role_invite",
      "pool_match_intro",
      "interview_slots",
      "compensation_form",
      "offer_negotiation",
      "screening_call_booked",
      "interview_reminder",
      "privacy_notice",
    ];
    const { TEMPLATES } = await import("../packages/comms/src/server/email-templates/registry");
    for (const name of candidateTemplates) {
      const t = TEMPLATES[name];
      if (!t) continue;
      const out = await comms.renderTemplateEmail(name, t.previewData ?? {}, null, footer);
      expect(out.html).toContain("Withdraw your consent");
      expect(out.text).toContain("responsible for your personal data");
    }
  });
});

describe("retention", () => {
  test("periods only within the floor and ceiling", async () => {
    await expect(
      retention.setRetentionDays({ orgId, actorUserId: actor, dataClass: "rejected", days: 400 }),
    ).rejects.toThrow(/7 to 365/);
    await retention.setRetentionDays({
      orgId,
      actorUserId: actor,
      dataClass: "rejected",
      days: 90,
    });
    expect((await retention.retentionPolicy(orgId)).rejected).toBe(90);
    await retention.setRetentionDays({
      orgId,
      actorUserId: actor,
      dataClass: "rejected",
      days: 180,
    });
  });

  test("preview never deletes; after it, expired people go and protected ones stay", async () => {
    const old = new Date(Date.now() - 200 * DAY);
    const gone = await mkCandidate(orgId, "old-reject");
    await mkApp(orgId, gone.id, "rejected", old);
    const held = await mkCandidate(orgId, "held", {
      legalHoldUntil: new Date(Date.now() + 30 * DAY),
      legalHoldReason: "litigation",
    });
    await mkApp(orgId, held.id, "rejected", old);
    const open = await mkCandidate(orgId, "open");
    await mkApp(orgId, open.id, "rejected", old);
    await mkApp(orgId, open.id, "l1", new Date());
    const pooled = await mkCandidate(orgId, "pooled", { lastActivityAt: old });
    await db.insert(consentEvents).values({
      orgId,
      candidateId: pooled.id,
      purpose: "talent_pool",
      action: "granted",
      source: "portal",
    });
    const inactive = await mkCandidate(orgId, "inactive", { lastActivityAt: old });

    await db
      .update(organizations)
      .set({ retentionPreviewEndsAt: new Date(Date.now() + 10 * DAY) })
      .where(eq(organizations.id, orgId));
    const preview = await retention.runRetention(orgId);
    expect(preview.dryRun).toBe(true);
    expect(preview.counts["rejected"]).toBeGreaterThanOrEqual(1);
    expect(await db.select().from(candidates).where(eq(candidates.id, gone.id))).toHaveLength(1);

    await db
      .update(organizations)
      .set({ retentionPreviewEndsAt: new Date(Date.now() - DAY) })
      .where(eq(organizations.id, orgId));
    const real = await retention.runRetention(orgId);
    expect(real.dryRun).toBe(false);
    const ids = (
      await db.select({ id: candidates.id }).from(candidates).where(eq(candidates.orgId, orgId))
    ).map((r) => r.id);
    expect(ids).not.toContain(gone.id);
    expect(ids).not.toContain(inactive.id);
    expect(ids).toContain(held.id);
    expect(ids).toContain(open.id);
    expect(ids).toContain(pooled.id);
    const runs = await db.select().from(retentionRuns).where(eq(retentionRuns.orgId, orgId));
    expect(runs.map((r) => r.dryRun)).toEqual(expect.arrayContaining([true, false]));
  });

  test("pauses are bounded and resume on their own; holds end within 12 months", async () => {
    await expect(
      retention.pauseRetention({
        orgId,
        actorUserId: actor,
        days: 60,
        reason: "audit in progress",
      }),
    ).rejects.toThrow(/1 to 30/);
    await retention.pauseRetention({
      orgId,
      actorUserId: actor,
      days: 5,
      reason: "audit in progress",
    });
    expect((await retention.runRetention(orgId)).dryRun).toBe(true);
    await db
      .update(organizations)
      .set({ retentionPausedUntil: new Date(Date.now() - 1000) })
      .where(eq(organizations.id, orgId));
    expect((await retention.runRetention(orgId)).dryRun).toBe(false);
    const [o] = await db
      .select({ p: organizations.retentionPausedUntil })
      .from(organizations)
      .where(eq(organizations.id, orgId));
    expect(o!.p).toBeNull();
    const c = await mkCandidate(orgId, "hold-max");
    await expect(
      retention.setLegalHold({
        orgId,
        actorUserId: actor,
        candidateId: c.id,
        until: new Date(Date.now() + 400 * DAY),
        reason: "pending lawsuit",
      }),
    ).rejects.toThrow(/12 months/);
  });
});

describe("health", () => {
  test("overdue and unacknowledged requests are flagged", async () => {
    const c = await mkCandidate(orgId, "late");
    const r = await privacy.createRequest({
      orgId,
      candidateId: c.id,
      kind: "grievance",
      source: "hr_logged",
      details: { text: "No reply" },
    });
    await db
      .update(dataPrincipalRequests)
      .set({
        dueAt: new Date(Date.now() - DAY),
        receivedAt: new Date(Date.now() - 40 * DAY),
        acknowledgedAt: null,
      })
      .where(eq(dataPrincipalRequests.id, r.id));
    const rule = (id: string) => RULES.find((x) => x.id === id)!;
    expect(await rule("privacy.request_overdue").evaluate(orgId)).toHaveLength(1);
    expect(await rule("privacy.request_unacknowledged").evaluate(orgId)).toHaveLength(1);
  });
});
