import * as React from "react";

import type { TemplateEntry } from "./registry";
import { EmailLayout, layoutStyles } from "./email-layout";

/**
 * Every privacy-request e-mail to a candidate (docs/security/dpdp-rights-retention.md):
 * the one-time link, the acknowledgement, an extension, the answer, a
 * refusal and the talent-pool re-consent ask. The wording is built by the
 * caller; the privacy footer is added by the sender like every candidate mail.
 */
interface Props {
  orgName?: string;
  candidateName?: string;
  subject?: string;
  heading?: string;
  /** Paragraphs, separated by blank lines. */
  body?: string;
  buttonLabel?: string;
  buttonUrl?: string;
  reference?: string;
}

const { text, detail } = layoutStyles;

const Email = ({
  orgName = "the hiring team",
  candidateName,
  heading = "About your personal data",
  body = "",
  buttonLabel,
  buttonUrl,
  reference,
}: Props) => (
  <EmailLayout
    preview={heading}
    orgName={orgName}
    heading={heading}
    greeting={candidateName ? `Hi ${candidateName},` : "Hello,"}
  >
    {body
      .split(/\n\s*\n/)
      .filter(Boolean)
      .map((para) => (
        <p key={para.slice(0, 40)} style={text}>
          {para}
        </p>
      ))}
    {buttonUrl ? (
      <p style={{ ...text, margin: "20px 0" }}>
        <a
          href={buttonUrl}
          style={{
            background: "#111827",
            color: "#ffffff",
            padding: "10px 18px",
            borderRadius: 6,
            textDecoration: "none",
            fontWeight: 600,
          }}
        >
          {buttonLabel ?? "Open"}
        </a>
      </p>
    ) : null}
    {reference ? <p style={detail}>Reference: {reference}</p> : null}
  </EmailLayout>
);

export const template = {
  component: Email,
  subject: (data: Props) =>
    data["subject"] ?? `${data["orgName"] ?? "Your data"}: your privacy request`,
  displayName: "Candidate privacy request",
  previewData: {
    orgName: "Yavar TechWorks",
    candidateName: "Sana",
    subject: "Yavar TechWorks: we received your request",
    heading: "We received your request",
    body: "We received your request to see the personal data we hold about you.\n\nWe will answer by 14 January 2027.",
    reference: "PR-2026-000123",
  },
} satisfies TemplateEntry;
