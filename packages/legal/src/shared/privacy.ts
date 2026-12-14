import type { LegalSection } from "./legal-section";

/** Privacy Policy text. Changing it means bumping its version in ./agreements. */
export const PRIVACY_SECTIONS: LegalSection[] = [
  {
    title: "Who we are",
    body: [
      "ATSIQ is a talent-acquisition platform operated by Yavar AI (Yavar Techworks). When your organisation registers on ATSIQ, your organisation is the controller of the recruiting data it uploads and Yavar AI acts as the processor that hosts and processes that data on your instructions. The Data Processing Agreement sets out those processor terms.",
      "Questions about this policy can be sent to the contact address published on yavar.ai.",
    ],
  },
  {
    title: "Information we collect",
    body: [
      "Organisation and user data: organisation name and legal name, industry, headquarters, reporting currency, work email addresses, names, titles and the roles assigned to each user.",
      "Candidate data supplied by your recruiters: name, contact details, location, CV text, education, employment history, skills, compensation expectations, notice period, consent flags, and the public professional links a candidate shares (for example LinkedIn, GitHub, portfolio or blog URLs).",
      "Process data generated in the product: requisitions and job descriptions, application stages and stage reasons, match scores and rationales, verification results, assessment answers, interview schedules, scorecards, offers and audit trails.",
      "Technical data: authentication events, timestamps, and application logs needed to keep the service secure and reliable.",
    ],
  },
  {
    title: "How we use it",
    body: [
      "To provide the service: hosting your organisation's workspace, matching CVs against job descriptions, evaluating publicly shared professional profiles, scheduling interviews, recording evaluations and producing reports.",
      "To communicate: registration confirmation, organisation approval or rejection notices, user invitations and workflow notifications.",
      "To keep the platform secure and available, to prevent abuse, and to meet legal obligations.",
      "We do not sell personal data and we do not use candidate data for advertising.",
    ],
  },
  {
    title: "AI processing",
    body: [
      "Scoring, verification, summarisation and copilot answers are produced with large-language-model providers. Your organisation chooses the provider and may supply its own API key. Only the data required for the task, such as the job description and the relevant CV or public profile text, is sent for processing.",
      "AI output is decision support. Hiring decisions remain with your recruiters and interviewers, and every score can be overridden with a recorded reason.",
      "Candidates: when a company using ATSIQ processes your application with AI assistance, you may ask (a) whether AI was involved in evaluating your application, (b) the substance of the information used, and (c) correction of any inaccurate data. Automated shortlisting does not happen for applications flagged as containing manipulated content; such applications are held for human review. To exercise these rights, contact the hiring organisation you applied to, or reach us at privacy@yavar.ai.",
    ],
  },
  {
    title: "Sharing",
    body: [
      "Data is visible only to the users of your organisation, scoped by their role. Yavar AI staff access tenant data only when required to operate or support the platform.",
      "We use service providers for hosting and database services, transactional email delivery, and the AI provider your organisation selects. Each processes data solely to deliver the service.",
      "We may disclose data where required by law or to protect rights, safety and the integrity of the platform.",
    ],
  },
  {
    title: "Retention",
    body: [
      "Candidate personal data is deleted automatically once its purpose is served. Platform defaults, which an organisation may shorten but never lengthen beyond the maximum shown in brackets: rejected or withdrawn candidates 180 days after the decision (365); candidates with no open application 180 days after their last activity (365); talent pool, only with the candidate's own opt-in, 12 months, renewable only by the candidate (24 months); onboarding documents of people who did not join 30 days after the offer closed (365); call recordings and transcripts 90 days after the round's outcome (365); candidate mail 180 days (365); data exports 7 days or after one download.",
      "Nothing is deleted while a candidate has an open application or an open privacy request, or is on a legal hold, which an organisation may set for at most 12 months at a time with a recorded reason. A person who joins is handed to the employer's own HR system; ATSIQ does not keep employee records.",
      "Records of privacy requests are kept for 3 years as proof that they were handled, without the person's name once they are erased. When an organisation is archived, data is retained in a restorable state; when it is permanently deleted, its records and the accounts that belong only to it are removed.",
    ],
  },
  {
    title: "Your rights",
    body: [
      "Candidates may ask the organisation that holds their data to see it (with a downloadable copy), correct or complete it, delete it, raise a grievance, name a nominee to act for them, or withdraw consent. Each organisation using ATSIQ has a privacy page at /privacy/<organisation> where a candidate confirms their email and makes a request; every email sent to a candidate links to it.",
      "Requests are acknowledged within 72 hours and answered within 30 days of receipt; a complex request may be extended once by up to 30 days, and the candidate is told why before the first deadline. An erasure answer says what, if anything, was kept because a law requires it, and why.",
      "Consent can be withdrawn as easily as it was given, in one click from any email or from the privacy page; it takes effect within 72 hours. If you contact Yavar AI, we route the request to the relevant organisation and assist as processor.",
    ],
  },
  {
    title: "Security",
    body: [
      "Access requires an authenticated account. Tenant data is isolated per organisation and every request is checked on the server against the caller's organisation, roles limit what each user can see and do, and provider API keys are stored encrypted server-side and never exposed in the browser.",
      "No system is perfectly secure. If we become aware of a breach affecting your data we will notify affected organisations without undue delay.",
    ],
  },
  {
    title: "Changes",
    body: [
      "We may update this policy as the product evolves. Each version carries the date it takes effect. When it changes, your organisation's owner is asked to review and accept the new version the next time they sign in, and the acceptance is recorded.",
    ],
  },
];
