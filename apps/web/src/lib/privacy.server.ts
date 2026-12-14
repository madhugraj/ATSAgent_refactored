/**
 * Candidate privacy rights (docs/security/dpdp-rights-retention.md, Part A):
 * DPDP Act s.11–14 and GDPR Art. 15–21, to the strictest of them.
 *
 *  - A candidate asks for a one-time link on /privacy/<org-slug>; the answer
 *    is the same whether or not the email is known (no enumeration).
 *  - The link opens their request form and consent choices; a request is
 *    acknowledged by email at once (72-hour duty) and due within the
 *    organisation's response days (7–30), with one extension of at most 30.
 *  - HR answers from the queue: an access export (their data and files, not
 *    other people's), a correction with before/after audit, erasure, a
 *    nominee, a grievance reply, or a refusal with a reason.
 *  - Consent is recorded as events; withdrawal stops contact and AI calls at
 *    once and opens a request so the organisation completes it in time.
 *
 * Public entry points run in the /api/public system scope, so every query
 * here names its organisation explicitly. Server-only.
 */
import { createHash, randomBytes } from "node:crypto";

import { and, count, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { strToU8, zipSync } from "fflate";

import {
  applications,
  candidates,
  consentEvents,
  CONSENT_PURPOSES,
  dataPrincipalRequests,
  db,
  emailOutbox,
  onboardingDeclarations,
  onboardingDocuments,
  organizations,
  PRIVACY_REQUEST_KINDS,
  privacyRequestLinks,
  type ConsentAction,
  type ConsentPurpose,
  type PrivacyRequestKind,
  type PrivacyRequestStatus,
} from "@ats/db/server";
import { writeAudit } from "@ats/audit/server";
import { privacyFooterFor, sendTemplateEmail } from "@ats/comms/server";
import { log } from "@ats/observability/server";
import { deleteObject, getObject, putObject } from "@ats/storage/server";

/* ------------------------------------------------------------ the rules */

/** Acknowledge every request within this many hours (strictest: 72 h). */
export const ACK_HOURS = 72;
/** Answer within the organisation's days; never longer than this. */
export const RESPONSE_DAYS_MAX = 30;
export const RESPONSE_DAYS_MIN = 7;
/** One extension, for a complex request, of at most this many days. */
export const EXTENSION_DAYS_MAX = 30;
/** A request link lives this long and opens one request. */
export const LINK_HOURS = 24;
/** An access export can be downloaded once, within this many days. */
export const EXPORT_DAYS = 7;
/** At most this many link emails per person per hour. */
export const LINK_EMAILS_PER_HOUR = 3;
/** Version of the consent wording the candidate saw. */
export const CONSENT_NOTICE_VERSION = "2026-12-15";

export const REQUEST_KIND_LABEL: Record<PrivacyRequestKind, string> = {
  access: "See my data",
  correction: "Correct or complete my data",
  erasure: "Delete my data",
  grievance: "Raise a complaint",
  nomination: "Name a nominee",
  withdraw_consent: "Withdraw my consent",
};

export const REFUSAL_REASONS = {
  legal_duty: "A law requires us to keep this data",
  legal_hold: "The data is under a legal hold",
  identity: "We could not confirm who is asking",
  not_ours: "We do not hold data about you",
  manifestly_unfounded: "The request is manifestly unfounded or excessive",
} as const;
export type RefusalReason = keyof typeof REFUSAL_REASONS;

/** Fields a correction may change, with how they are labelled to people. */
export const CORRECTABLE_FIELDS = {
  fullName: "Name",
  email: "Email",
  phone: "Phone",
  location: "Location",
  currentEmployer: "Current employer",
  linkedinUrl: "LinkedIn",
  githubUrl: "GitHub",
  websiteUrl: "Website",
} as const;
export type CorrectableField = keyof typeof CORRECTABLE_FIELDS;

const sha256 = (t: string) => createHash("sha256").update(t).digest("hex");
const newToken = () => randomBytes(24).toString("base64url");
const DAY = 86_400_000;

function siteUrl(): string {
  return (process.env["PUBLIC_SITE_URL"] ?? "https://atsiq.yavar.ai").replace(/\/$/, "");
}

const fmtDate = (d: Date) =>
  d.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });

export class PrivacyError extends Error {}

/* --------------------------------------------------------- org settings */

export async function privacySettings(orgId: string) {
  const [o] = await db
    .select({
      name: organizations.name,
      slug: organizations.slug,
      responseDays: organizations.privacyResponseDays,
      grievanceContact: organizations.grievanceContact,
    })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  if (!o) throw new PrivacyError("Organisation not found.");
  return { ...o, privacyUrl: `${siteUrl()}/privacy/${o.slug}` };
}

export async function setPrivacySettings(input: {
  orgId: string;
  actorUserId: string;
  responseDays: number;
  grievanceContact: { name?: string; email?: string; phone?: string } | null;
}): Promise<void> {
  const days = Math.round(input.responseDays);
  if (days < RESPONSE_DAYS_MIN || days > RESPONSE_DAYS_MAX)
    throw new PrivacyError(
      `Requests must be answered within ${RESPONSE_DAYS_MIN} to ${RESPONSE_DAYS_MAX} days.`,
    );
  const gc = input.grievanceContact;
  if (gc?.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(gc.email))
    throw new PrivacyError("The grievance contact email is not valid.");
  await db
    .update(organizations)
    .set({
      privacyResponseDays: days,
      grievanceContact: gc
        ? {
            name: gc.name?.trim().slice(0, 120),
            email: gc.email?.trim().slice(0, 200),
            phone: gc.phone?.trim().slice(0, 40),
          }
        : null,
    })
    .where(eq(organizations.id, input.orgId));
  await writeAudit({
    actor: `user:${input.actorUserId}`,
    actorUserId: input.actorUserId,
    orgId: input.orgId,
    action: "privacy.settings_changed",
    entityType: "organization",
    entityId: input.orgId,
    detail: { responseDays: days, grievanceContact: Boolean(gc?.email) },
  });
}

/* ---------------------------------------------------------- candidate mail */

async function mailCandidate(input: {
  orgId: string;
  candidateId: string | null;
  to: string;
  subject: string;
  heading: string;
  body: string;
  candidateName?: string | null;
  buttonLabel?: string;
  buttonUrl?: string;
  reference?: string;
}): Promise<boolean> {
  const [org] = await db
    .select({ name: organizations.name })
    .from(organizations)
    .where(eq(organizations.id, input.orgId))
    .limit(1);
  try {
    const privacy = await privacyFooterFor({ orgId: input.orgId, toEmail: input.to });
    await sendTemplateEmail("privacy_notice", input.to, {
      orgId: input.orgId,
      privacy,
      templateData: {
        orgName: org?.name,
        candidateName: input.candidateName?.split(/\s+/)[0] || undefined,
        subject: input.subject,
        heading: input.heading,
        body: input.body,
        buttonLabel: input.buttonLabel,
        buttonUrl: input.buttonUrl,
        reference: input.reference,
      },
    });
    return true;
  } catch (e) {
    log.warn("privacy.mail_failed", { org_id: input.orgId, error: e as Error });
    return false;
  }
}

/** What /privacy/<org-slug> shows before anyone identifies themselves. */
export async function privacyPageInfo(slug: string) {
  const [o] = await db
    .select({
      name: organizations.name,
      responseDays: organizations.privacyResponseDays,
      grievanceContact: organizations.grievanceContact,
      status: organizations.status,
    })
    .from(organizations)
    .where(eq(organizations.slug, slug))
    .limit(1);
  if (!o) return null;
  return {
    orgName: o.name,
    responseDays: o.responseDays,
    grievanceContact: o.grievanceContact ?? null,
    kinds: PRIVACY_REQUEST_KINDS.map((k) => REQUEST_KIND_LABEL[k]),
  };
}

/* ------------------------------------------------------------- the link */

/**
 * Ask for a request link. Always resolves the same way whatever the email,
 * so the page never reveals who is a candidate; the mail goes only when the
 * address is one this organisation holds.
 */
export async function requestPrivacyLink(input: { slug: string; email: string }): Promise<void> {
  const email = input.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return;
  const [org] = await db
    .select({ id: organizations.id, name: organizations.name })
    .from(organizations)
    .where(eq(organizations.slug, input.slug))
    .limit(1);
  if (!org) return;
  const [c] = await db
    .select({ id: candidates.id, fullName: candidates.fullName, email: candidates.email })
    .from(candidates)
    .where(and(eq(candidates.orgId, org.id), sql`lower(${candidates.email}) = ${email}`))
    .limit(1);
  if (!c?.email) return;
  const [recent] = await db
    .select({ n: count() })
    .from(privacyRequestLinks)
    .where(
      and(
        eq(privacyRequestLinks.orgId, org.id),
        eq(privacyRequestLinks.candidateId, c.id),
        gt(privacyRequestLinks.createdAt, new Date(Date.now() - 3_600_000)),
      ),
    );
  if ((recent?.n ?? 0) >= LINK_EMAILS_PER_HOUR) return;
  const token = newToken();
  await db.insert(privacyRequestLinks).values({
    orgId: org.id,
    candidateId: c.id,
    tokenHash: sha256(token),
    purpose: "request",
    expiresAt: new Date(Date.now() + LINK_HOURS * 3_600_000),
  });
  // Not awaited: the page answers in the same time whether or not a mail goes.
  void mailCandidate({
    orgId: org.id,
    candidateId: c.id,
    to: c.email,
    candidateName: c.fullName,
    subject: `${org.name}: your link to your personal data`,
    heading: "Your private link",
    body: `You asked to make a request about the personal data ${org.name} holds about you.\n\nThis link is personal to you, works once, and expires in ${LINK_HOURS} hours. If you did not ask for it, you can ignore this email.`,
    buttonLabel: "Open my privacy page",
    buttonUrl: `${siteUrl()}/privacy-request/${token}`,
  });
}

type LiveLink = {
  id: string;
  orgId: string;
  candidateId: string;
  requestId: string | null;
  purpose: string;
};

async function liveLink(token: string, purpose: "request" | "export"): Promise<LiveLink> {
  if (typeof token !== "string" || token.length < 20 || token.length > 100)
    throw new PrivacyError("This link has closed. Ask for a new one on the privacy page.");
  const [l] = await db
    .select({
      id: privacyRequestLinks.id,
      orgId: privacyRequestLinks.orgId,
      candidateId: privacyRequestLinks.candidateId,
      requestId: privacyRequestLinks.requestId,
      purpose: privacyRequestLinks.purpose,
      expiresAt: privacyRequestLinks.expiresAt,
      usedAt: privacyRequestLinks.usedAt,
    })
    .from(privacyRequestLinks)
    .where(eq(privacyRequestLinks.tokenHash, sha256(token)))
    .limit(1);
  if (!l || l.purpose !== purpose || l.usedAt || l.expiresAt.getTime() < Date.now())
    throw new PrivacyError("This link has closed. Ask for a new one on the privacy page.");
  return l;
}

/** What the candidate sees when they open their link. */
export async function linkView(token: string) {
  const l = await liveLink(token, "request");
  const [c] = await db
    .select({
      fullName: candidates.fullName,
      orgName: organizations.name,
      slug: organizations.slug,
    })
    .from(candidates)
    .innerJoin(organizations, eq(organizations.id, candidates.orgId))
    .where(and(eq(candidates.id, l.candidateId), eq(candidates.orgId, l.orgId)))
    .limit(1);
  if (!c) throw new PrivacyError("This link has closed. Ask for a new one on the privacy page.");
  const requests = await db
    .select({
      reference: dataPrincipalRequests.reference,
      kind: dataPrincipalRequests.kind,
      status: dataPrincipalRequests.status,
      dueAt: dataPrincipalRequests.dueAt,
      extendedUntil: dataPrincipalRequests.extendedUntil,
      receivedAt: dataPrincipalRequests.receivedAt,
    })
    .from(dataPrincipalRequests)
    .where(
      and(
        eq(dataPrincipalRequests.orgId, l.orgId),
        eq(dataPrincipalRequests.candidateId, l.candidateId),
      ),
    )
    .orderBy(desc(dataPrincipalRequests.receivedAt))
    .limit(20);
  return {
    firstName: c.fullName.split(/\s+/)[0] ?? "",
    orgName: c.orgName,
    consent: await consentState(l.orgId, l.candidateId),
    kinds: PRIVACY_REQUEST_KINDS.map((k) => ({ kind: k, label: REQUEST_KIND_LABEL[k] })),
    correctable: Object.entries(CORRECTABLE_FIELDS).map(([key, label]) => ({ key, label })),
    requests: requests.map((r) => ({
      ...r,
      dueAt: (r.extendedUntil ?? r.dueAt).toISOString(),
      receivedAt: r.receivedAt.toISOString(),
    })),
  };
}

/* ---------------------------------------------------------- the requests */

async function nextReference(orgId: string): Promise<string> {
  const year = new Date().getUTCFullYear();
  const [r] = await db
    .select({ n: count() })
    .from(dataPrincipalRequests)
    .where(eq(dataPrincipalRequests.orgId, orgId));
  return `PR-${year}-${String((r?.n ?? 0) + 1).padStart(6, "0")}`;
}

export type RequestDetails = {
  text?: string;
  field?: CorrectableField;
  value?: string;
  nominee?: { name: string; relation?: string | undefined; email?: string | undefined };
};

function cleanDetails(kind: PrivacyRequestKind, d: RequestDetails | undefined): RequestDetails {
  const text = (d?.text ?? "").trim().slice(0, 4000);
  if (kind === "correction") {
    if (!d?.field || !(d.field in CORRECTABLE_FIELDS))
      throw new PrivacyError("Choose what should be corrected.");
    const value = (d.value ?? "").trim().slice(0, 300);
    if (!value) throw new PrivacyError("Type the correct value.");
    return { text, field: d.field, value };
  }
  if (kind === "nomination") {
    const name = (d?.nominee?.name ?? "").trim().slice(0, 120);
    if (!name) throw new PrivacyError("Type your nominee's name.");
    return {
      text,
      nominee: {
        name,
        relation: d?.nominee?.relation?.trim().slice(0, 60),
        email: d?.nominee?.email?.trim().slice(0, 200),
      },
    };
  }
  if (kind === "grievance" && !text) throw new PrivacyError("Tell us what went wrong.");
  return { text };
}

/**
 * File a request: one queue, one clock. The acknowledgement goes at once;
 * if it cannot be sent, `acknowledged_at` stays empty and the health rule
 * raises it before the 72 hours are up.
 */
export async function createRequest(input: {
  orgId: string;
  candidateId: string;
  kind: PrivacyRequestKind;
  source: "portal" | "hr_logged" | "email_link";
  details?: RequestDetails | undefined;
  actorUserId?: string | null;
}): Promise<{ id: string; reference: string; dueAt: Date }> {
  if (!PRIVACY_REQUEST_KINDS.includes(input.kind)) throw new PrivacyError("Unknown request.");
  const details = cleanDetails(input.kind, input.details);
  const [c] = await db
    .select({ id: candidates.id, fullName: candidates.fullName, email: candidates.email })
    .from(candidates)
    .where(and(eq(candidates.id, input.candidateId), eq(candidates.orgId, input.orgId)))
    .limit(1);
  if (!c) throw new PrivacyError("Candidate not found.");
  const settings = await privacySettings(input.orgId);
  const receivedAt = new Date();
  const dueAt = new Date(receivedAt.getTime() + settings.responseDays * DAY);
  let row: { id: string; reference: string } | undefined;
  for (let attempt = 0; attempt < 5 && !row; attempt++) {
    const reference = await nextReference(input.orgId);
    [row] = await db
      .insert(dataPrincipalRequests)
      .values({
        orgId: input.orgId,
        candidateId: c.id,
        reference: attempt ? `${reference}-${attempt}` : reference,
        kind: input.kind,
        source: input.source,
        details,
        receivedAt,
        dueAt,
        handledBy: input.actorUserId ?? null,
      })
      .onConflictDoNothing()
      .returning({ id: dataPrincipalRequests.id, reference: dataPrincipalRequests.reference });
  }
  if (!row) throw new PrivacyError("Could not file the request; please try again.");
  await writeAudit({
    actor: input.actorUserId ? `user:${input.actorUserId}` : "candidate:self",
    actorUserId: input.actorUserId ?? null,
    orgId: input.orgId,
    action: "privacy.request.received",
    entityType: "data_principal_request",
    entityId: row.id,
    detail: { kind: input.kind, source: input.source, reference: row.reference },
  });
  if (c.email) {
    const sent = await mailCandidate({
      orgId: input.orgId,
      candidateId: c.id,
      to: c.email,
      candidateName: c.fullName,
      subject: `${settings.name}: we received your request (${row.reference})`,
      heading: "We received your request",
      body: `We received your request: ${REQUEST_KIND_LABEL[input.kind].toLowerCase()}.\n\nWe will answer by ${fmtDate(dueAt)}. If we need more time for a complex request, we will tell you why before then.${settings.grievanceContact?.email ? `\n\nQuestions or complaints: ${settings.grievanceContact.name ? `${settings.grievanceContact.name}, ` : ""}${settings.grievanceContact.email}.` : ""}`,
      reference: row.reference,
    });
    if (sent)
      await db
        .update(dataPrincipalRequests)
        .set({ acknowledgedAt: new Date() })
        .where(eq(dataPrincipalRequests.id, row.id));
  }
  return { ...row, dueAt };
}

/** The candidate files a request through their link; the link then closes. */
export async function submitFromLink(input: {
  token: string;
  kind: PrivacyRequestKind;
  details?: RequestDetails | undefined;
}) {
  const l = await liveLink(input.token, "request");
  const r = await createRequest({
    orgId: l.orgId,
    candidateId: l.candidateId,
    kind: input.kind,
    source: "portal",
    details: input.details,
  });
  await db
    .update(privacyRequestLinks)
    .set({ usedAt: new Date(), requestId: r.id })
    .where(eq(privacyRequestLinks.id, l.id));
  if (input.kind === "withdraw_consent")
    await applyWithdrawal(l.orgId, l.candidateId, "portal", { openRequest: false });
  return { reference: r.reference, dueAt: r.dueAt.toISOString() };
}

/* ------------------------------------------------------------ the queue */

export type QueueRow = {
  id: string;
  reference: string;
  kind: PrivacyRequestKind;
  status: PrivacyRequestStatus;
  source: string;
  candidateId: string | null;
  candidateName: string | null;
  receivedAt: string;
  acknowledgedAt: string | null;
  dueAt: string;
  extended: boolean;
  answeredAt: string | null;
  overdue: boolean;
};

export async function listRequests(orgId: string, opts: { open?: boolean } = {}) {
  const rows = await db
    .select({
      r: dataPrincipalRequests,
      candidateName: candidates.fullName,
    })
    .from(dataPrincipalRequests)
    .leftJoin(candidates, eq(candidates.id, dataPrincipalRequests.candidateId))
    .where(
      and(
        eq(dataPrincipalRequests.orgId, orgId),
        opts.open
          ? inArray(dataPrincipalRequests.status, ["received", "verifying", "in_progress"])
          : undefined,
      ),
    )
    .orderBy(dataPrincipalRequests.dueAt)
    .limit(500);
  const now = Date.now();
  return rows.map(({ r, candidateName }): QueueRow => {
    const due = r.extendedUntil ?? r.dueAt;
    const open = ["received", "verifying", "in_progress"].includes(r.status);
    return {
      id: r.id,
      reference: r.reference,
      kind: r.kind,
      status: r.status,
      source: r.source,
      candidateId: r.candidateId,
      candidateName,
      receivedAt: r.receivedAt.toISOString(),
      acknowledgedAt: r.acknowledgedAt?.toISOString() ?? null,
      dueAt: due.toISOString(),
      extended: Boolean(r.extendedUntil),
      answeredAt: r.answeredAt?.toISOString() ?? null,
      overdue: open && due.getTime() < now,
    };
  });
}

export async function requestDetail(orgId: string, id: string) {
  const [row] = await db
    .select({ r: dataPrincipalRequests, c: candidates })
    .from(dataPrincipalRequests)
    .leftJoin(candidates, eq(candidates.id, dataPrincipalRequests.candidateId))
    .where(and(eq(dataPrincipalRequests.orgId, orgId), eq(dataPrincipalRequests.id, id)))
    .limit(1);
  if (!row) throw new PrivacyError("This request is no longer here.");
  const { r, c } = row;
  const details = (r.details ?? {}) as RequestDetails;
  const current =
    r.kind === "correction" && c && details.field
      ? String((c as Record<string, unknown>)[details.field] ?? "")
      : null;
  return {
    id: r.id,
    reference: r.reference,
    kind: r.kind,
    status: r.status,
    source: r.source,
    details,
    answer: r.answer as { text?: string; kept?: string } | null,
    refusalReason: r.refusalReason,
    candidate: c ? { id: c.id, name: c.fullName, email: c.email } : null,
    correction: details.field
      ? {
          field: details.field,
          label: CORRECTABLE_FIELDS[details.field],
          current,
          proposed: details.value ?? "",
        }
      : null,
    receivedAt: r.receivedAt.toISOString(),
    acknowledgedAt: r.acknowledgedAt?.toISOString() ?? null,
    dueAt: (r.extendedUntil ?? r.dueAt).toISOString(),
    originalDueAt: r.dueAt.toISOString(),
    extensionReason: r.extensionReason,
    answeredAt: r.answeredAt?.toISOString() ?? null,
  };
}

/** HR logs a request that arrived by mail, phone or in person. */
export async function logRequest(input: {
  orgId: string;
  actorUserId: string;
  candidateId: string;
  kind: PrivacyRequestKind;
  details?: RequestDetails | undefined;
}) {
  return createRequest({ ...input, source: "hr_logged" });
}

async function loadOpen(orgId: string, id: string) {
  const [r] = await db
    .select()
    .from(dataPrincipalRequests)
    .where(and(eq(dataPrincipalRequests.orgId, orgId), eq(dataPrincipalRequests.id, id)))
    .limit(1);
  if (!r) throw new PrivacyError("This request is no longer here.");
  if (!["received", "verifying", "in_progress"].includes(r.status))
    throw new PrivacyError("This request is already closed.");
  return r;
}

async function candidateContact(orgId: string, candidateId: string | null) {
  if (!candidateId) return null;
  const [c] = await db
    .select({ id: candidates.id, fullName: candidates.fullName, email: candidates.email })
    .from(candidates)
    .where(and(eq(candidates.id, candidateId), eq(candidates.orgId, orgId)))
    .limit(1);
  return c ?? null;
}

/** Re-send the acknowledgement (when the first one failed). */
export async function acknowledgeRequest(input: {
  orgId: string;
  actorUserId: string;
  id: string;
}) {
  const r = await loadOpen(input.orgId, input.id);
  const c = await candidateContact(input.orgId, r.candidateId);
  const settings = await privacySettings(input.orgId);
  if (!c?.email) throw new PrivacyError("There is no email address to acknowledge to.");
  const sent = await mailCandidate({
    orgId: input.orgId,
    candidateId: c.id,
    to: c.email,
    candidateName: c.fullName,
    subject: `${settings.name}: we received your request (${r.reference})`,
    heading: "We received your request",
    body: `We received your request: ${REQUEST_KIND_LABEL[r.kind].toLowerCase()}.\n\nWe will answer by ${fmtDate(r.extendedUntil ?? r.dueAt)}.`,
    reference: r.reference,
  });
  if (!sent) throw new PrivacyError("The acknowledgement could not be sent; try again shortly.");
  await db
    .update(dataPrincipalRequests)
    .set({ acknowledgedAt: new Date(), status: r.status === "received" ? "in_progress" : r.status })
    .where(eq(dataPrincipalRequests.id, r.id));
  await writeAudit({
    actor: `user:${input.actorUserId}`,
    actorUserId: input.actorUserId,
    orgId: input.orgId,
    action: "privacy.request.acknowledged",
    entityType: "data_principal_request",
    entityId: r.id,
    detail: { reference: r.reference },
  });
}

/** Ask the candidate for more proof of identity; the clock keeps running. */
export async function askForProof(input: {
  orgId: string;
  actorUserId: string;
  id: string;
  message: string;
}) {
  const r = await loadOpen(input.orgId, input.id);
  const c = await candidateContact(input.orgId, r.candidateId);
  if (!c?.email) throw new PrivacyError("There is no email address to write to.");
  const settings = await privacySettings(input.orgId);
  await mailCandidate({
    orgId: input.orgId,
    candidateId: c.id,
    to: c.email,
    candidateName: c.fullName,
    subject: `${settings.name}: we need one more thing for your request (${r.reference})`,
    heading: "One more thing",
    body: `${input.message.trim().slice(0, 2000)}\n\nPlease reply to this email, or ask for a new link on ${settings.privacyUrl}.`,
    reference: r.reference,
  });
  await db
    .update(dataPrincipalRequests)
    .set({ status: "verifying" })
    .where(eq(dataPrincipalRequests.id, r.id));
  await writeAudit({
    actor: `user:${input.actorUserId}`,
    actorUserId: input.actorUserId,
    orgId: input.orgId,
    action: "privacy.request.proof_asked",
    entityType: "data_principal_request",
    entityId: r.id,
    detail: { reference: r.reference },
  });
}

/**
 * One extension, of at most 30 days, for a complex request — only before the
 * first deadline, with a reason, and the candidate is told why.
 */
export async function extendRequest(input: {
  orgId: string;
  actorUserId: string;
  id: string;
  days: number;
  reason: string;
}) {
  const r = await loadOpen(input.orgId, input.id);
  if (r.extendedUntil) throw new PrivacyError("A request can be extended only once.");
  if (r.dueAt.getTime() < Date.now())
    throw new PrivacyError("The deadline has passed; an extension must be given before it.");
  const days = Math.round(input.days);
  if (days < 1 || days > EXTENSION_DAYS_MAX)
    throw new PrivacyError(`An extension is 1 to ${EXTENSION_DAYS_MAX} days.`);
  const reason = input.reason.trim().slice(0, 1000);
  if (reason.length < 10) throw new PrivacyError("Say why the request needs more time.");
  const c = await candidateContact(input.orgId, r.candidateId);
  if (!c?.email) throw new PrivacyError("The candidate must be told; there is no email address.");
  const until = new Date(r.dueAt.getTime() + days * DAY);
  const settings = await privacySettings(input.orgId);
  const sent = await mailCandidate({
    orgId: input.orgId,
    candidateId: c.id,
    to: c.email,
    candidateName: c.fullName,
    subject: `${settings.name}: we need more time for your request (${r.reference})`,
    heading: "We need a little more time",
    body: `We need more time to answer your request: ${REQUEST_KIND_LABEL[r.kind].toLowerCase()}.\n\nWhy: ${reason}\n\nWe will answer by ${fmtDate(until)}.`,
    reference: r.reference,
  });
  if (!sent)
    throw new PrivacyError("The candidate could not be told, so the deadline was not extended.");
  await db
    .update(dataPrincipalRequests)
    .set({ extendedUntil: until, extensionReason: reason })
    .where(eq(dataPrincipalRequests.id, r.id));
  await writeAudit({
    actor: `user:${input.actorUserId}`,
    actorUserId: input.actorUserId,
    orgId: input.orgId,
    action: "privacy.request.extended",
    entityType: "data_principal_request",
    entityId: r.id,
    detail: { reference: r.reference, days, until: until.toISOString() },
  });
  return { dueAt: until.toISOString() };
}

export async function refuseRequest(input: {
  orgId: string;
  actorUserId: string;
  id: string;
  reason: RefusalReason;
  note: string;
}) {
  const r = await loadOpen(input.orgId, input.id);
  if (!(input.reason in REFUSAL_REASONS)) throw new PrivacyError("Choose a reason.");
  const note = input.note.trim().slice(0, 2000);
  if (note.length < 10) throw new PrivacyError("Explain the refusal to the candidate.");
  const c = await candidateContact(input.orgId, r.candidateId);
  const settings = await privacySettings(input.orgId);
  if (c?.email)
    await mailCandidate({
      orgId: input.orgId,
      candidateId: c.id,
      to: c.email,
      candidateName: c.fullName,
      subject: `${settings.name}: about your request (${r.reference})`,
      heading: "About your request",
      body: `We cannot do what you asked (${REQUEST_KIND_LABEL[r.kind].toLowerCase()}).\n\nReason: ${REFUSAL_REASONS[input.reason]}. ${note}\n\nIf you disagree, you can raise a complaint${settings.grievanceContact?.email ? ` with ${settings.grievanceContact.email}` : ` on ${settings.privacyUrl}`}, and you may complain to the data protection authority.`,
      reference: r.reference,
    });
  await db
    .update(dataPrincipalRequests)
    .set({
      status: "refused",
      refusalReason: input.reason,
      answer: { text: note },
      answeredAt: new Date(),
      handledBy: input.actorUserId,
    })
    .where(eq(dataPrincipalRequests.id, r.id));
  await writeAudit({
    actor: `user:${input.actorUserId}`,
    actorUserId: input.actorUserId,
    orgId: input.orgId,
    action: "privacy.request.refused",
    entityType: "data_principal_request",
    entityId: r.id,
    detail: { reference: r.reference, reason: input.reason },
  });
}

async function closeAnswered(
  r: { id: string; reference: string },
  input: { orgId: string; actorUserId: string },
  answer: Record<string, unknown>,
  action: string,
  extra: Record<string, unknown> = {},
) {
  await db
    .update(dataPrincipalRequests)
    .set({ status: "answered", answer, answeredAt: new Date(), handledBy: input.actorUserId })
    .where(eq(dataPrincipalRequests.id, r.id));
  await writeAudit({
    actor: `user:${input.actorUserId}`,
    actorUserId: input.actorUserId,
    orgId: input.orgId,
    action,
    entityType: "data_principal_request",
    entityId: r.id,
    detail: { reference: r.reference, ...extra },
  });
}

/**
 * Answer a request. Access builds and mails the export; correction applies
 * the change; erasure erases (telling the candidate first, and saying what
 * a law makes us keep); nomination records the nominee; grievance and
 * withdrawal send the reply.
 */
export async function answerRequest(input: {
  orgId: string;
  actorUserId: string;
  id: string;
  /** Reply shown to the candidate. */
  text: string;
  /** Erasure / withdrawal: what is kept under a legal duty, and why (or empty). */
  kept?: string;
  /** Correction: apply the candidate's value (true) or a corrected one HR typed. */
  value?: string;
}) {
  const r = await loadOpen(input.orgId, input.id);
  const c = await candidateContact(input.orgId, r.candidateId);
  if (!c) throw new PrivacyError("The candidate is no longer here.");
  const settings = await privacySettings(input.orgId);
  const text = input.text.trim().slice(0, 4000);
  const details = (r.details ?? {}) as RequestDetails;
  const mail = (
    heading: string,
    body: string,
    extra: Partial<Parameters<typeof mailCandidate>[0]> = {},
  ) =>
    c.email
      ? mailCandidate({
          orgId: input.orgId,
          candidateId: c.id,
          to: c.email,
          candidateName: c.fullName,
          subject: `${settings.name}: your request is answered (${r.reference})`,
          heading,
          body,
          reference: r.reference,
          ...extra,
        })
      : Promise.resolve(false);

  switch (r.kind) {
    case "access": {
      const path = await buildExport(input.orgId, c.id, r.reference);
      const token = newToken();
      await db.insert(privacyRequestLinks).values({
        orgId: input.orgId,
        candidateId: c.id,
        tokenHash: sha256(token),
        purpose: "export",
        requestId: r.id,
        expiresAt: new Date(Date.now() + EXPORT_DAYS * DAY),
      });
      await db
        .update(dataPrincipalRequests)
        .set({ exportPath: path })
        .where(eq(dataPrincipalRequests.id, r.id));
      await mail(
        "Your data is ready",
        `${text ? `${text}\n\n` : ""}Your copy of the personal data ${settings.name} holds about you is ready. The download works once and expires in ${EXPORT_DAYS} days.`,
        {
          buttonLabel: "Download my data",
          buttonUrl: `${siteUrl()}/api/public/privacy-export?t=${encodeURIComponent(token)}`,
        },
      );
      await closeAnswered(r, input, { text }, "privacy.request.answered", { kind: "access" });
      return;
    }
    case "correction": {
      const field = details.field;
      if (!field || !(field in CORRECTABLE_FIELDS)) throw new PrivacyError("Nothing to correct.");
      const value = (input.value ?? details.value ?? "").trim().slice(0, 300);
      if (!value) throw new PrivacyError("Type the corrected value.");
      const [before] = await db
        .select({ v: candidates[field] })
        .from(candidates)
        .where(and(eq(candidates.id, c.id), eq(candidates.orgId, input.orgId)))
        .limit(1);
      await db
        .update(candidates)
        .set({ [field]: value, lastActivityAt: new Date() })
        .where(and(eq(candidates.id, c.id), eq(candidates.orgId, input.orgId)));
      await mail(
        "Your data is corrected",
        `${text ? `${text}\n\n` : ""}We corrected your ${CORRECTABLE_FIELDS[field].toLowerCase()}.`,
      );
      await closeAnswered(r, input, { text, field, value }, "privacy.request.corrected", {
        field,
        before: before?.v ?? null,
        after: value,
      });
      return;
    }
    case "nomination": {
      if (!details.nominee?.name) throw new PrivacyError("The request names no nominee.");
      await db
        .update(candidates)
        .set({ nominee: details.nominee })
        .where(and(eq(candidates.id, c.id), eq(candidates.orgId, input.orgId)));
      await mail(
        "Your nominee is recorded",
        `${text ? `${text}\n\n` : ""}We recorded ${details.nominee.name} as the person who may exercise your rights over your data if you cannot.`,
      );
      await closeAnswered(r, input, { text }, "privacy.request.answered", { kind: "nomination" });
      return;
    }
    case "erasure":
    case "withdraw_consent": {
      const kept = (input.kept ?? "").trim().slice(0, 2000);
      const blockers = await erasureBlockers(input.orgId, c.id);
      if (r.kind === "withdraw_consent" && blockers.length && !kept)
        throw new PrivacyError(
          `This person cannot be erased yet (${blockers.join("; ")}). Say what is kept and why.`,
        );
      if (r.kind === "erasure" && blockers.includes("legal hold"))
        throw new PrivacyError("The candidate is on legal hold; refuse with that reason instead.");
      // Tell them first — once erased there is no address to write to.
      await mail(
        r.kind === "erasure" ? "Your data is deleted" : "Your consent is withdrawn",
        `${text ? `${text}\n\n` : ""}${
          r.kind === "erasure" || !blockers.length
            ? `${settings.name} has deleted the personal data it held about you, including your files.`
            : `${settings.name} has stopped processing that relied on your consent.`
        }${kept ? `\n\nWhat we had to keep, and why: ${kept}` : "\n\nNothing was kept."}`,
      );
      if (r.kind === "erasure" || !blockers.length) {
        await closeAnswered(r, input, { text, kept }, "privacy.request.erased", { kind: r.kind });
        const { eraseCandidatesCore } = await import("@ats/candidates/server");
        await eraseCandidatesCore(input.orgId, [c.id]);
      } else {
        await closeAnswered(r, input, { text, kept }, "privacy.request.answered", {
          kind: r.kind,
          kept: true,
        });
      }
      return;
    }
    case "grievance": {
      if (text.length < 10) throw new PrivacyError("Write your reply to the complaint.");
      await mail("Our reply to your complaint", text);
      await closeAnswered(r, input, { text }, "privacy.request.answered", { kind: "grievance" });
      return;
    }
  }
}

/** Why a person cannot simply be erased now (open application, legal hold). */
export async function erasureBlockers(orgId: string, candidateId: string): Promise<string[]> {
  const out: string[] = [];
  const [c] = await db
    .select({ hold: candidates.legalHoldUntil })
    .from(candidates)
    .where(and(eq(candidates.id, candidateId), eq(candidates.orgId, orgId)))
    .limit(1);
  if (c?.hold && c.hold.getTime() > Date.now()) out.push("legal hold");
  const [open] = await db
    .select({ n: count() })
    .from(applications)
    .where(
      and(
        eq(applications.orgId, orgId),
        eq(applications.candidateId, candidateId),
        sql`${applications.stage} not in ('hired','joined','rejected','withdrawn','offer_declined','no_show')`,
      ),
    );
  if ((open?.n ?? 0) > 0) out.push("an open application");
  return out;
}

/* ------------------------------------------------------------- the export */

/**
 * The candidate's own data as data.json plus their files. Other people's
 * personal data (panelists' names and notes) and internal model names are
 * left out; scores and outcomes are included as stored.
 */
async function buildExport(orgId: string, candidateId: string, reference: string): Promise<string> {
  const [c] = await db
    .select()
    .from(candidates)
    .where(and(eq(candidates.id, candidateId), eq(candidates.orgId, orgId)))
    .limit(1);
  if (!c) throw new PrivacyError("The candidate is no longer here.");
  const apps = await db
    .select({
      id: applications.id,
      stage: applications.stage,
      stageReason: applications.stageReason,
      appliedAt: applications.appliedAt,
      lastActivityAt: applications.lastActivityAt,
      requisitionId: applications.requisitionId,
    })
    .from(applications)
    .where(and(eq(applications.orgId, orgId), eq(applications.candidateId, candidateId)));
  const docs = await db
    .select({
      docType: onboardingDocuments.docType,
      fileName: onboardingDocuments.fileName,
      filePath: onboardingDocuments.filePath,
      status: onboardingDocuments.status,
      declared: onboardingDocuments.declared,
      createdAt: onboardingDocuments.createdAt,
    })
    .from(onboardingDocuments)
    .where(
      and(eq(onboardingDocuments.orgId, orgId), eq(onboardingDocuments.candidateId, candidateId)),
    );
  const decls = await db
    .select({
      experience: onboardingDeclarations.experience,
      pay: onboardingDeclarations.pay,
      education: onboardingDeclarations.education,
      consentAt: onboardingDeclarations.consentAt,
      attestedAt: onboardingDeclarations.attestedAt,
    })
    .from(onboardingDeclarations)
    .where(
      and(
        eq(onboardingDeclarations.orgId, orgId),
        eq(onboardingDeclarations.candidateId, candidateId),
      ),
    );
  const consents = await db
    .select({
      purpose: consentEvents.purpose,
      action: consentEvents.action,
      source: consentEvents.source,
      at: consentEvents.at,
    })
    .from(consentEvents)
    .where(and(eq(consentEvents.orgId, orgId), eq(consentEvents.candidateId, candidateId)))
    .orderBy(consentEvents.at);
  const mails = await db
    .select({ kind: emailOutbox.kind, status: emailOutbox.status, sentAt: emailOutbox.sentAt })
    .from(emailOutbox)
    .where(
      and(
        eq(emailOutbox.orgId, orgId),
        sql`lower(${emailOutbox.toEmail}) = ${(c.email ?? "").toLowerCase()}`,
      ),
    );
  const profile = {
    name: c.fullName,
    email: c.email,
    phone: c.phone,
    location: c.location,
    currentEmployer: c.currentEmployer,
    experienceYears: c.experienceYears,
    currentCtc: c.currentCtc,
    expectedCtc: c.expectedCtc,
    noticePeriodDays: c.noticePeriodDays,
    education: c.education,
    skills: c.skills,
    employmentHistory: c.employmentHistory,
    links: { linkedin: c.linkedinUrl, github: c.githubUrl, website: c.websiteUrl, x: c.xUrl },
    source: c.source,
    addedAt: c.createdAt,
    nominee: c.nominee,
  };
  const data = {
    reference,
    generatedAt: new Date().toISOString(),
    profile,
    cvText: c.resumeText,
    applications: apps,
    onboardingDocuments: docs.map(({ filePath: _p, ...d }) => d),
    onboardingDeclarations: decls,
    consent: consents,
    emailsSent: mails,
    sharedWith:
      "Your data is processed by the organisation's hiring team and, as its processor, the ATSIQ platform. Interview panelists see your profile and CV for the rounds they join.",
  };
  const files: Record<string, Uint8Array> = {
    "data.json": strToU8(JSON.stringify(data, null, 2)),
  };
  const add = async (folder: string, path: string | null, name: string) => {
    if (!path || !path.startsWith(`${orgId}/`)) return;
    const f = await getObject(path).catch(() => null);
    if (f) files[`${folder}/${name.replace(/[^\w.\- ]+/g, "_")}`] = f.bytes;
  };
  await add("cv", c.resumeFilePath, c.resumeFilePath?.split("/").pop() ?? "cv");
  for (const d of docs) await add("documents", d.filePath, d.fileName);
  const zip = zipSync(files, { level: 6 });
  const path = `${orgId}/privacy/${candidateId}/export-${reference}.zip`;
  await putObject(path, zip, "application/zip");
  return path;
}

/** Download an access export once; the file is deleted after it. */
export async function downloadExport(
  token: string,
): Promise<{ bytes: Uint8Array; fileName: string }> {
  const l = await liveLink(token, "export");
  const [r] = await db
    .select({
      id: dataPrincipalRequests.id,
      reference: dataPrincipalRequests.reference,
      exportPath: dataPrincipalRequests.exportPath,
    })
    .from(dataPrincipalRequests)
    .where(
      and(
        eq(dataPrincipalRequests.orgId, l.orgId),
        eq(dataPrincipalRequests.id, l.requestId ?? ""),
      ),
    )
    .limit(1);
  if (!r?.exportPath) throw new PrivacyError("This download has closed.");
  const f = await getObject(r.exportPath);
  if (!f) throw new PrivacyError("This download has closed.");
  await db
    .update(privacyRequestLinks)
    .set({ usedAt: new Date() })
    .where(eq(privacyRequestLinks.id, l.id));
  await deleteObject(r.exportPath);
  await db
    .update(dataPrincipalRequests)
    .set({ exportPath: null, exportDownloadedAt: new Date() })
    .where(eq(dataPrincipalRequests.id, r.id));
  await writeAudit({
    actor: "candidate:self",
    orgId: l.orgId,
    action: "privacy.export.downloaded",
    entityType: "data_principal_request",
    entityId: r.id,
    detail: { reference: r.reference },
  });
  return { bytes: f.bytes, fileName: `my-data-${r.reference}.zip` };
}

/* ------------------------------------------------------------- consent */

export type ConsentState = Record<ConsentPurpose, { action: ConsentAction; at: string } | null>;

/** The latest event per purpose. */
export async function consentState(orgId: string, candidateId: string): Promise<ConsentState> {
  const rows = await db
    .select({ purpose: consentEvents.purpose, action: consentEvents.action, at: consentEvents.at })
    .from(consentEvents)
    .where(and(eq(consentEvents.orgId, orgId), eq(consentEvents.candidateId, candidateId)))
    .orderBy(desc(consentEvents.at));
  const out = Object.fromEntries(CONSENT_PURPOSES.map((p) => [p, null])) as ConsentState;
  for (const r of rows)
    if (!out[r.purpose]) out[r.purpose] = { action: r.action, at: r.at.toISOString() };
  return out;
}

/**
 * Record one consent event. Only the candidate grants or renews talent-pool
 * consent — never the organisation (`hr_logged` may only record a
 * withdrawal the candidate gave another way).
 */
export async function recordConsent(input: {
  orgId: string;
  candidateId: string;
  purpose: ConsentPurpose;
  action: ConsentAction;
  source: string;
  actorUserId?: string | null;
}): Promise<void> {
  if (!CONSENT_PURPOSES.includes(input.purpose)) throw new PrivacyError("Unknown purpose.");
  if (input.action !== "withdrawn" && input.source === "hr_logged")
    throw new PrivacyError("Only the candidate can give consent.");
  await db.insert(consentEvents).values({
    orgId: input.orgId,
    candidateId: input.candidateId,
    purpose: input.purpose,
    action: input.action,
    source: input.source,
    noticeVersion: CONSENT_NOTICE_VERSION,
  });
  if (input.action !== "withdrawn")
    await db
      .update(candidates)
      .set({
        lastActivityAt: new Date(),
        ...(input.purpose === "contact" ? { contactOptOutAt: null } : {}),
        ...(input.purpose === "ai_calls" ? { aiCallOptOutAt: null } : {}),
      })
      .where(and(eq(candidates.id, input.candidateId), eq(candidates.orgId, input.orgId)));
  await writeAudit({
    actor: input.actorUserId ? `user:${input.actorUserId}` : "candidate:self",
    actorUserId: input.actorUserId ?? null,
    orgId: input.orgId,
    action: `consent.${input.action}`,
    entityType: "candidate",
    entityId: input.candidateId,
    detail: { purpose: input.purpose, source: input.source },
  });
}

/** The candidate changes one consent through their request link. */
export async function consentFromLink(input: {
  token: string;
  purpose: ConsentPurpose;
  action: "granted" | "withdrawn";
}) {
  const l = await liveLink(input.token, "request");
  if (input.action === "withdrawn" && input.purpose !== "talent_pool") {
    await recordConsent({ ...l, purpose: input.purpose, action: "withdrawn", source: "portal" });
    await stopProcessing(l.orgId, l.candidateId, [input.purpose]);
  } else {
    const prior = await consentState(l.orgId, l.candidateId);
    const action: ConsentAction =
      input.action === "granted" &&
      prior[input.purpose]?.action !== "withdrawn" &&
      prior[input.purpose]
        ? "renewed"
        : input.action;
    await recordConsent({ ...l, purpose: input.purpose, action, source: "portal" });
  }
  return consentState(l.orgId, l.candidateId);
}

/** Stop the processing behind these purposes at once (contact, AI calls). */
async function stopProcessing(orgId: string, candidateId: string, purposes: ConsentPurpose[]) {
  const now = new Date();
  await db
    .update(candidates)
    .set({
      ...(purposes.includes("contact") ? { contactOptOutAt: now } : {}),
      ...(purposes.includes("ai_calls") ? { aiCallOptOutAt: now } : {}),
    })
    .where(and(eq(candidates.id, candidateId), eq(candidates.orgId, orgId)));
  if (purposes.includes("contact")) {
    const { OUTREACH_KINDS } = await import("./pool-contact.server");
    await db
      .update(emailOutbox)
      .set({ status: "suppressed", lastError: "consent withdrawn" })
      .where(
        and(
          eq(emailOutbox.orgId, orgId),
          inArray(emailOutbox.kind, [...OUTREACH_KINDS]),
          inArray(emailOutbox.status, ["queued", "held"]),
          sql`split_part(${emailOutbox.idempotencyKey}, ':', 3) = ${candidateId}`,
        ),
      );
  }
}

/**
 * Withdraw every consent (the one-click footer link or the page). Contact
 * and AI calls stop at once; talent-pool keeping ends; a withdraw_consent
 * request opens so the organisation erases — or says what it must keep —
 * within its deadline. Idempotent while a withdrawal request is open.
 */
export async function applyWithdrawal(
  orgId: string,
  candidateId: string,
  source: string,
  opts: { openRequest?: boolean } = {},
): Promise<void> {
  for (const purpose of CONSENT_PURPOSES)
    await db.insert(consentEvents).values({
      orgId,
      candidateId,
      purpose,
      action: "withdrawn",
      source,
      noticeVersion: CONSENT_NOTICE_VERSION,
    });
  await stopProcessing(orgId, candidateId, ["contact", "ai_calls"]);
  await writeAudit({
    actor: "candidate:self",
    orgId,
    action: "consent.withdrawn_all",
    entityType: "candidate",
    entityId: candidateId,
    detail: { source },
  });
  if (opts.openRequest === false) return;
  const [open] = await db
    .select({ id: dataPrincipalRequests.id })
    .from(dataPrincipalRequests)
    .where(
      and(
        eq(dataPrincipalRequests.orgId, orgId),
        eq(dataPrincipalRequests.candidateId, candidateId),
        eq(dataPrincipalRequests.kind, "withdraw_consent"),
        inArray(dataPrincipalRequests.status, ["received", "verifying", "in_progress"]),
      ),
    )
    .limit(1);
  if (!open)
    await createRequest({ orgId, candidateId, kind: "withdraw_consent", source: "email_link" });
}

/** The one-click footer link: the candidate a token names, for the confirm page. */
export async function withdrawTarget(token: string) {
  const { verifyWithdrawToken } = await import("@ats/comms/server");
  const id = verifyWithdrawToken(token);
  if (!id) return null;
  const [c] = await db
    .select({
      id: candidates.id,
      orgId: candidates.orgId,
      orgName: organizations.name,
      slug: organizations.slug,
    })
    .from(candidates)
    .innerJoin(organizations, eq(organizations.id, candidates.orgId))
    .where(eq(candidates.id, id))
    .limit(1);
  return c ?? null;
}

/* ------------------------------------------------------------ health data */

/** Open requests near or past their deadline, and unacknowledged ones. */
export async function requestClockSummary(orgId: string) {
  const now = new Date();
  const soon = new Date(now.getTime() + 7 * DAY);
  const ackBy = new Date(now.getTime() - 48 * 3_600_000);
  const open = and(
    eq(dataPrincipalRequests.orgId, orgId),
    inArray(dataPrincipalRequests.status, ["received", "verifying", "in_progress"]),
  );
  const due = sql`coalesce(${dataPrincipalRequests.extendedUntil}, ${dataPrincipalRequests.dueAt})`;
  const [o] = await db
    .select({ n: count() })
    .from(dataPrincipalRequests)
    .where(and(open, sql`${due} < ${now}`));
  const [s] = await db
    .select({ n: count() })
    .from(dataPrincipalRequests)
    .where(and(open, sql`${due} >= ${now}`, sql`${due} < ${soon}`));
  const [u] = await db
    .select({ n: count() })
    .from(dataPrincipalRequests)
    .where(
      and(
        open,
        isNull(dataPrincipalRequests.acknowledgedAt),
        sql`${dataPrincipalRequests.receivedAt} <= ${ackBy}`,
      ),
    );
  return { overdue: o?.n ?? 0, dueSoon: s?.n ?? 0, unacknowledged: u?.n ?? 0 };
}
