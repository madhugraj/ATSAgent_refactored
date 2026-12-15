import * as React from "react";

import type { TemplateEntry } from "./registry";
import { EmailLayout, layoutStyles } from "./email-layout";

interface Props {
  candidateName?: string;
  orgName?: string;
  jobTitle?: string;
  /** Set when the offer is being corrected and a revised letter will follow. */
  reissue?: string;
}

const { text } = layoutStyles;

const Email = ({
  candidateName,
  orgName = "the hiring team",
  jobTitle = "the role",
  reissue,
}: Props) => (
  <EmailLayout
    preview={
      reissue
        ? `A corrected offer letter from ${orgName} is on its way`
        : `An update on your offer from ${orgName}`
    }
    orgName={orgName}
    heading={reissue ? "Your offer letter is being corrected" : "An update on your offer"}
    greeting={candidateName ? `Hi ${candidateName},` : "Hello,"}
  >
    {reissue ? (
      <>
        <p style={text}>
          We need to correct some details in your offer letter for the <strong>{jobTitle}</strong>{" "}
          position at <strong>{orgName}</strong>, so we have withdrawn the current letter.
        </p>
        <p style={text}>
          You will receive the corrected letter by email shortly, with a new link to accept it or
          ask for changes. The link in the earlier email no longer works, so please use the new one.
        </p>
        <p style={text}>We are sorry for the inconvenience.</p>
      </>
    ) : (
      <>
        <p style={text}>
          We have withdrawn our offer for the <strong>{jobTitle}</strong> position at{" "}
          <strong>{orgName}</strong>. The link in the earlier email no longer works.
        </p>
        <p style={text}>The recruiting team will contact you to explain.</p>
      </>
    )}
  </EmailLayout>
);

export const template = {
  component: Email,
  subject: (data: Props) =>
    (data["reissue"]
      ? `Your offer letter is being corrected — ${data["jobTitle"] ?? ""}`
      : `An update on your offer from ${data["orgName"] ?? "us"} — ${data["jobTitle"] ?? ""}`
    ).replace(/\s+/g, " "),
  displayName: "Candidate offer revoked",
  previewData: {
    candidateName: "Asha",
    orgName: "Yavar TechWorks",
    jobTitle: "Senior Backend Engineer",
    reissue: "yes",
  },
} satisfies TemplateEntry;
