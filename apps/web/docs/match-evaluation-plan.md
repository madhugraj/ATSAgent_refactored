# Match evaluation — build plan

Status: phase 1 built (2026-12-21); phases 2–5 proposed. Mock design: the "Match evaluation workbench — mock"
canvas (screens 0–3).

## 1. The questions this answers

For every role, the hiring team should be able to see, with a number they can
trust:

1. **Parsing** — was each CV read correctly?
2. **Retrieval** — did the agents bring the right CVs, and how many good ones did
   they miss?
3. **Scoring** — was each CV scored correctly?

Two pieces deliver it:

- **A confidence score** per CV and per layer, computed in code, so people only
  review where the system is unsure.
- **A fixed way for a person to say whether a result is good**: thumbs up or
  down on every scored row, and a short form that records only fixed answers.
  The same answer always means the same thing to the system.

## 2. What exists today

| Piece                                                                                                           | Where                                                                                                              | Gap                                                                                                    |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| Pipeline scoring: a score of 0–100 for each part × the role's weights, matched / missing skills, recommendation | `src/lib/matching.server.ts` (`candidate_score`), page `src/routes/matching.tsx`                                   | No way to say a part or a skill is wrong                                                               |
| Pool ranking: a met / partial / missing rating per JD requirement, citing claims; the score is computed in code | `src/server/candidates/profile-match.server.ts` (`profile_match`), page `src/routes/shortlists.$requisitionId.tsx` | No way to correct a requirement's rating                                                               |
| Recruiter override (select / hold / reject + free text)                                                         | `saveRecruiterOverride`, `src/lib/matching.functions.ts:891`                                                       | Audit only, never reaches `training_feedback`                                                          |
| Shortlist decision                                                                                              | `src/lib/shortlist.server.ts:367`                                                                                  | `shortlist_decision` feedback has no `inference_id`                                                    |
| Search                                                                                                          | `pool-skill-search.server.ts`, `search_readings`                                                                   | Queries and misses are not recorded                                                                    |
| Glossary proposals and confidence                                                                               | `glossary.functions.ts` (`addGlossaryFormFn`, `decideGlossaryFormFn`), `src/lib/thesaurus-confidence.ts`           | Pattern reused for fix proposals (§9)                                                                  |
| Recall test                                                                                                     | `scripts/thesaurus-recall.ts`                                                                                      | Recall is measured against CVs the AI itself rated ≥ 60, so it never sees CVs that were never surfaced |
| Matching evals                                                                                                  | `scripts/evals/matching-scenarios.ts` (20 synthetic)                                                               | Not measured on real roles                                                                             |

**Two different scorers produce scores**, so the review form must be built
from whichever one produced the result (§5).

## 3. Principles

- **The thumbs judge the AI, never the candidate.** They don't move a stage or
  contact anyone. Shortlist / Hold / Reject / Override stay the hiring decision.
- **Fixed answers.** Every control writes one record from a fixed list (§4.2).
  A note is optional and is never used to compute anything.
- **Built from this JD and this CV.** No hard-coded questions.
- **Confidence decides what a person sees first.** Very certain items fold away.
- **People decide fixes.** The system proposes glossary terms, requirement
  rules and weight changes; a person accepts them (audited), as with agents'
  `propose_` tools.
- **Never in the way.** Recording an answer never blocks the page; a capture
  failure is logged and swallowed.

## 4. Data model

All tables carry `org_id`: run `bun run rls:gen`, add the RLS +
`tenant_isolation` migration, and regenerate `docs/er-diagram.md`. Rows naming a
candidate cascade with that candidate, so erasure covers them.

Migrations `0145_match_reviews.sql` (phase 1: reviews and answers) and `0146_match_review_copilot.sql` (Aditi), then one per later phase (idempotent).

### 4.1 Tables

**`match_reviews`** — one row per review of one CV for one role.

| Column                                                                            | Notes                                                                                                                   |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `id`, `org_id`, `requisition_id`, `candidate_id` (cascade), `application_id` null |                                                                                                                         |
| `subject_kind`                                                                    | `pipeline_score` \| `pool_rank` \| `unsurfaced`                                                                         |
| `subject_id`                                                                      | `match_scores.id` or `profile_match_scores.id`; null for `unsurfaced`                                                   |
| `job_description_id`, `jd_version`                                                | The JD version the score was made against                                                                               |
| `snapshot` jsonb                                                                  | What the reviewer saw: score, parts, requirements, rank, confidence                                                     |
| `entry`                                                                           | `thumb` \| `missing` \| `decision` (an override or shortlist decision read as a verdict) \| `workbench` \| `spot_check` |
| `verdict`                                                                         | `up` \| `down` \| null (workbench only)                                                                                 |
| `eval_run_id` null                                                                | → `match_eval_runs`                                                                                                     |
| `reviewer_user_id`, `duration_ms`, `stale_at` null, `created_at`                  |                                                                                                                         |

**`match_review_answers`** — one row per question answered. Unique on
`(review_id, layer, item_key)`.

| Column                                                          | Notes                                                                             |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `id`, `org_id`, `review_id` (cascade), `candidate_id` (cascade) |                                                                                   |
| `layer`                                                         | `parse` \| `retrieval` \| `scoring` \| `rank`                                     |
| `item_key`                                                      | e.g. `experience_years`, `belongs`, `dim:experience`, `req:<hash>`, `gap:<skill>` |
| `answer`                                                        | From the fixed list for that layer (§4.2)                                         |
| `ai_value` jsonb, `corrected_value` jsonb null                  |                                                                                   |
| `cited_claim_id` null                                           | → `candidate_claims`; checked in code, as the AI's own citations are              |
| `reason_code` null                                              | From the fixed list                                                               |
| `weight`                                                        | 0–1, set by the validity checks (§8)                                              |

**`match_eval_runs`** — one workbench session per role: `id`, `org_id`,
`requisition_id`, `status`, `sample` jsonb (strata and candidate ids),
`confidence_before` / `confidence_after` jsonb, `stop_reason`, `created_by`,
`completed_at`.

**`match_fix_proposals`**:

| Column                                         | Notes                                                                     |
| ---------------------------------------------- | ------------------------------------------------------------------------- |
| `id`, `org_id`, `requisition_id` null, `layer` |                                                                           |
| `kind`                                         | `glossary_term` \| `requirement_rule` \| `weight_change` \| `parse_issue` |
| `payload` jsonb, `evidence` jsonb              | Evidence: answer ids, counts, interval                                    |
| `status`                                       | `proposed` \| `locked` \| `accepted` \| `dismissed`                       |
| `decided_by`, `decided_at`                     |                                                                           |

**`match_review_batches`** — one genuineness check of a period's answers
before any of them may become training data (§10):

| Column                                         | Notes                                                                  |
| ---------------------------------------------- | ---------------------------------------------------------------------- |
| `id`, `org_id`, `period_start`, `period_end`   |                                                                        |
| `status`                                       | `checking` \| `ready` \| `approved` \| `rejected`                      |
| `stats` jsonb                                  | Answers, weights, low-effort share, reviewer agreement, contradictions |
| `excluded_answer_ids` uuid[]                   | Answers the admin removed before approving                             |
| `decided_by`, `decided_at`, `released_at` null | `released_at`: copies written to `training_feedback`                   |

`match_review_answers` gains `batch_id` null (→ `match_review_batches`) and
`released_at` null.

**New columns:**

- `training_settings`:
  - `review_check_cadence` text, default `weekly`. One of `dynamic` (when 100
    new answers have built up, or 7 days have passed, whichever comes first),
    `weekly` or `fortnightly`.
  - `probe_budget` integer, default 20, check `between 0 and 100`.
- `candidate_cv_versions`: `parse_confidence numeric(4,3)`, `parse_checks jsonb`.
- `match_scores` and `profile_match_scores`: `confidence jsonb`
  (`{version, parse, retrieval, scoring, items: {...}}`).

### 4.2 The fixed answers

| Layer                  | `item_key`    | `answer`                                    | Extra                                                                                                                                                                        |
| ---------------------- | ------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| parse                  | a field name  | `correct` \| `wrong`                        | `corrected_value` when wrong                                                                                                                                                 |
| retrieval              | `belongs`     | `yes` \| `no` \| `unsure`                   | `reason_code`. If no: `wrong_role`, `wrong_level`, `misses_must`, `location_rtw`. If yes for a CV that was never shown: `glossary`, `misread`, `filter`, `cutoff`, `unknown` |
| scoring (pool ranking) | `req:<hash>`  | `met` \| `partial` \| `missing`             | `cited_claim_id` required for `met` / `partial`                                                                                                                              |
| scoring (pipeline)     | `dim:<key>`   | `too_low` \| `right` \| `too_high`          |                                                                                                                                                                              |
| scoring (pipeline)     | `gap:<skill>` | `present` \| `absent`                       | `cited_claim_id` required for `present`                                                                                                                                      |
| rank                   | `rank`        | `too_high` \| `right` \| `too_low`          |                                                                                                                                                                              |
| (any)                  | `verdict`     | thumbs up / down, stored on `match_reviews` |                                                                                                                                                                              |

Pure validators live in `src/lib/match-review.ts` (shared with the client) and
are unit-tested.

## 5. Building the review form

`buildReviewForm(orgId, subject)` in `src/server/match-eval/form.server.ts`
returns ordered items. It is server-side and read-only, and its only query
predicates are `eq(table.orgId, orgId)`.

| Section                 | Source                                                                                                                                   |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Parse                   | The CV version's read fields: experience years, employers and dates, skills, location, education. Each carries its `parse_checks` result |
| Scoring, pipeline score | The role's weighted parts with weight > 0 (built-in and `custom:*`), from `effWeights`; `missing_skills` become `gap:*` items            |
| Scoring, pool ranking   | `profile_match_scores.requirements` from the active JD version's requirement profile, with the AI's rating, strength and cited passages  |
| Retrieval               | Always `belongs`. The "why missed" codes appear only for `unsurfaced`                                                                    |
| Rank                    | Always                                                                                                                                   |

Order: sections follow the chips the reviewer picked ("What's wrong?"). Within
a section, items are sorted by confidence, lowest first, and items at 0.9 or
above fold away.

**Stale answers:** a re-score or a new JD version sets `stale_at` on earlier
reviews of that subject. Stale answers still count towards measurement, but
are no longer proposed as corrections.

## 6. Confidence model v1 (deterministic, no AI)

`src/server/match-eval/confidence.ts` — pure functions with a versioned
constant (`CONFIDENCE_VERSION`), unit-tested. Each value is 0–1 and comes with
its reasons, like `thesaurus-confidence.ts`.

**Parsing** (computed at intake, after `resume_parse`):

- Text quality: characters per page, OCR page share, garbled-character share,
  column-order heuristic (two-column layout detected).
- Cross-checks: years summed from dated roles vs the years read (gap > 1.5
  years lowers it); email and phone found by regex vs those read; overlapping or
  impossible dates.
- Grounding: each extracted skill and employer appears in the CV text
  (normalised). A missing one counts as invented.
- Fields reported by `ai_field_issues` for this call.

**Retrieval** (per CV, at ranking time):

- Margin to the cutoff (`STRONG_FIT`, `PROBABLE_FIT`, review reach).
- Share of must-haves found, and how each was matched (exact, glossary
  expansion, derived), using the glossary's own confidence.
- Per role: the estimate of missed good CVs from the reviewed sample of CVs
  never shown, as a Wilson interval (§7.3).

**Scoring** (at score time):

- Share of citations checked and confirmed.
- Rating margin: `partial` and borderline parts count lower.
- Agreement with reviewers so far on this requirement type in this
  organisation. Neutral until 30 answers.
- Self-consistency: only in the workbench, by re-scoring a sample twice (§7.3).

**Display:** the value and a ± band (a bootstrap over answered items once there
are any, else a fixed prior band).

**As built (phase 2, 2026-12-21):** `src/lib/match-confidence.ts`
(`CONFIDENCE_VERSION` v1.1). Parse confidence is stored on the CV version
(`parse_confidence`, `parse_checks`, `parse_confidence_version`, migration 0147)
when claims are extracted, filled in on read when missing or computed by an older
rule version (up to 40 per read), and backfilled by
`scripts/backfill-parse-confidence.ts --org <id>`. Scoring and retrieval
confidence are computed from the stored score when read
(`src/server/match-eval/confidence.server.ts`) rather than stored on
`match_scores` / `profile_match_scores`: they are cheap and never go stale. The
row badge shows the weakest layer; the band is the fixed prior (±0.15) until 5
weighted answers. The e-mail cross-check is soft (0.85), since people correct
e-mails after intake.

**Calibration (phase 5):** once an organisation has 200 or more answers per
layer, fit an isotonic map from raw confidence to observed agreement, per
organisation, stored with its version. Until then, v1 stays as written.

**As built (phase 5, 2026-12-21):** migration 0150 stores the confidence
shown with each answer (`match_review_answers.confidence`) and adds
`match_calibrations` (org, layer, step points, answers, rule version). The
nightly sweep fits a layer once it has 200 counted, kept answers with a stored
confidence (`isotonicFit`, pool adjacent violators, clamped to 0.02–0.98;
review layers retrieval and rank calibrate the ranking layer), and
`matchConfidence` applies the maps for the current `CONFIDENCE_VERSION`
(`withCalibration`, `calibrated: true`; a rule-version bump drops old maps).
Item-level confidence in the review sheet stays uncalibrated. Outcome linking
reads the candidate's stage on that role: l2/l3/offer/hired = good, rejected =
not, anything earlier = still open. The trend on Matching quality (HR head, CBO,
owners) shows six months.

## 7. Entry points and screens

### 7.1 Thumbs on today's pages (mock screen 0)

- `matching.tsx` pipeline cards and `shortlists.$requisitionId.tsx` rows gain
  **"Good result?" with thumbs up and thumbs down** (44 px targets,
  `aria-pressed`).
- **Thumbs up:** `recordMatchVerdict` stores a review with `verdict = up` and
  shows "Recorded".
- **Thumbs down:** opens `ReviewSheet` (a shared component, side sheet). It asks
  "What's wrong?" first (chips: shouldn't be here / score is off / misread /
  something else), then shows only those sections.
- **"Missing someone?"** on the pool panel: search the pool, pick a CV, and the
  sheet opens at `belongs` with `subject_kind = unsurfaced`.
- **Override and Shortlist decisions also record their answer** (fixes the two
  gaps in §2): `saveRecruiterOverride` and `shortlist.server.ts` save a review
  with `entry = thumb` and the verdict derived from the decision. Like every
  answer, it reaches `training_feedback` only through an approved batch (§10).
  Add reason chips beside the existing free-text reason.
- **Who sees the thumbs:** recruiters only (members holding `matching.pool`).
  Hiring managers are not shown the thumbs and their answers are not collected
  (decision 4). Where a hiring manager also holds the capability through a
  combined role, the thumbs follow the member's role, not the capability alone.

### 7.2 Server functions

`src/lib/match-review.functions.ts`, capability `matching.pool`; listed in
`SERVER_FN_MODULE_CAPABILITY`:

- `recordMatchVerdict`
- `getReviewForm`
- `saveReviewAnswers`
- `findUnsurfacedCandidate`

`src/lib/match-eval.functions.ts`, the existing capability `matching.shortlist`
(no new capability; decision 2):

- `startEvalRun`
- `nextReviewItem`
- `getEvalReport`
- `decideFixProposal`

Organisation settings, owner only (`requireOrgOwner`), each change written with
`writeAudit`:

- `setReviewCheckCadence` (`dynamic` / `weekly` / `fortnightly`)
- `setProbeBudget` (0–100 CVs per run)
- `decideReviewBatch` (approve, with optional excluded answers, or reject)

Every handler uses `requireOrg` and `requireCapability`. A client-supplied
`requisitionId` passes `assertRequisitionInOrg`. Subject ids are re-read with
`eq(orgId)` before insert, and `cited_claim_id` must belong to the same
candidate and organisation.

### 7.4 Through Aditi (built 2026-12-21)

Aditi, the HR copilot, is a second way in, for the same people (recruiters, HR head,
CBO, owners — `canReviewMatching` on the copilot scope) and the same fixed answers:

- **`match_quality`** — how good matching is for a role, read from live reviews
  (`src/server/match-eval/quality.server.ts`): up and down, where people say it goes
  wrong (by layer), the most disputed questions and what the AI said, missed CVs with
  why, answers that do not count or count half, and how many of Aditi's filled-in
  answers people kept. Without a code: roles with the most reviews, most thumbs down
  first.
- **Thumbs in chat** — when she lists a role's shortlist (`ranked_shortlist`), each
  candidate has the thumbs (`copilot_messages.review.targets`); thumbs down opens the
  same sheet.
- **Filled in from chat** — the person says what is wrong in their own words; Aditi
  reads the form (`match_review_form`) and proposes answers (`propose_match_review`).
  The server checks them against the form (`draftReview`: only its questions, choices,
  reasons and this candidate's CV lines; the rest is dropped) and keeps the draft on her
  answer (`copilot_messages.review.draft`). **Check and save** opens the sheet with her
  answers; nothing is saved until the person presses Save. The draft is read back from
  the person's own stored message, never from the client, and kept beside the saved
  answers (`match_reviews.prefill`, migration 0146) so how well she understood people is
  measured (`aditi.answersKept` of `answersProposed`).

### 7.3 Workbench (mock screens 1–3), route `/match-quality`

**As built (phase 3, 2026-12-21):** `src/server/match-eval/workbench.server.ts`,
`src/lib/match-eval.functions.ts`, `src/routes/match-quality.tsx`, migration
0148 (`match_eval_runs`, `match_eval_items` — org-scoped, RLS, items cascade
with the candidate; `match_reviews.eval_run_id`; `training_settings.probe_budget`).
The route is `/match-quality` (its own capability prefix, `matching.shortlist`)
rather than under `/matching`, which needs `matching.pool`. Differences from the
design below: the sample is top 10, up to 10 within ±10 of either cut-off, up
to 10 under 65% confidence, a 5% spot check of results at 85% or more, and
never-shown CVs (half the next down the evidence ranking, half at random; as
many as the probe budget, at least 10). The queue is ordered by priority once at
the start rather than re-ranked after each answer. The headline the "last 5
answers" stop rule follows is the share of results judged good. Overlap is a
stable 1-in-5 pick by candidate: a result another reviewer has already answered
is offered again only when it is an overlap item. A CV never shown is answered
with one fixed choice (Should have been shown / Rightly left out = `belongs`
yes/no); the report's missed-CV estimate is the Wilson range of "belongs" among
those checked × the role's never-shown count. Starting a run and changing the
probe budget are audited (`match_eval.run_started`,
`match_eval.probe_budget_changed`). Fix proposals in the report come with phase 4.

- **Sample:** 40 CVs, split into top 10 (8), borderline (12), below cutoff (10),
  never shown (10). Low-confidence reads are added on top.
- **Priority** = (1 − confidence) × impact. Impact is 1.0 in the top 10, 0.8
  within ±10 points of the cutoff, and 0.5 otherwise. After each answer, the
  remaining items are re-ranked (recompute the role's confidence, then take the
  largest expected change).
- **Spot check:** 5% of high-confidence CVs, at random, so confidence can't
  drift unseen.
- **Probe of CVs never shown:** run the `profile_match` judge on the
  "never shown" stratum through the gateway with a new feature slug
  `match_eval_probe` (added to `AI_FEATURES`). It is capped at the
  organisation's `probe_budget` (default 20, owners set 0–100; 0 turns the
  probe off and the report says the missed-CV estimate is unmeasured) and
  checked against the organisation's AI spend cap before starting.
  Optionally, score a sample twice for self-consistency (counted against the
  same cap).
- **Overlap:** 20% of the set goes to two reviewers when two or more are
  assigned.
- **Stop rule:** every layer reaches 0.85 or more, or the last 5 answers moved
  it less than 0.01, or the set is done.
- **Report:** confidence before and after, causes of misses, the fix
  proposals, and the trust checks (§8).

## 8. Is the feedback valid? (applied to every answer)

| Check                                                                            | Effect                                                                  |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| A `met` / `partial` / `present` correction without a verified `cited_claim_id`   | `weight = 0`; the answer is kept but never used                         |
| Answer in under 5 s (from `duration_ms`)                                         | `weight = 0.5`, marked low-effort                                       |
| Reviewer agreement on overlapping items (Cohen's κ, per reviewer, rolling)       | Reviewer weight = clamp(κ, 0.3, 1). Neutral until 20 overlaps           |
| Contradicts verified evidence (e.g. "missing" when a verified claim cites it)    | Marked for the HR head; `weight = 0` until resolved                     |
| Later outcome (screen pass, interview score, hire, probation) via `stage-events` | Agreement with the outcome raises the reviewer's weight over time       |
| Protected attributes                                                             | Never stored in answers or used in proposals; reason codes contain none |

## 9. From answers to fixes

A nightly job, `src/server/match-eval/proposals.server.ts` (inside `withOrg`),
turns weighted answers into `match_fix_proposals`:

- **Glossary term:** "never shown, reason glossary" plus the term the reviewer's
  cited claim contains → `addGlossaryFormFn` path. It shows in the Glossary
  with its evidence, and `decideGlossaryFormFn` accepts it (already audited).
- **Requirement rule:** a requirement type with < 75% agreement over 15 or more
  answers → proposes a note on that requirement (e.g. "met only with a cited
  scale figure"). Accepting re-runs `requestRequisitionMatch`.
- **Weight change:** a logistic fit of `rank` / `verdict` answers on the part
  scores, per role. It is `locked` until there are 50 or more weighted answers
  and an adverse-impact check (four-fifths rule on the proposed weights' top 25)
  passes. Accepting goes through the existing `saveRequisitionWeights`
  (audited).
- **Parse issue:** grouped by file traits (two-column, scanned) → a list for
  engineering; no automatic change.

Accept and dismiss write `writeAudit` (`match_fix.accept` / `.dismiss`).
Nothing applies without a person.

**As built (phase 4, 2026-12-21):** pure rules in `src/lib/match-fixes.ts`,
storage and decisions in `src/server/match-eval/fixes.server.ts`, the nightly
route `/api/public/match-eval-sweep` (each organisation in `withOrg`), screens
on Matching quality. Differences from the design above: glossary terms come
from cited corrections (two reviews citing the same CV wording for a
requirement or skill the AI called missing), not from "never shown" reports,
which carry no term; accepting adds approved labels through the glossary core
(`addGlossaryFormFn`'s path), decided by the HR head, CBO or owner. **As built (follow-ups, migration 0151):**

- _Requirement rules_ carry a direction from the disputes (reviewers rating
  down → `strict`: met only when the CV shows it done in the work; up →
  `lenient`: a clearly listed skill counts as met). Accepting stores the rule
  in `requisitions.requirement_rules`; the pool ranking's judge reads it (in
  the prompt and enforced on its answer), the rule set is part of the result
  stamp so the role is re-judged, and a re-rank is queued for approved roles.
  The pipeline's application scorer does not read the rules.
- _CV-reading fixes_: accepting watches the field. A result's CV-read
  confidence drops to 0.6 with the reason only where the role uses the field
  (location: a role with a place that is not remote; years of experience: a
  minimum or an experience weight; education and current employer: their
  score part's weight; skills: always) and only for candidates no reviewer has
  settled (answered "correct", or corrected to what the record now holds).
  For years of experience and location only, accepting also writes each
  reviewer's latest correction to the candidate when the record still holds
  the value the reviewer saw (audited `candidate.field_corrected`; a later
  edit is never overwritten).
- _Weight changes_: from 50 answers the proposal moves each leaning part 5
  points and rebalances the rest (custom dimensions untouched). The
  adverse-impact check (`src/lib/match-fairness.ts`) runs on the role's
  latest scored candidates (20 or more): the top min(25, n/2) under the current
  and proposed weights, by group — intake source, CV language, country, and
  experience band, the attributes the product holds (no protected attributes
  are stored, as in `selectionParity`). It fails when a group of 5+ falls below
  four-fifths of the best group's selection rate or loses more than 20% of its
  selections. Passing unlocks the proposal; accepting re-runs the check on
  today's candidates and saves through `saveRequisitionWeightsCore` (audited,
  HR head or CBO on approved roles).

**Regression set:** each corrected, weighted answer becomes a case in that
organisation's own evaluation set, stored in the database and never committed
(it describes a tenant's pool, like the recall baseline).
As built: approving a batch copies its kept, counted disputes into
`match_eval_cases` (whether or not training consent is on — it is the
organisation's own check). The nightly sweep rebuilds each case's question from
today's stored result (no AI) and counts the cases the system now gets right
(`match_eval_regressions`), shown on Matching quality as **Regression set and
reviewers**.

## 10. Training data

Reviews are the organisation's own product data for checking its matching.
They are **saved without training consent** (decision 1). Nothing reaches
`training_feedback` until its genuineness has been checked and an admin has
approved it:

1. **Check, on the organisation's cadence.** A cron job
   (`src/server/match-eval/batches.server.ts`, inside `withOrg`, behind
   `cron-auth`) runs per organisation on `review_check_cadence`: `dynamic` (100
   new answers or 7 days), `weekly` or `fortnightly`. It gathers the period's
   answers into a `match_review_batches` row and computes the §8 checks:
   - weights;
   - low-effort share;
   - agreement between reviewers;
   - answers that contradict cited evidence;
   - answers later contradicted by outcomes;
   - per-reviewer outliers.

   It then marks the batch `ready`.

2. **An admin decides.** The HR head or owner sees the batch on the Matching
   quality page (stats, flagged answers, a random sample to spot-read). They can
   exclude answers, then approve or reject. This is audited
   (`match_review_batch.approve` / `.reject`).
3. **Release, only if consented.** On approval, and only when
   `training_settings.enabled` is on, every answer that is kept with weight > 0
   is copied with `captureFeedback`:
   - `source: "match_review"`;
   - `label` = the answer;
   - `rating` = the weight × 100;
   - `original` = `ai_value`;
   - `corrected` = `corrected_value`;
   - `inferenceId` from
     `latestInferenceFor({features: ["candidate_score"] | ["profile_match"], ...})`.

   `released_at` is set. Without consent, the batch is approved for in-product
   use (proposals, confidence) and nothing is copied.

**As built (phase 4):** cadence `training_settings.review_check_cadence`
(owner-set, audited; default weekly). Batch checks: answers, counted, not
counted (weight 0), rushed (weight ½), dispute rate, two reviewers on the same
question, and unusual reviewers (10+ answers, dispute rate 0.35 or more from the
median reviewer, only with three or more reviewers to compare). Flagged =
rushed answers and answers from unusual reviewers; the admin also reads a
random sample of ten. Contradictions (migration 0151): an answer that says a requirement is missing
when the AI rated it met or partial citing this candidate's own CV line is
saved with weight 0, flagged in the batch, and counts only when the admin
upholds it (audited). Reviewer weights (`match_reviewer_weights`, nightly):
clamp(κ, 0.3, 1) from 20 shared questions, times a factor from 10+ hiring
outcomes (0.4 + 0.6 × agreement), multiplied into every measure, proposal,
calibration and release rating. Answers saved before 0150 get a confidence
rebuilt from the same unchanged result (`confidence_kind = 'reconstructed'`),
so calibration can start on existing reviews. "Check now" builds a batch immediately (audited).

4. **Until approved, answers still count in the product.** Confidence, the
   workbench and fix proposals use them with their §8 weights. Only training
   waits for the check.

`shortlist_decision` gains the same `inferenceId` link and moves under the same
batch release. Its direct `captureFeedback` call in `shortlist.server.ts` is
replaced by a review row.

## 11. Phases

| Phase                    | Scope                                                                                                                                                                                     | Rough size |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| **1. Capture**           | Tables (§4.1), fixed answers, `ReviewSheet`, thumbs on both pages, "Missing someone?", override and shortlist recorded as reviews. No training copies yet                                 | ~1.5 weeks |
| **2. Confidence v1**     | Parse checks at intake (+ backfill script), scoring and retrieval confidence at score time, badges on rows, ordering in the sheet                                                         | ~1.5 weeks |
| **3. Workbench**         | Sampling, priority and re-ranking, probe (`match_eval_probe`, `probe_budget` setting), overview / review / report screens, stop rule, overlap                                             | ~2 weeks   |
| **4. Fixes and release** | Proposals job, Glossary / requirement / weight paths, adverse-impact check, per-org regression set; review batches on the cadence setting, admin approval, release to `training_feedback` | ~1.5 weeks |
| **5. Calibration**       | Isotonic calibration per org, outcome linking, a "Matching quality" trend for the HR head                                                                                                 | later      |

Each phase ships on its own; phase 1 is useful alone.

## 12. Tests

- **Unit:** the answer validators, `buildReviewForm` for both scorers (weight-0
  parts hidden, custom parts shown), confidence functions (fixtures per check),
  priority and the stop rule, the validity weights, and the proposal
  thresholds.
- **Database** (`scripts/*.test.ts`): cross-organisation refusal for every new
  function, cited claim from another candidate refused, cascade on candidate
  erasure; reviews saved with consent off; no `training_feedback` row before a batch is approved, none at all with consent off, and excluded or weight-0 answers never copied; cadence and probe-budget changes owner-only and audited; thumbs hidden for hiring managers.
- **CI gates already in place:** RLS coverage, `rls:gen` freshness, capability
  completeness, system-scope allow-list (no new `withSystem`).
- **Browser:** thumbs, sheet and workbench flows on the dev server.

## 13. Invariants checklist (AGENTS.md)

- `requireOrg` / `requireCapability`, with `eq(orgId)` on every query; RLS
  migration for the five new tables.
- `assertRequisitionInOrg` on client-supplied `requisitionId`.
- The probe goes through `aiJson` with feature `match_eval_probe`; untrusted CV
  text only through `untrusted(...)`; no token estimates.
- No model or vendor names in wire returns (`snapshot` strips `model`).
- Accepting a fix → `writeAudit`.
- New server functions sit behind the existing server-fn rate limiter; no new
  public routes.
- Docs in the same change: `README.md`, `roadmap.md`, `SECURITY.md` (new
  tables, the AI feature), `docs/agentic-plan.md` §14 (the new feedback
  source), and the user manual in `src/lib/user-manual.ts` (thumbs and
  workbench).

## 14. Decisions (settled 2026-12-21)

1. **Consent.** Reviews are saved without training consent. Copies to
   `training_feedback` follow consent and, in addition, are released only after
   a genuineness check and admin approval, run on a cadence the organisation
   sets (`dynamic`, `weekly` or `fortnightly`) (§10).
2. **Access.** The workbench uses the existing `matching.shortlist` capability;
   no new capability.
3. **Probe budget.** 20 CVs per run by default; owners can change it (0–100)
   (§7.3).
4. **Hiring managers.** Not shown the thumbs; their answers are not collected
   (§7.1).
