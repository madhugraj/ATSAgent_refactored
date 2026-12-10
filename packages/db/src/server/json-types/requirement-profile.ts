/**
 * A JD's structured requirements (requisitions.requirement_profile JSON),
 * docs/candidate-identification/track-b-design.md §3.3. Pure types. Moved
 * here (A2, depcruise-true-count.md) so the schema's `$type<…>` stops
 * importing app code. The runtime enums and the parser stay in the
 * client-safe apps/web/src/lib/jd-requirements.ts, which re-exports these
 * types and asserts at compile time that its enums match the unions below.
 */
export type RequirementSeniority =
  "unknown" | "entry" | "ic" | "senior" | "staff" | "lead" | "manager" | "director" | "executive";
export type RequirementEmploymentType =
  "unknown" | "permanent" | "fixed_term" | "contract" | "part_time" | "intern";
export type RequirementRemotePolicy = "unknown" | "onsite" | "hybrid" | "remote";
export type PayPeriod = "hour" | "day" | "month" | "year";
export type PayBound = "up_to" | "range" | "exact";

export type Pay =
  | { status: "unknown" }
  | {
      status: "known";
      currency: string | null;
      period: PayPeriod | null;
      bound: PayBound | null;
      min: number | null;
      max: number | null;
      exact: number | null;
    };

export type RequirementProfile = {
  title: string;
  roleFamily: string | null;
  seniority: RequirementSeniority;
  sector: string;
  employmentType: RequirementEmploymentType;
  location: {
    city: string | null;
    country: string | null;
    remotePolicy: RequirementRemotePolicy;
  };
  rightToWork: string | null;
  languages: { name: string; level: string | null }[];
  experienceYears: { min: number | null; max: number | null } | null;
  mustHave: string[];
  niceToHave: string[];
  responsibilities: string[];
  hiringClient: string | null;
  jobCode: string | null;
  pay: Pay;
  suspectedPromptInjection: boolean;
  /** False for a proposal, tender, brochure, CV, contract… (nothing is filed). */
  isJobDescription: boolean;
  notJobDescriptionReason: string | null;
};
