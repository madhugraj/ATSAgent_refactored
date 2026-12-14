# Phase 9c: switching the Python services over (PLAN, for review)

**Status:** plan only. Nothing here touches production. **Written:** 2026-12-14.
**Covers:** `parser`, `matching-ml` and `analytics-ml`. `voice` stays out of scope (it was optional in plan §9 and
has no service yet).
**Read with:** plan §"Phase 9: Python services" (the rules, shadow mode and Gate 9), team brief §"Phase 9" and its
team rules, the three service READMEs, the Phase 9 row and 9a notes in `phase-log.md`, `reviews/phase-9a-review.md`,
`reviews/phase-4a-9a-8prep-review.md`, `evidence/parser-parity-report.md`, `phase8-helm-deploy-plan.md` and
`cutover-test-plan.md` §0.

## 1. What was agreed

After a clean cut-over, the switch-over is three steps:

1. **Chart:** the three services go into the Helm chart (`infra/helm/ats-agent`), each with an
   `off` / `shadow` / `on` switch.
2. **Local parity on a production copy:** each service is compared with the TypeScript path on real data, locally,
   under the production-data rules of `cutover-test-plan.md` §0.
3. **One deploy:** a single `helm upgrade` through `scripts/deploy-helm.sh` that puts each approved service in
   **`shadow`** (decided 2026-12-14). Turning a service `on` comes later, as a values-only upgrade once its
   production shadow diffs are clean (J).

Python stays **services beside the app**, not a backend rewrite. TypeScript keeps auth, tenancy, the database, the
lifecycle cores, agent governance and the AI gateway (plan §9).

**Timing.** Nothing in this plan is deployed until about **2 clean days after cut-over** (cut-over runsheet, "After
cut-over"). Steps 1 and 2 can be built and tested locally before then.

## 2. Day-one rules for the new developer

These hold from the first day, with no exceptions:

1. **No production access.** No cluster credentials, no production secrets, no production database and no
   production dump. Nothing the new developer builds is deployed until about 2 days after a clean cut-over.
2. **Pull requests go through the merge turns, never self-merged.** Merges follow team brief Part F: only after the
   reviewer's file records a verdict, and with CI green on the head commit.
   **The repository is public**, so commits, branch names and PR text carry **no project IDs, cluster names,
   namespace names, bucket names, image registry paths or email addresses**. Refer to infrastructure by its role
   ("the production namespace", "the backup bucket").

Every other team rule applies as written: one owner per package, never edit another developer's package, shared
files (`turbo.json`, root `package.json`, `ci.yml`, `tools/depcruise.cjs`, `bun.lock`) belong to Dev 1, and nobody
reviews their own work.

## 3. Who owns what

The split keeps the new developer on Python code and local tooling, and keeps Dev 3 on everything that touches the
chart, the TypeScript callers, production data and the deploy. Where a cell says **proposed**, it needs the product
owner's confirmation (§9).

| #   | Workstream                                                         | Owner                                | Files                                                                            | Can start                    |
| --- | ------------------------------------------------------------------ | ------------------------------------ | -------------------------------------------------------------------------------- | ---------------------------- |
| A   | Read-in and local setup                                            | New developer                        | none (reading only)                                                              | now                          |
| B   | Service readiness: close the known gaps in the three services      | New developer                        | `services/parser`, `services/matching-ml`, `services/analytics-ml`               | now                          |
| C   | Parity harness: replay captured requests, report diff rates        | New developer                        | new files under `scripts/parity/` (proposed path)                                | now, on synthetic data       |
| D   | Helm chart: three services with the `off` / `shadow` / `on` switch | Dev 3                                | `infra/helm/ats-agent/**`                                                        | now                          |
| E   | TypeScript callers: the `on` path with a TypeScript fallback       | Dev 3 (**proposed**)                 | `apps/web/src/server/parser/shadow.ts`, `apps/web/src/server/matching/shadow.ts` | after D's values shape       |
| F   | Analytics shadow caller (none exists yet)                          | New developer, taken over from Dev 2 | the analytics package (Dev 2's) and `apps/web`                                   | after Dev 2's handover note  |
| G   | Parity run on a production copy                                    | Dev 3, with the product owner        | local only, nothing committed but counts                                         | after cut-over               |
| H   | Gate 9 review and the switch decision, per service                 | reviewer + product owner             | `reviews/phase-9c-<service>-review.md`                                           | after G                      |
| I   | The one deploy, every approved service in `shadow`                 | Dev 3, with the product owner        | none (runs `deploy-helm.sh`)                                                     | ~2 clean days after cut-over |
| J   | Turning each service `on` after its production shadow period       | Dev 3, with reviewer + product owner | `values-prod.yaml` override only                                                 | per service, after I         |

**Where the two could overlap, and the rule for each:**

- **The parity harness (C) vs the production-copy run (G).** The new developer writes and tests the harness on
  synthetic and fixture data only. Dev 3 runs that same harness on the production copy. The new developer never
  holds production data (rule 1), and Dev 3 doesn't edit the harness; changes go back to the new developer as a
  request.
- **The analytics caller (F) vs Dev 2's package.** The product owner moved this piece from Dev 2 to the new
  developer (2026-12-14). Dev 2 writes a short handover note (where the three computations live and which tests
  cover them) and reviews the PR as the package owner. The new developer touches only the caller and its tests in
  that package; anything else there stays Dev 2's.
- **Chart (D) vs service code (B).** The new developer never edits `infra/helm/**`. If a service needs a new env
  var, port or probe, the new developer asks for it in their PR description and Dev 3 adds it.
- **Callers (E) vs service contracts (B).** A contract change starts in the zod schema and is regenerated
  (`bun tools/contracts/generate.mjs`). Whoever changes a contract tells the other owner in the PR, and both sides'
  contract tests must pass in that PR.

## 4. The work, step by step

### A. Read-in and local setup (new developer, now)

1. Read the documents in the "Read with" line above, in that order.
2. Get a clean local setup with its **own** `bun install` (a shared `node_modules` symlink loads the wrong
   `@ats/*` packages; see the 9a hardening note in `phase-log.md`).
3. For each service: `uv sync`, `uv run pytest -q`, `uv run ruff check app tests`, `uv run mypy app`, and from the
   repo root `bun tools/contracts/generate.mjs --check`. All green, as CI's `python-services` job runs them.
4. Run `bun scripts/parser-parity-corpus.mjs` and reproduce the 200/200 result.
5. Run `bun test scripts/parser-shadow.test.ts scripts/matching-shadow.test.ts`.
6. Note anything that doesn't reproduce in a handoff note (template E2), not in a fix.

### B. Service readiness (new developer)

1. **Parser:** the parity gap vs pdf.js noted in `services/parser/app/extraction.py` and the README
   (`painted_background` is judged per page, where pdf.js judges it at each text operation). Either close it, or add
   fixtures that size it on real-shaped documents, as the file's own note expects. Keep "auth fails closed even with no token" as it is.
2. **matching-ml:** a fixture set that runs `eval:matching` cases through the service and reports per-score deltas
   and rank agreement against the proposed pass mark in §5a.
3. **analytics-ml:** "same numbers as TypeScript on a fixed snapshot" (plan §9). A fixture snapshot and a test that
   compares the three computations (selection parity, pool coverage, demand outlook) with the TypeScript output.
4. **Docs:** `services/matching-ml/README.md` still carries the template's text; rewrite it for the service.
5. No service gains database access, AI provider keys, disk writes or network egress (plan §9 rules 1, 4, 7).

### C. Parity harness (new developer)

One script per service, or one script with a `--service` flag, that:

- takes requests captured from the app's shadow clients and feeds them to the service in-process (FastAPI
  `TestClient`, as `cutover-test-plan.md` §B item 6 does), with **no network and no listening port**;
- compares the result with the TypeScript result for the same request;
- prints **counts, rates and numeric deltas only**: never document text, names, file names, scores tied to a
  person, or a hash of any of them (plan rule 7; the shadow callers follow the same rule);
- exits non-zero when a service misses its pass mark (§5).

The new developer proves it on the synthetic parser corpus and on fixture data for the other two.

### D. Helm chart (Dev 3)

One values block per service, all three defaulting to **`off`**:

| Mode     | What the chart renders                                                                                                                                 |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `off`    | nothing for that service; the app gets no URL for it, so its shadow call stays a no-op                                                                 |
| `shadow` | the service's Deployment, Service and NetworkPolicy; the app gets the service URL, keeps serving the TypeScript result and logs the diff               |
| `on`     | the same objects; the app also gets the switch to serve the Python result, falling back to TypeScript on any error or timeout, and still logs the diff |

Requirements:

1. **Names.** The chart already has a `parser` Deployment: that is the TypeScript parser worker. The Python
   services need names that can't be confused with it (for example `parser-py`, `matching-ml`, `analytics-ml`).
2. **Hardening** carried from `apps/web/infra/gke/35-parser-shadow.yaml` and the existing parser NetworkPolicy:
   ingress only from the app pods, **egress denied**, `automountServiceAccountToken: false`, non-root,
   `/healthz` readiness probe, CPU and memory limits, and the image pinned by digest (Phase 8 decision 1).
3. **Credentials.** Each service reads its own token from its own pre-created secret (the chart only references
   it, as it does for the parser worker today). No shared token. The TypeScript side reads each service's row of
   `service_tokens`. Creating the secrets is a product-owner step at deploy time.
4. **Not public.** The services get a ClusterIP Service and never a route on the gateway.
5. **The internal AI route at the gateway (9a review B1, still open in the chart).** The chart's HTTPRoute sends
   every path, `/api/internal/*` included, to the app. The app refuses any request that carries
   `X-Forwarded-For`, but the 9a review also asked for a deny at the public entry point. Add a rule that refuses
   `/api/internal/*` at the gateway, with a `helm template` test that proves it, **before any service is `on`**.
   (None of the three services calls the AI route today, so their allow-lists stay empty, which denies every
   feature.)
6. **Images.** The current build makes only the app image and its migrate image (Phase 8 plan, PR B). The three
   service images need their own build step and tags in the same flow, and a boot check (`/healthz`) before the
   upgrade, like the app's boot proof.
7. **Tests and CI.** `helm template` renders for each mode with `values.yaml` and `values-prod.yaml`; `off` renders
   no object for the service; `on` and `shadow` render the NetworkPolicy with empty egress. Add these to the Helm
   checks from Phase 8 PR E.
8. **Old manifests.** `apps/web/infra/gke/35-parser-shadow.yaml` and the matching step in
   `.github/workflows/deploy-gke.yml` target the legacy deploy path. Retire them once the chart carries the parser
   service (§9, open question 6).
9. Gate 9's doc rule: `apps/web/SECURITY.md` and `apps/web/DEPLOYMENT-GCP.md` are updated **in the same PR**.

### E. TypeScript callers: the `on` path (Dev 3, proposed)

1. Read the mode from deployment config, next to the existing `PARSER_SHADOW_URL` / `MATCHING_SHADOW_URL`.
2. In `on`: serve the Python result, keep computing the TypeScript result, and **fall back to TypeScript** on an
   error, a timeout or a contract validation failure. Log the diff exactly as shadow mode does (numbers only).
3. The TypeScript path stays for **one release after the switch** (plan §9). Removing it is a separate PR after
   that release.
4. For matching: Python returns **scores only**. Gates, shortlists and stage decisions stay in TypeScript
   (plan §9, services table).
5. Tests: `off` = no call; `shadow` = TypeScript served; `on` = Python served; `on` with the service down =
   TypeScript served, and the fallback is logged.

### F. Analytics shadow caller (new developer, taken over from Dev 2)

`analytics-ml` has a service and fixtures (#68) but no caller in the app; its PR said the hooks would follow after
review. It can't enter shadow until a caller exists. The caller sits in the analytics package, which is Dev 2's
(team brief, Dev 2 owns Phase 7 `analytics`). The product owner moved this piece to the new developer on
2026-12-14, with Dev 2's handover and review (§3).

1. One shadow call per computation (selection parity, pool coverage, demand outlook), after the TypeScript result,
   built the same way as the parser and matching callers: off without a URL, never blocks, never throws, its own
   `analytics-ml` service token, numbers-only diff logs.
2. Contract from zod, regenerated and drift-checked (plan §9 rule 5).
3. Tests as in E.5 for `off` and `shadow`. The `on` path for analytics is part of E and comes before J.

### G. Parity run on a production copy (Dev 3, with the product owner)

1. Follows **every** rule in `cutover-test-plan.md` §0: a complete dump read from the backup bucket (never pulled
   from the cluster), a temporary PG16 on a Unix socket only, the disk check, stubbed outbound and AI, and the
   copy deleted right after the run, with the deletion recorded.
2. The 2026-12-10 dump was found **truncated** (§0a), so this run needs a new, complete dump taken after cut-over.
   That is a product-owner step.
3. Capture the requests the app's shadow clients send while the existing flows run (as in §C of that plan), then
   run the harness (C) per service.
4. The report goes to `evidence/phase9c-parity-<service>.md` with **counts, rates and deltas only**.

### H. Gate 9 and the switch decision (reviewer + product owner)

Per service, Gate 9 as written in plan §9: `ruff`, `mypy --strict`, `pytest` and contract drift green; the parity
check met (§5); the TypeScript → service → stored-with-the-right-`orgId` integration test; the diff report
attached; the two docs updated. The reviewer writes `reviews/phase-9c-<service>-review.md`, and the product owner
and reviewer approve that service for `shadow` in the deploy.

Note: the 9b service PRs (#63, #67, #68) merged without a reviewer file in `reviews/`. The 9c review covers what
the 9b review would have.

### I. The one deploy (Dev 3, with the product owner)

1. About 2 clean days after cut-over, in working hours.
2. Through `scripts/deploy-helm.sh`: guards, build (now including the service images), boot proofs, `helm diff`,
   operator confirmation, `helm upgrade --atomic`. No database migration is expected; if one is, the migrate Job
   stays manual (Phase 8 decision 4).
3. Every service approved in H goes to **`shadow`**; the rest stay `off`. No service goes straight to `on`.
4. **Rollback:** set the service back to `shadow` or `off` and upgrade again; the TypeScript path is still there.
   `--atomic` covers a failed rollout, and `helm rollback` covers a bad one.
5. After the deploy: watch each service's diff logs (numbers only) for the shadow period.

### J. Turning each service `on` (Dev 3, with the reviewer and product owner)

1. Per service, once its production shadow diffs meet the same pass mark as §5 over the agreed shadow period
   (§9, open question 1).
2. The reviewer adds the production diff summary to that service's 9c review, and the product owner and reviewer
   approve the switch (plan §9: they approve per service).
3. A values-only `helm upgrade` sets that service to `on`. No new image.
4. Watch the fallback count. Any rise puts the service back to `shadow` with the same kind of upgrade.
5. The TypeScript path stays for one release after the switch (plan §9), then goes in its own PR.

## 5. Pass marks per service

| Service        | Pass mark                                                                                                           | Status                                                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `parser`       | The pytest replay of `hidden-text.test.ts` and `parser-sandbox.test.ts`, plus a field-level diff on a 200-CV corpus | Synthetic corpus: 200/200 exact (`evidence/parser-parity-report.md`). The **real** corpus run is still needed (G). |
| `matching-ml`  | `eval:matching` within an agreed tolerance                                                                          | **Proposed** in §5a, for the reviewer to confirm                                                                   |
| `analytics-ml` | Same numbers as TypeScript on a fixed snapshot                                                                      | Fixtures exist; no caller, no shadow data yet (F)                                                                  |

### 5a. Proposed matching tolerance (for the reviewer to confirm)

The product owner asked for the usual standard here (2026-12-14). There is no published industry standard for
matching-score parity between two implementations, so this follows the usual practice for porting deterministic
scoring code and checking it in shadow: compare each score directly, and separately check that the ranking, and
any decision taken from the scores, does not change.

Why it can be strict: `matching-ml` is the deterministic arithmetic half of the scorer. The AI-extracted inputs
come from TypeScript in the payload, and every score is a whole number from 0 to 100 after rounding with
JavaScript's `Math.round` rules (`services/matching-ml/app/career.py`, `js_round` and `clamp`). The only expected
source of difference is floating-point order landing on the other side of a `.5` before rounding, which moves a
score by exactly 1 point.

Proposed pass mark, over the `eval:matching` cases and the production-copy run (G):

| Check                           | Metric                                                                                   | Pass                                                               |
| ------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Score agreement, per score      | absolute difference, for `overall` and each of the 6 dimension scores                    | equal in **≥ 99%** of cases, and **never more than 1 point** apart |
| Ranking within each requisition | Spearman rank correlation of `overall` (requisitions with at least 10 scored candidates) | **≥ 0.99** for every requisition                                   |
| Decisions                       | the auto-shortlist threshold and the top 10 per requisition                              | **no candidate changes side**; same top 10                         |
| Scenarios                       | `eval:matching` with the Python scores                                                   | every scenario passes                                              |

Any 1-point difference is listed in the report by score name and count (no candidate data). A difference of 2
points or more fails the service, whatever the rate.

## 6. Earlier reviewer conditions that still apply

| From                    | Condition                                                                                                                | Where it lands           |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------ |
| 9a sign-off             | An **empty allow-list denies everything**; every token carries an explicit feature list                                  | D.5, all tokens          |
| 9a sign-off             | The `SERVICE_TOKENS` and `SERVICE_TOKEN_FEATURES` bootstrap vars are deleted after the first rotation                    | before the deploy (I)    |
| 9a review B1            | `/api/internal/*` is refused at the public entry point, and the route refuses requests with `X-Forwarded-For`            | D.5                      |
| 9a review A1 / sign-off | The ledger records which service made an AI call (migration 0095, in place)                                              | keep it; test it in H    |
| 9a review A3            | A warning at boot while the bootstrap token is set                                                                       | check in H               |
| 9b PRs                  | Per-service credentials, never a shared token                                                                            | D.3, E                   |
| 9b PRs                  | Diff logs carry numbers only: no text, file names or hashes                                                              | C, E, G                  |
| Phase 8 decision 1      | Images pinned by digest; hardened pods                                                                                   | D.2, D.6                 |
| Phase 8 decision 4      | Migrations stay a manual Job                                                                                             | I.2                      |
| Phase 8 prep (#16)      | An image boots from the image itself before it reaches production                                                        | D.6 (service images too) |
| Cut-over test plan §0   | Production-copy rules, deletion recorded                                                                                 | G                        |
| Release-plan review     | The product owner confirms the backup bucket's access, versioning and retention settings (the dump holds candidate data) | before G                 |

## 7. Order

1. **Now, before cut-over:** A, then B, C and F (new developer; F after Dev 2's handover). D, then E (Dev 3). Everything stays local or in PRs; nothing is deployed.
2. **Right after cut-over:** the product owner takes a new, complete production dump (G.2).
3. **About 1 to 2 days after cut-over:** G, the parity run on the production copy (Dev 3), using the harness from C.
4. **Then, per service:** H, the Gate 9 review and the go-ahead for `shadow`.
5. **About 2 clean days after cut-over:** I, the one deploy, with every approved service in `shadow`.
6. **After each service's production shadow period:** J, that service goes `on`.

## 8. What this plan does NOT do

- No change to production, `values-prod.yaml`, secrets or the database before the deploy in I.
- No `voice` service.
- No change to who owns the TypeScript packages, apart from the analytics caller moved to the new developer (F).
- No auto-migration and no deploy from CI.

## 9. Decisions and open questions

**Decided by the product owner, 2026-12-14:**

1. **The one deploy runs `shadow` first.** Each approved service goes to `shadow`; `on` follows per service (J).
2. **The analytics caller moves from Dev 2 to the new developer** (F), with Dev 2's handover and review.
3. **The matching tolerance follows the usual standard.** The concrete numbers in §5a are a proposal for the
   reviewer to confirm in H.

**Still open (need an answer before the step named):**

1. **How long is the production shadow period before `on`?** Needed before J. A full week of normal traffic would
   cover the weekly cycles (weekends, the scheduled jobs).
2. **Confirm the split in E.** This plan proposes that Dev 3 keeps the TypeScript callers, because Dev 3 wrote the
   shadow hooks. If the new developer should take them, Dev 3 hands over in a note, and the overlap rule changes.
3. **Ordering with the RLS role switch.** The cut-over runsheet also schedules the app's database role switch after
   cut-over, with at least a day of shadow detection first. Should the service deploy wait until that switch is
   done, so only one production change is in flight at a time?
4. **Plan §9 text is out of date.** It still says 9c happens "before Phase 10" and that each service runs on Cloud
   Run. The staffing table, the cut-over test plan and this plan say after cut-over, in the Helm chart. Who updates
   plan §9 to match?
5. **Raw `fetch` in the shadow callers.** Plan rule 2 says calls go through `safeFetch`; the callers use a raw
   `fetch` with a documented reason (the URL is deployment config, never user input). The reviewer should confirm
   this deviation in H.
6. **Retire the legacy parser-shadow manifest and deploy step (D.8)**, or keep them until the legacy namespace is
   retired?
7. **The new developer's team label.** The team brief names Dev 1 to Dev 3 only. Add the new developer and their
   ownership (`services/*`, `scripts/parity/` and the analytics caller) to the brief's team section?
