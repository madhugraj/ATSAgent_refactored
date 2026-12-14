/**
 * The privacy footer on every candidate e-mail (docs/security/dpdp-rights-retention.md
 * §2.7): the organisation responsible for the data, its privacy page
 * (/privacy/<org-slug>) and a signed one-click withdrawal link. The outbox
 * adds it at send time for every candidate kind, so no template can leave it
 * out, and it is part of the e-mail — the e-mail caps never drop it.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";

import { applications, candidates, db, organizations } from "@ats/db/server";
import type { PrivacyFooter } from "./email-templates/email-layout";

export type { PrivacyFooter };

function siteUrl(): string {
  return (process.env["PUBLIC_SITE_URL"] ?? "https://atsiq.yavar.ai").replace(/\/$/, "");
}

function sign(candidateId: string): string {
  const secret = process.env["SESSION_SECRET"];
  if (!secret) throw new Error("SESSION_SECRET is not configured");
  return createHmac("sha256", secret).update(`consent-withdraw:${candidateId}`).digest("base64url");
}

/** Token for one person's withdrawal link; never expires (withdrawal must always work). */
export function withdrawToken(candidateId: string): string {
  return `${candidateId}.${sign(candidateId)}`;
}

/** The candidate id a withdrawal token names, or null when the signature does not match. */
export function verifyWithdrawToken(token: string): string | null {
  const [id, mac] = token.split(".");
  if (!id || !mac || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  const want = Buffer.from(sign(id));
  const got = Buffer.from(mac);
  return want.length === got.length && timingSafeEqual(want, got) ? id : null;
}

export function privacyPageUrl(orgSlug: string): string {
  return `${siteUrl()}/privacy/${encodeURIComponent(orgSlug)}`;
}

export function withdrawUrl(candidateId: string): string {
  return `${siteUrl()}/api/public/consent-withdraw?t=${encodeURIComponent(withdrawToken(candidateId))}`;
}

/**
 * The footer for one candidate e-mail. The candidate is the application's, or
 * the organisation's candidate with this address; without one the footer
 * still names the organisation and links its privacy page.
 */
export async function privacyFooterFor(input: {
  orgId: string;
  applicationId?: string | null;
  toEmail: string;
}): Promise<PrivacyFooter | null> {
  const [org] = await db
    .select({ name: organizations.name, slug: organizations.slug })
    .from(organizations)
    .where(eq(organizations.id, input.orgId))
    .limit(1);
  if (!org) return null;
  let candidateId: string | null = null;
  if (input.applicationId) {
    const [a] = await db
      .select({ candidateId: applications.candidateId })
      .from(applications)
      .where(and(eq(applications.id, input.applicationId), eq(applications.orgId, input.orgId)))
      .limit(1);
    candidateId = a?.candidateId ?? null;
  }
  if (!candidateId) {
    const [c] = await db
      .select({ id: candidates.id })
      .from(candidates)
      .where(
        and(
          eq(candidates.orgId, input.orgId),
          sql`lower(${candidates.email}) = ${input.toEmail.trim().toLowerCase()}`,
        ),
      )
      .limit(1);
    candidateId = c?.id ?? null;
  }
  return {
    orgName: org.name,
    privacyUrl: privacyPageUrl(org.slug),
    withdrawUrl: candidateId ? withdrawUrl(candidateId) : null,
  };
}
