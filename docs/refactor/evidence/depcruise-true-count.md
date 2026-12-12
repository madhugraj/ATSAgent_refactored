# depcruise true count (ruling 20), 2026-12-09, Dev 1

**Measured at:** `main` 84f57d3 (after #96) with the widened check (`tools/depcruise-check.mjs`):
it scans `apps/web/src` and `packages/*/src`, resolves `@ats/*` through each package's
`exports`, and the rule paths match the real module names.

## Why the old count was wrong

The old check ran from `apps/web` over `src` only. Three faults hid code from it:

1. **`@ats/*` never resolved.** depcruise ignored the package `exports` maps, so every edge
   into a package was `couldNotResolve` and invisible to every rule, `no-cycles` included.
   The moment a file moved into a package, its edges left the graph.
2. **The rule paths never matched.** Run from `apps/web`, modules are named `src/…` and
   `../../packages/…`. The rules expected `^packages/…` and `^apps/web/src/…`, so no layer,
   L3-order, `/shared` or web-UI rule could ever fire.
3. **`layers-no-upward-imports` did not encode layers.** It flagged every
   package→package import. It was harmless only because of fault 2. It is now one rule per
   layer, plus `packages-never-import-the-app`, plus one L3-chain rule per package.

Scanning `src` alone with resolution fixed gives the same 408, because resolution follows
the imports into the packages. `packages/` stays in the scan so package files no app path
reaches are still checked.

**The 113 → 79 drop was blindness, not progress.** Measured the true way:

| Tree                                     | no-cycles | rules (non-cycle) | total |
| ---------------------------------------- | --------- | ----------------- | ----- |
| `656aff9` (main just before #96)         | 398       | 8                 | 406   |
| `84f57d3` (after #96, the pipeline move) | 400       | 8                 | 408   |

The @ats/pipeline move was **+2 cycles** in truth, not −34.

## Totals at 84f57d3: 408 warnings, 0 errors

| Rule                            | Count |
| ------------------------------- | ----- |
| `no-cycles`                     | 400   |
| `packages-never-import-the-app` | 6     |
| `layers-no-upward-imports-L0`   | 2     |
| all other rules                 | 0     |

There is **no package-level cycle**: the package→package graph, excluding the app and
tests, has no strongly connected component.

## Every rule violation, with owner and fixing phase

Ruling 20: the package-boundary breaks are fixed **before** Phase 6 moves build on them.

| #   | Rule / edge                                                                                                                | Cycles it closes | Owner | Fix                                                                                                                                       | Phase                         |
| --- | -------------------------------------------------------------------------------------------------------------------------- | ---------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| V1  | L0→L1 `observability/src/server/alerts.server.ts:19` → `@ats/audit/server` (`writeAudit`)                                  | 0                | Dev 1 | Audit writer injected (a `setAuditWriter` registered in boot, like `setAgentAlertMailer`), or move the alert/SLO engines to an L1 package | **before Phase 6**            |
| V2  | L0→L1 `observability/src/server/slo.server.ts:24` → `@ats/audit/server` (`writeAudit`)                                     | 0                | Dev 1 | Same fix as V1, in the same PR                                                                                                            | **before Phase 6**            |
| V3  | pkg→app `org/src/server/org-context.server.ts:152` → `src/lib/labour-policy.server.ts`                                     | **346**          | Dev 2 | Kernel port (labour-policy brief) registered by the app, then by `@ats/offers`                                                            | **before Phase 6** (first PR) |
| V4  | pkg→app `ai/src/server/redteam/check.server.ts:138` → `src/lib/screening.server.ts`                                        | **273**          | Dev 2 | Kernel port (screening prompt for the red-team check), or move the check out of `@ats/ai` into matching                                   | **before Phase 6** (first PR) |
| V5  | pkg→app `candidates/src/server/capture.server.ts:381` → `src/lib/autoscore.server.ts`                                      | 10               | Dev 2 | Kernel event `candidate.captured`, handled by matching (candidates may not import matching: L3 chain)                                     | Phase 6 matching move         |
| V6  | pkg→app `candidates/src/server/capture.server.ts:283` → `src/lib/verification.server.ts`                                   | 2                | Dev 2 | Same event as V5                                                                                                                          | Phase 6 matching move         |
| V7  | pkg→app `integrations/src/server/meeting-transcripts.server.ts:29` → `src/lib/vtt.ts` (and `:27` `meeting-ref`, type-only) | 0                | Dev 2 | `vtt` and `meeting-ref` are pure: move them to `@ats/std/shared` (L2 integrations may not import L3 interviews)                           | Phase 6 interviews move       |
| V8  | pkg→app `observability/src/server/alerts.server.ts:349` → `src/lib/agents.catalog.ts`                                      | 0                | Dev 1 | Boot-registered agent label resolver (Phase 7 runbook)                                                                                    | Phase 7 (agents)              |

V3 and V4 sit on 358 of the 400 cycles (a cycle can use more than one edge). Fixing those
two drops the count by about that much, so they come first.

The alias ratchet (`scripts/alias-ratchet.test.ts`, ruling 21) counts the same upward set
by text and now sees two more type-only lines in `packages/db/src/server/schema.ts`. They
came with sync 60c03b7 and were hidden by the old whole-file exemption:

| #   | Line                                                                                        | Owner                                      | Fix                                                         | Phase                    |
| --- | ------------------------------------------------------------------------------------------- | ------------------------------------------ | ----------------------------------------------------------- | ------------------------ |
| A1  | `schema.ts:2303` `$type<import(".../apps/web/src/lib/thesaurus-confidence").CheckSignals>`  | Dev 2 (matching owns the thesaurus tables) | Move `CheckSignals` to `packages/db/src/server/json-types/` | before Phase 6 (with V4) |
| A2  | `schema.ts:5784` `$type<import(".../apps/web/src/lib/jd-requirements").RequirementProfile>` | Dev 2 (requisitions)                       | Move `RequirementProfile` to `json-types/`                  | before Phase 6           |

**V1/V2 resolved by ruling 25:** `@ats/audit` is L0 (it imports only `@ats/db`), so the edge is legal. WARN_MAX 408 → 406.

Ratchet cap: 7 → **9**, the true count. It drops by 1 per fix: V3–V8 and A1–A2 (the
`meeting-ref` line counts with V7). That gives 0 by Phase 8.

## The 45 cycles that use no upward edge

**3 inside one package**: fix with direct module imports instead of the package's own
`index.ts` barrel.

| Cycle                                                                                  | Owner           | Phase          |
| -------------------------------------------------------------------------------------- | --------------- | -------------- |
| `ai/src/server/index.ts` → `redteam/check.server.ts` → `index.ts`                      | Dev 2 (with V4) | before Phase 6 |
| `comms/src/server/email-outbox.server.ts` → `index.ts` → `email-outbox.server.ts`      | Dev 1           | before Phase 6 |
| `requisitions/src/server/requisitions.server.ts` → `scoring-template.server.ts` → back | Dev 2           | before Phase 6 |

**42 app-only** (the Phase 6/7 runbooks already plan each one; grouped by the module
depcruise reports first):

| Area                                                                                                               | Cycles | Dies in                                                         |
| ------------------------------------------------------------------------------------------------------------------ | ------ | --------------------------------------------------------------- |
| `server/agents/*`, `agent-port.server`                                                                             | 19     | Phase 6 G1/G2 ports, then the Phase 7 agents move (runbook §3d) |
| `server/voice/*`                                                                                                   | 8      | Phase 6 slot-offers ↔ voice break, then Phase 7 voice           |
| interviews (`interview-confirmations`, `interviewer-brief`, `interviews.functions`, `slot-offers`, `server/panel`) | 9      | Phase 6 interviews (G1)                                         |
| offers (`labour-policy`, `offer-check`, `offer-letter-pdf`)                                                        | 3      | Phase 6 offers (G2)                                             |
| `server/candidates/*`, `server/insights.server`                                                                    | 3      | Phase 7 (workspace / analytics)                                 |

## Projection

46 of today's 400 cycles use neither V3 nor V4. After V1–V4 and the 3 package-internal fixes
(all before Phase 6), that leaves about 43 cycles plus the 4 remaining rule hits (V5–V8),
so about 47 warnings. depcruise reports one representative cycle per module, so a fix can
surface a cycle that was hidden behind another; the real number has to be measured. WARN_MAX
follows each measured drop, as before.

## Sync 0d8455a (2026-12-11): +6 app-internal cycles from live code, WARN_MAX 45 → 51

Approved by the reviewer on these conditions: each cycle comes verbatim from live `dev/combined` (the sync does not refactor), and none goes through a package's own barrel or an upward package import. All six are `apps/web/src` ↔ `apps/web/src`, and no `packages/` module appears in any of them.

| New cycle (first module depcruise reports)                                                                                                                          | Live origin (0d8455a)                                        | Owner | Dies in                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ----- | ---------------------------------------------------------------------------------------- |
| `lib/integrations.server` ↔ `lib/m365-mailbox.server`                                                                                                               | M365 careers mailbox (#227): test-connection ↔ secrets store | Dev 1 | comms home for m365-mailbox (ruling 26) through the org credential store, after cut-over |
| `lib/interviews.functions` → `lib/round-negotiation.server` → `lib/interview-reminders.server` → back                                                               | round negotiation                                            | Dev 1 | interviews move (deferred until after cut-over)                                          |
| `lib/interview-confirmations.server` → `lib/slot-offers.server` → back                                                                                              | round guards (REQ-2026-003)                                  | Dev 1 | interviews move                                                                          |
| `lib/interviews.functions` ↔ `server/panel/review.server` / `lib/slot-offers.server`; `interviewer-brief` → `panelist-links` → `interviews.functions`               | round guards and negotiation                                 | Dev 1 | interviews move (cores split, #132, then the package)                                    |
| `lib/interview-reminders.server` (via `interviews.functions` → `round-negotiation`)                                                                                 | round follow-ups                                             | Dev 1 | interviews move                                                                          |
| `server/agents/orchestrator.server` → `lib/round-negotiation-drive.server` → `server/voice/scheduling-request` → `confirm-calls` → `server/desk/desk.server` → back | the orchestrator drives round negotiation                    | Dev 1 | Phase 7 agents move (orchestrator calls interviews through a port)                       |
