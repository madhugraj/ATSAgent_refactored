/**
 * Local careers inbox, one per organisation — the app-side handler half.
 *
 * Each tenant gets its own ATSIQ address (for example acme@careers.atsiq.yavar.ai).
 * Mail sent there — LinkedIn application alerts, board notifications, direct
 * applicants — arrives on the inbound webhook, is stored in inbox_messages and
 * the attached CV is parsed straight into the talent pool. HR configures nothing.
 *
 * The transport (tenant resolution, `onInboundMail`) moved to
 * `@ats/comms/server` (map §11 ruling 4a); the CV branch of the handler (CV
 * parse into the talent pool) moved to `@ats/candidates/server`
 * (`handleCvInbound`, map §5 onInboundMail) and is delegated to below. This
 * module keeps what is left of the hiring-domain routing — the
 * inbox_messages row insert with provider-dedupe, the pre-onboarding document
 * filing (onboarding stays Phase 6), retries — as the registered handler.
 * The transport pieces are re-exported below so existing importers
 * (email-outbox via careersReplyAddress, local-inbox.functions, routes) keep
 * working unchanged.
 */
import {
  applicantSender,
  displayName,
  emailInText,
  onInboundMail,
  // SHIM: remove in Phase 8 (each moved symbol re-points to @ats/comms/server)
  type InboundAttachment,
  type InboundResult,
  type ResolvedInbound,
} from "@ats/comms/server";
import { and, desc, eq, inArray } from "drizzle-orm";

import { db } from "../server/db";
import { inboxMessages } from "@db/schema";
import {
  handleCvInbound,
  ingestCandidate,
  inboxSource,
  matchRequisition,
  parseCv,
} from "@ats/candidates/server";

// The moved transport surface, re-exported verbatim for existing importers.
export {
  INBOX_DOMAIN,
  inboxAddress,
  localPart,
  recipientAddresses,
  displayName,
  emailInText,
  applicantSender,
  receiveMail,
  // SHIM: remove in Phase 8 (each moved symbol re-points to @ats/comms/server)
  type InboundAttachment,
  type InboundMail,
  type InboundResult,
  type ResolvedInbound,
} from "@ats/comms/server";

/**
 * The source a careers-inbox CV is recorded under (the portal that sent the
 * mail, else the careers inbox) lives with the CV branch in
 * `@ats/candidates/server` (`inboxSource`) — re-exported for existing
 * importers (sourcing.server, distribution-agent tests).
 */
export { inboxSource } from "@ats/candidates/server";

function base64ToBytes(data: string): Uint8Array {
  const b64 = data
    .replace(/^data:[^;]+;base64,/, "")
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  const bin = atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, "="));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** The open role whose title appears in the mail lives with the CV branch in
 * `@ats/candidates/server` (`matchRequisition`) — re-exported for the retry path.
 */
export { matchRequisition } from "@ats/candidates/server";

/**
 * The app's inbound-mail handler: record the mail in inbox_messages (the
 * provider dedupes on it), file anything that is not a CV against a
 * pre-onboarding offer, and delegate the CV attachment to
 * `handleCvInbound` (@ats/candidates/server). Never throws — every outcome is
 * stored on the row so HR can see exactly what happened to each mail.
 */
<<<<<<< refactor
export async function localInboxHandler(mail: ResolvedInbound): Promise<InboundResult> {
  const orgId = mail.orgId;
  const sender = mail.sender;
  const { mail: message } = mail;
  const { looksLikeCv } = await import("@ats/std/server");
  const attachments: InboundAttachment[] = (mail.attachments ?? []).filter((a) =>
    looksLikeCv(a.filename ?? ""),
  );
||||||| 60c03b7
export async function receiveMail(mail: InboundMail): Promise<InboundResult> {
  const addresses = recipientAddresses(mail.to ?? "");
  const slug = localPart(mail.to ?? "");
  if (!slug)
    return { status: "error", detail: "No recipient address on the mail.", messageId: null };

  // Mail sent straight to the ATSIQ address, or forwarded from the organisation's
  // own careers address (careers@company.com) which it registered here.
  let org: { id: string; status: string | null } | null = null;
  if (addresses.length) {
    const [row] = await db
      .select({ id: organizations.id, status: organizations.status })
      .from(organizations)
      .where(inArray(organizations.careersEmail, addresses))
      .limit(1);
    org = row ?? null;
  }
  if (!org) {
    const [row] = await db
      .select({ id: organizations.id, status: organizations.status })
      .from(organizations)
      .where(ilike(organizations.inboxSlug, slug))
      .limit(1);
    org = row ?? null;
  }
  if (!org) {
    return {
      status: "error",
      detail: `No organisation owns the address ${slug}.`,
      messageId: null,
    };
  }

  if (org.status && org.status !== "active") {
    return { status: "error", detail: "That organisation is not active.", messageId: null };
  }

  const sender = displayName(mail.from ?? "");
  const { attachmentText, looksLikeCv } = await import("./cv-text.server");
  const attachments = (mail.attachments ?? []).filter((a) => looksLikeCv(a.filename ?? ""));
=======
export async function receiveMail(mail: InboundMail): Promise<InboundResult> {
  const addresses = recipientAddresses(mail.to ?? "");
  const slug = localPart(mail.to ?? "");
  if (!slug)
    return { status: "error", detail: "No recipient address on the mail.", messageId: null };

  // Mail sent straight to the ATSIQ address, or forwarded from the organisation's
  // own careers address (careers@company.com) which it registered here.
  let org: { id: string; status: string | null } | null = null;
  if (addresses.length) {
    const [row] = await db
      .select({ id: organizations.id, status: organizations.status })
      .from(organizations)
      .where(inArray(organizations.careersEmail, addresses))
      .limit(1);
    org = row ?? null;
  }
  if (!org) {
    const [row] = await db
      .select({ id: organizations.id, status: organizations.status })
      .from(organizations)
      .where(ilike(organizations.inboxSlug, slug))
      .limit(1);
    org = row ?? null;
  }
  if (!org) {
    return {
      status: "error",
      detail: `No organisation owns the address ${slug}.`,
      messageId: null,
    };
  }

  if (org.status && org.status !== "active") {
    return { status: "error", detail: "That organisation is not active.", messageId: null };
  }

  return fileMailForOrg(org.id, mail);
}

/**
 * Record and import one mail for a known organisation. The webhook resolves the
 * organisation from the recipient first; the Microsoft 365 mailbox poller
 * already knows it from the connection, so a forwarded or Bcc'd application can
 * never be filed under another tenant.
 */
export async function fileMailForOrg(orgId: string, mail: InboundMail): Promise<InboundResult> {
  const org = { id: orgId };
  const sender = displayName(mail.from ?? "");
  const { attachmentText, looksLikeCv } = await import("./cv-text.server");
  const attachments = (mail.attachments ?? []).filter((a) => looksLikeCv(a.filename ?? ""));
>>>>>>> live 0d8455a
  const cv = attachments[0] ?? null;

  const row = {
    orgId,
    toAddress: message.to,
    fromEmail: sender.email || null,
    fromName: sender.name,
    subject: message.subject ?? null,
    body: (message.text ?? "").slice(0, 20000) || null,
    attachmentName: cv?.filename ?? null,
    providerMessageId: message.messageId ?? null,
    status: "received",
    receivedAt: new Date(),
  };

  let savedId: string;
  try {
    const [saved] = await db.insert(inboxMessages).values(row).returning({ id: inboxMessages.id });
    if (!saved) throw new Error("Could not record the mail.");
    savedId = saved.id;
  } catch (e) {
    // A duplicate delivery from the mail provider is not a failure.
    // Drizzle 0.45 wraps driver errors: the PG code lives on err.cause.code,
    // not err.code (the pre-wrap check stopped matching after the 0.45 bump,
    // so provider retries of one delivery surfaced as "error" — 2026-11-25).
    const pgCode =
      (e as { code?: string; cause?: { code?: string } } | null)?.cause?.code ??
      (e as { code?: string } | null)?.code;
    if (pgCode === "23505") {
      return { status: "skipped", detail: "Already received.", messageId: null };
    }
    return {
      status: "error",
      detail: e instanceof Error ? e.message : "Could not record the mail.",
      messageId: null,
    };
  }

  const finish = async (result: InboundResult) => {
    await db
      .update(inboxMessages)
      .set({
        status: result.status === "stored" ? "received" : result.status,
        detail: result.detail,
        candidateId: result.candidateId ?? null,
      })
      .where(eq(inboxMessages.id, savedId));
    return { ...result, messageId: savedId };
  };

  // Pre-onboarding: a candidate who already has an offer mails their ID,
  // experience letters and payslips to the same careers address. Those files are
  // filed against their offer and read by the extraction agent for HR to validate.
  const filedDocs = await filePreOnboardingAttachments({
    orgId,
    senderEmail: sender.email,
    attachments: (mail.attachments ?? []).filter((a) => a.filename !== cv?.filename),
    inboxMessageId: savedId,
  });

  if (!cv) {
    return finish({
      status: filedDocs.length ? "stored" : "skipped",
      detail: filedDocs.length
        ? `${filedDocs.length} pre-onboarding document(s) filed for validation: ${filedDocs.join(", ")}.`
        : "No CV attached — nothing to file.",
      messageId: savedId,
    });
  }

  // CV branch: parse and file the candidate (the inbox row's requisition/
  // attachment bookkeeping happens inside the package handler); the row's
  // final status write stays here, same writes in the same order as before
  // the split.
  return finish(await handleCvInbound(mail, savedId, cv));
}

// Register with the comms transport at import time as well as in boot.ts:
// every existing caller reaches receiveMail through this module, so the
// handler is always in place even where boot.ts is not loaded (tests,
// workers). The transport's single slot makes the double registration a no-op.
onInboundMail(localInboxHandler);

/** Retry a stored mail whose import failed, using the attachment text we kept. */
export async function retryMessage(orgId: string, messageId: string): Promise<InboundResult> {
  const [msg] = await db
    .select({
      id: inboxMessages.id,
      orgId: inboxMessages.orgId,
      subject: inboxMessages.subject,
      body: inboxMessages.body,
      attachmentName: inboxMessages.attachmentName,
      fromEmail: inboxMessages.fromEmail,
      fromName: inboxMessages.fromName,
    })
    .from(inboxMessages)
    .where(and(eq(inboxMessages.id, messageId), eq(inboxMessages.orgId, orgId)))
    .limit(1);
  if (!msg) return { status: "error", detail: "That mail is no longer here.", messageId };

  const text = (msg.body ?? "").trim();
  if (text.length < 40) {
    return {
      status: "error",
      detail: "There is no readable CV text on this mail to retry.",
      messageId,
    };
  }
  try {
    const requisitionId = await matchRequisition(orgId, `${msg.subject ?? ""} ${text}`);
    const parsed = await parseCv(text, orgId);
    const applicant = applicantSender({ email: msg.fromEmail, name: msg.fromName });
    const ingested = await ingestCandidate({
      resumeText: text,
      fileName: msg.attachmentName ?? "mail-body.txt",
      requisitionId,
      orgId,
      source: inboxSource(msg.fromEmail),
      parsed,
      fullName: parsed?.full_name || applicant?.name || null,
      email: parsed?.email ?? emailInText(text) ?? applicant?.email ?? null,
    });
    await db
      .update(inboxMessages)
      .set({
        status: ingested.alreadyApplied ? "updated" : "imported",
        detail: `${ingested.name} (${ingested.email}) filed from the mail body.`,
        candidateId: ingested.candidateId,
        requisitionId,
      })
      .where(eq(inboxMessages.id, msg.id));
    return {
      status: ingested.alreadyApplied ? "updated" : "imported",
      detail: `${ingested.name} filed.`,
      messageId,
      candidateId: ingested.candidateId,
    };
  } catch (e) {
    const detail = e instanceof Error ? e.message : "Retry failed.";
    await db
      .update(inboxMessages)
      .set({ status: "error", detail })
      .where(eq(inboxMessages.id, msg.id));
    return { status: "error", detail, messageId };
  }
}

/**
 * Work through the mail that arrived at this organisation's own careers address
 * but has not yet produced a candidate — anything still "received", "stored" or
 * in error. Nothing to configure: the address is created with the organisation.
 */
export async function processPendingMail(
  orgId: string,
  max = 25,
): Promise<{
  scanned: number;
  imported: number;
  updated: number;
  skipped: number;
  errors: number;
}> {
  const rows = await db
    .select({ id: inboxMessages.id })
    .from(inboxMessages)
    .where(
      and(
        eq(inboxMessages.orgId, orgId),
        inArray(inboxMessages.status, ["received", "stored", "error"]),
      ),
    )
    .orderBy(desc(inboxMessages.receivedAt))
    .limit(max);

  const out = { scanned: 0, imported: 0, updated: 0, skipped: 0, errors: 0 };
  for (const row of rows) {
    out.scanned++;
    const result = await retryMessage(orgId, row.id);
    if (result.status === "imported") out.imported++;
    else if (result.status === "updated") out.updated++;
    else if (result.status === "error") out.skipped++;
    else out.skipped++;
  }
  return out;
}

/**
 * File the proof documents an offer-stage candidate mails to the careers
 * address. Anything that is not a CV, from a sender who already has an offer in
 * flight, becomes a pre-onboarding document awaiting HR validation.
 */
async function filePreOnboardingAttachments(input: {
  orgId: string;
  senderEmail: string;
  attachments: { filename?: string; content: string }[];
  inboxMessageId: string;
}): Promise<string[]> {
  if (!input.senderEmail) return [];
  const docs = input.attachments.filter((a) => a.filename && a.content);
  if (!docs.length) return [];

  const {
    offerContextForEmail,
    storeOnboardingDocument,
    guessDocType,
    docTypeLabel,
    expandUpload,
  } = await import("./onboarding.server");
  const ctx = await offerContextForEmail(input.orgId, input.senderEmail);
  if (!ctx) return [];

  const filed: string[] = [];
  for (const att of docs) {
    const fileName = att.filename as string;
    try {
      const bytes = base64ToBytes(att.content);
      if (!bytes.byteLength) continue;
      // A zipped bundle of proofs is filed as the documents inside it.
      for (const member of await expandUpload(fileName, bytes)) {
        const docType = guessDocType(member.fileName);
        await storeOnboardingDocument({
          orgId: input.orgId,
          applicationId: ctx.applicationId,
          candidateId: ctx.candidateId,
          offerId: ctx.offerId,
          docType,
          fileName: member.fileName,
          bytes: member.bytes,
          source: "careers_inbox",
          inboxMessageId: input.inboxMessageId,
        });
        filed.push(docTypeLabel(docType));
      }
    } catch {
      // One unreadable attachment must not fail the whole delivery.
    }
  }
  return filed;
}
