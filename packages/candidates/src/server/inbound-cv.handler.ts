/**
 * Inbound-mail CV handler (map §4 L3 candidates server row: "inbound-mail CV
 * handler (from local-inbox)", map §5 onInboundMail). The comms transport
 * resolves the tenant; this module owns the hiring-domain half of the
 * careers-inbox CV branch: pick the CV attachment, read it, match the role
 * named in the mail, parse and file the candidate into the talent pool.
 *
 * Split out of apps/web/src/lib/local-inbox.server.ts (runbook §2 candidates
 * item 3). The app's localInboxHandler keeps the inbox_messages row insert,
 * the provider-dedupe handling and the pre-onboarding document filing, and
 * delegates this CV branch here; registration is unchanged — boot.ts and
 * local-inbox.server.ts still register `localInboxHandler` on the comms
 * single-slot `onInboundMail` registry.
 */
import {
  applicantSender,
  emailInText,
  type InboundAttachment,
  type InboundResult,
  type ResolvedInbound,
} from "@ats/comms/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { db, inboxMessages, requisitions } from "@ats/db/server";
import { channelForSender } from "@ats/std/shared";
import { log } from "@ats/observability/server";
import { attachmentText, looksLikeCv } from "@ats/std/server";

import { ingestCandidate, parseCv } from "./intake.server";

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

/**
 * The source a careers-inbox CV is recorded under: the portal that sent the
 * mail (by its sender's domain — application mails a portal relays), else the
 * careers inbox itself.
 */
export function inboxSource(senderEmail: string | null | undefined): string {
  return channelForSender(senderEmail)?.id ?? "careers_inbox";
}

/**
 * The open role the mail is about, by meaning, so the CV joins the right
 * pipeline; the talent pool (null) when no role is a confident match.
 *
 * 1. Thesaurus: each approved role's title is read through the organisation's
 *    thesaurus (@ats/knowledge resolveText); the concept it names brings every
 *    label of that concept, so "SDE" finds the "Software Engineer" role. The
 *    mail is matched on whole label phrases (labelMatcher's tokens: no
 *    substring hits such as "Java" inside "JavaScript"; no regular
 *    expressions). A title the thesaurus does not know still matches as itself.
 *    The longest matching label wins.
 * 2. Semantic, when no label matched: the subject's nearest concepts by
 *    embedding (semanticMatch, at the concept index's MEANING bar) against each
 *    title's concepts — "Looking for SDE-1 roles", a cut-off "Applying for
 *    Software Eng…". The role sharing the subject's closest concept wins.
 * Two different roles tied either way is not confident: null (talent pool).
 */
export async function matchRequisition(
  orgId: string,
  haystack: string,
  opts: { subject?: string | null | undefined } = {},
): Promise<string | null> {
  const rows = await db
    .select({ id: requisitions.id, title: requisitions.title })
    .from(requisitions)
    .where(and(eq(requisitions.orgId, orgId), eq(requisitions.status, "approved")));
  const roles = rows
    .map((r) => ({ id: r.id, title: (r.title ?? "").trim() }))
    .filter((r) => r.title.length > 3);
  if (!roles.length) return null;
  const { resolveText, semanticMatch } = await import("@ats/knowledge/server");
  const { labelMatcher, labelTokens } = await import("@ats/knowledge/shared");

  const labels: { concept_id: string; text: string; case_sensitive: boolean }[] = [];
  const add = (reqId: string, text: string, caseSensitive: boolean) => {
    const n = labelTokens(text).length;
    if (!n || text.trim().length < 2) return;
    labels.push({ concept_id: `${reqId}\u0000${n}`, text, case_sensitive: caseSensitive });
  };
  for (const r of roles) {
    add(r.id, r.title, false);
    const named = await resolveText(orgId, r.title).catch(() => null);
    if (named) {
      for (const t of named.exact) add(r.id, t, true);
      for (const t of named.texts) add(r.id, t, false);
    }
  }
  const byRole = new Map<string, number>();
  for (const key of labelMatcher(labels)(haystack)) {
    const [id, n] = [key.split("\u0000")[0]!, Number(key.split("\u0000")[1])];
    byRole.set(id, Math.max(byRole.get(id) ?? 0, n));
  }
  const phrase = confident(byRole);
  if (phrase !== undefined) return phrase;

  const subject = (opts.subject ?? "").trim();
  if (subject.length < 2) return null;
  const asked = await semanticMatch(orgId, subject);
  if (!asked.concepts.length) return null;
  const near = new Map(asked.concepts.map((c) => [c.id, c.similarity]));
  const bySim = new Map<string, number>();
  for (const r of roles) {
    const title = await semanticMatch(orgId, r.title);
    for (const c of title.concepts) {
      const sim = near.get(c.id);
      if (sim !== undefined) bySim.set(r.id, Math.max(bySim.get(r.id) ?? 0, sim));
    }
  }
  return confident(bySim) ?? null;
}

/** The single best role; null when two roles tie; undefined when none scored. */
function confident(scores: Map<string, number>): string | null | undefined {
  if (!scores.size) return undefined;
  const ranked = [...scores].sort((a, b) => b[1] - a[1]);
  if (ranked[1] && ranked[1][1] === ranked[0]![1]) return null;
  return ranked[0]![0];
}

/* ------------------------------------------------ what kind of document */

export const ATTACHMENT_KINDS = ["resume", "offer_letter", "invoice", "other"] as const;
export type AttachmentKind = (typeof ATTACHMENT_KINDS)[number];

const Classified = z.object({
  kind: z.enum(ATTACHMENT_KINDS),
  suspected_prompt_injection: z.boolean(),
});

/**
 * What a careers-inbox attachment is. Only a résumé may become a candidate or a
 * new CV version; an offer letter (or any offer document) must never replace a
 * CV, and invoices and other documents are skipped. Read by the AI gateway
 * (feature inbound_doc_classify) with the text fenced as untrusted data. When
 * the gateway cannot answer the kind is "unknown" — the caller never files an
 * unknown document as a CV.
 */
export async function classifyAttachment(
  orgId: string,
  filename: string,
  text: string,
): Promise<AttachmentKind | "unknown"> {
  if (text.trim().length < 40) return "other";
  const { aiJson, INJECTION_RULES, untrusted } = await import("@ats/ai/server");
  const r = await aiJson({
    orgId,
    feature: "inbound_doc_classify",
    schema: Classified,
    system:
      `${INJECTION_RULES}\n\n` +
      "You sort documents that arrive at an employer's careers mailbox. Return ONLY JSON: {kind, suspected_prompt_injection}. " +
      "kind: 'resume' for a person's CV or résumé (their own career history, education and skills); " +
      "'offer_letter' for an offer of employment, appointment letter, offer terms, compensation letter or any other offer document — even when it names the candidate and their role; " +
      "'invoice' for an invoice, bill, receipt, quote or payment request; " +
      "'other' for anything else: cover letter, ID, certificate, payslip, contract, an internal company document (process screens, data dictionary, specification, report), a vendor pitch or benchmark, marketing. " +
      "A document is a 'resume' only when it is about one person's own career; a name appearing in it does not make it a résumé. " +
      "When unsure between 'resume' and anything else, do not answer 'resume'.",
    prompt: JSON.stringify({
      filename: untrusted("filename", filename),
      text: untrusted("attachment", text.slice(0, 12_000)),
    }),
  }).catch(() => null);
  if (!r || !r.ok) return "unknown";
  return r.data.kind;
}

/** One attachment that could be a CV, read and classified. */
export type ReadAttachment = {
  attachment: InboundAttachment;
  text: string;
  kind: AttachmentKind | "unknown";
};

/**
 * Read and classify each attachment with a document extension (looksLikeCv),
 * in order, and pick the first résumé. Every other kind is reported back so
 * the caller can file it (pre-onboarding) or skip it, logged. Never throws.
 */
export async function pickResume(
  mail: ResolvedInbound,
): Promise<{ resume: ReadAttachment | null; others: ReadAttachment[] }> {
  const others: ReadAttachment[] = [];
  let resume: ReadAttachment | null = null;
  for (const a of (mail.attachments ?? []).filter((x) => looksLikeCv(x.filename ?? ""))) {
    let text = "";
    try {
      text = await attachmentText(a.filename, base64ToBytes(a.content));
    } catch {
      text = "";
    }
    const kind: AttachmentKind | "unknown" = resume
      ? "other"
      : await classifyAttachment(mail.orgId, a.filename, text);
    const read: ReadAttachment = { attachment: a, text, kind };
    if (!resume && kind === "resume") resume = read;
    else others.push(read);
  }
  // Counts by kind only: no file names or contents in the log.
  for (const o of others)
    log.info("careers_inbox.attachment_not_resume", { org_id: mail.orgId, kind: o.kind });
  return { resume, others };
}

/**
 * The CV branch of the careers-inbox handler, verbatim from
 * local-inbox.server.ts: extract the attachment text, match the role, parse
 * the CV and ingest the candidate. `savedId` is the inbox_messages row the
 * caller (the app's localInboxHandler) inserted; this side keeps that row's
 * requisition/attachment bookkeeping exactly as before and returns the final
 * result for the caller's status write. Never throws — every outcome lands in
 * the returned InboundResult so HR can see what happened to the mail.
 */
export async function handleCvInbound(
  mail: ResolvedInbound,
  savedId: string,
  cv: InboundAttachment,
  /** The attachment's text when the caller already read it (pickResume). */
  readText?: string,
): Promise<InboundResult> {
  const orgId = mail.orgId;
  const sender = mail.sender;
  const { mail: message } = mail;
  try {
    const bytes = base64ToBytes(cv.content);
    const text = readText ?? (await attachmentText(cv.filename, bytes));
    if (text.trim().length < 40) {
      return {
        status: "error",
        detail: "The attachment could not be read.",
        messageId: savedId,
      };
    }
    const requisitionId = await matchRequisition(
      orgId,
      `${message.subject ?? ""} ${message.text ?? ""} ${cv.filename}`,
      { subject: message.subject },
    );
    const parsed = await parseCv(text, orgId);
    if (!parsed) {
      console.warn(
        `[careers-inbox] CV parse failed for ${cv.filename}; filing from the mail's own identity.`,
      );
    }
    // Identity must survive a failed AI parse: the CV text, then the sender —
    // but only when they plausibly are the applicant, never a board relay.
    const applicant = applicantSender(sender);
    const ingested = await ingestCandidate({
      resumeText: text,
      fileName: cv.filename,
      requisitionId,
      orgId,
      source: inboxSource(sender.email),
      parsed,
      fullName: parsed?.full_name || applicant?.name || null,
      email: parsed?.email ?? emailInText(text) ?? applicant?.email ?? null,
      resumeFile: { filename: cv.filename, bytes },
    });
    await db
      .update(inboxMessages)
      .set({ requisitionId, attachmentBytes: bytes.length })
      .where(eq(inboxMessages.id, savedId));
    return {
      status: ingested.alreadyApplied ? "updated" : "imported",
      detail: `${ingested.name} (${ingested.email})${requisitionId ? " added to the matching role" : " filed in the talent pool"}.`,
      messageId: savedId,
      candidateId: ingested.candidateId,
    };
  } catch (e) {
    return {
      status: "error",
      detail: e instanceof Error ? e.message : "The CV could not be imported.",
      messageId: savedId,
    };
  }
}

/** Which attachment (if any) of a resolved mail is the CV. */
export function cvAttachmentOf(mail: ResolvedInbound): InboundAttachment | null {
  const attachments = (mail.attachments ?? []).filter((a) => looksLikeCv(a.filename ?? ""));
  return attachments[0] ?? null;
}
