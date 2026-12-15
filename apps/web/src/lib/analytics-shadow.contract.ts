/** Wire contract for the analytics-ml service (Phase 9b shadow / 9c "on").

Three deterministic, advisory-only computations, each a POST with its input
rows (the service never touches the database, plan rule 1):

- `/selection-parity`  ← selectionParity (four-fifths rule by intake source):
  one `{source, stage}` pair per application — no candidate identifiers.
- `/pool-coverage`     ← computeCoverage: the demand rows and, per pool
  member, only their skills, whether they are internal and when the profile
  was last seen — no ids, names or CV text.
- `/demand-outlook`    ← roleTrends / historyQuarters / rankOutlook: the
  classified requisitions, the labelled market signal (AI research TS-side,
  plan rule 4), the ontology's emerging roles and the role coverage statuses.

    services/analytics-ml  ←  tools/contracts/generate.mjs  ←  this module
*/
import { z } from "zod";

const Status = z.enum(["green", "amber", "red"]);
const Outlook = z.enum(["rising", "steady", "falling"]);
const Emerging = z.enum(["signal", "emerging", "established"]);

/* ------------------------------------------------------ selection parity */

export const AnalyticsSelectionParityRequest = z.object({
  orgId: z.string().uuid(),
  pairs: z.array(z.object({ source: z.string(), stage: z.string() })),
});

const ParityRow = z.object({
  source: z.string(),
  advanced: z.number().int(),
  total: z.number().int(),
  rate: z.number(),
  parity: z.number(),
});

export const AnalyticsSelectionParityResponse = z.object({
  rows: z.array(ParityRow),
  breaches: z.array(ParityRow),
});

/* --------------------------------------------------------- pool coverage */

export const AnalyticsPoolCoverageRequest = z.object({
  orgId: z.string().uuid(),
  now: z.iso.datetime(),
  demands: z.array(
    z.object({
      key: z.string(),
      kind: z.enum(["requisition", "role"]),
      label: z.string(),
      skills: z.array(z.string()),
      demand: z.number().int(),
    }),
  ),
  pool: z.array(
    z.object({
      skills: z.array(z.string()),
      isInternal: z.boolean(),
      seenAt: z.iso.datetime(),
    }),
  ),
});

export const AnalyticsPoolCoverageResponse = z.object({
  rows: z.array(
    z.object({
      key: z.string(),
      kind: z.enum(["requisition", "role"]),
      label: z.string(),
      demand: z.number().int(),
      strong: z.number().int(),
      partial: z.number().int(),
      internal: z.number().int(),
      freshShare: z.number(),
      ratio: z.number(),
      status: Status,
      missingSkills: z.array(z.string()),
    }),
  ),
  summary: z.object({
    green: z.number().int(),
    amber: z.number().int(),
    red: z.number().int(),
    topSkillGaps: z.array(z.object({ skill: z.string(), roles: z.number().int() })),
  }),
});

/* -------------------------------------------------------- demand outlook */

const MarketSignal = z.object({ role: z.string(), outlook: Outlook, reason: z.string() });

const RoleTrend = z.object({
  role: z.string(),
  quarters: z.array(z.number().int()),
  recent: z.number().int(),
  prior: z.number().int(),
  growth: z.number(),
});

export const AnalyticsDemandOutlookRequest = z.object({
  orgId: z.string().uuid(),
  now: z.iso.datetime(),
  requisitions: z.array(
    z.object({ role: z.string(), createdAt: z.iso.datetime(), openings: z.number().int() }),
  ),
  market: z.array(MarketSignal),
  emerging: z.array(z.object({ name: z.string(), status: Emerging })),
  coverage: z.array(z.object({ label: z.string(), status: Status })),
  marketGrounded: z.boolean(),
  limit: z.number().int(),
});

export const AnalyticsDemandOutlookResponse = z.object({
  generatedAt: z.string(),
  historyQuarters: z.number().int(),
  thinHistory: z.boolean(),
  marketGrounded: z.boolean(),
  marketAvailable: z.boolean(),
  rows: z.array(
    z.object({
      role: z.string(),
      score: z.number(),
      internal: RoleTrend.nullable(),
      market: MarketSignal.nullable(),
      emerging: Emerging.nullable(),
      coverage: Status.nullable(),
      confidence: z.enum(["high", "medium", "low"]),
      evidence: z.array(z.string()),
    }),
  ),
  trends: z.array(RoleTrend),
});

export type AnalyticsSelectionParityRequest = z.infer<typeof AnalyticsSelectionParityRequest>;
export type AnalyticsSelectionParityResponse = z.infer<typeof AnalyticsSelectionParityResponse>;
export type AnalyticsPoolCoverageRequest = z.infer<typeof AnalyticsPoolCoverageRequest>;
export type AnalyticsPoolCoverageResponse = z.infer<typeof AnalyticsPoolCoverageResponse>;
export type AnalyticsDemandOutlookRequest = z.infer<typeof AnalyticsDemandOutlookRequest>;
export type AnalyticsDemandOutlookResponse = z.infer<typeof AnalyticsDemandOutlookResponse>;
