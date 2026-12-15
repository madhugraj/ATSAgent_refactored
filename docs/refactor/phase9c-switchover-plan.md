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

## 2. Day-one rules for Dev 4

These hold from the first day, with no exceptions:

1. **No production access.** No cluster credentials, no production secrets, no production database and no
   production dump. Nothing Dev 4 builds is deployed until about 2 days after a clean cut-over.
2. **Pull requests go through the merge turns, never self-merged.** Merges follow team brief Part F: only after the
   reviewer's file records a verdict, and with CI green on the head commit.
   **The repository is public**, so commits, branch names and PR text carry **no project IDs, cluster names,
   namespace names, bucket names, image registry paths or email addresses**. Refer to infrastructure by its role
   ("the production namespace", "the backup bucket").

Every other team rule applies as written: one owner per package, never edit another developer's package, shared
files (`turbo.json`, root `package.json`, `ci.yml`, `tools/depcruise.cjs`, `bun.lock`) belong to Dev 1, and nobody
reviews their own work.

## 3. Who owns what

The split keeps Dev 4 on Python code and local tooling, and keeps Dev 3 on everything that touches the
chart, the TypeScript callers, production data and the deploy. The product owner decided on 2026-12-14 that Claude
agent sessions build Dev 2's and Dev 3's code pieces (D, E, F) as draft PRs; the people who own those packages
review them, and nothing merges outside the merge turns.

| #   | Workstream                                                         | Owner                                                    | Files                                                              | Can start                    |
| --- | ------------------------------------------------------------------ | -------------------------------------------------------- | ------------------------------------------------------------------ | ---------------------------- |
| A   | Read-in and local setup                                            | Dev 4                                                    | none (reading only)                                                | now                          |
| B   | Service readiness: close the known gaps in the three services      | Dev 4                                                    | `services/parser`, `services/matching-ml`, `services/analytics-ml` | now                          |
| C   | Parity harness: replay captured requests, report diff rates        | Dev 4                                                    | new files under `scripts/parity/` (proposed path)                  | now, on synthetic data       |
| D   | Helm chart: three services with the `off` / `shadow` / `on` switch | Claude, in Dev 3's role: draft PR #164                   | `infra/helm/ats-agent/**`, chart render tests, two docs            | built, in review             |
| E   | TypeScript callers: `serviceFetch` and the `on` path with fallback | Claude, in Dev 3's role: draft PR #165                   | `packages/security`, parser and matching callers and hooks         | built, in review             |
| F   | Analytics shadow caller                                            | Claude, in Dev 2's role: draft PR #166 (stacked on #165) | analytics call sites, contract, `services/analytics-ml`            | built, in review             |
| G   | Parity run on a production copy                                    | Dev 3, with the product owner                            | local only, nothing committed but counts                           | after cut-over               |
| H   | Gate 9 review and the switch decision, per service                 | reviewer + product owner                                 | `reviews/phase-9c-<service>-review.md`                             | after G                      |
| I   | The one deploy, every approved service in `shadow`                 | Dev 3, with the product owner                            | none (runs `deploy-helm.sh`)                                       | ~2 clean days after cut-over |
| J   | Turning each service `on` after its production shadow period       | Dev 3, with reviewer + product owner                     | `values-prod.yaml` override only                                   | per service, after I         |

**Where the two could overlap, and the rule for each:**

- **The parity harness (C) vs the production-copy run (G).** Dev 4 writes and tests the harness on
  synthetic and fixture data only. Dev 3 runs that same harness on the production copy. Dev 4 never
  holds production data (rule 1), and Dev 3 doesn't edit the harness; changes go back to Dev 4 as a
  request.
- **The analytics caller (F) vs Dev 2's code.** PR #166 touches only the three call sites and their tests, the
  contract and `services/analytics-ml`. There is no `packages/analytics` yet: the computations live in
  `@ats/matching` and `apps/web`, so Dev 2 reviews it as their owner.
- **Chart (D) vs service code (B).** Dev 4 never edits `infra/helm/**`. If a service needs a new env
  var, port or probe, Dev 4 asks for it in their PR description and the chart owner adds it.
- **Callers (E) vs service contracts (B).** A contract change starts in the zod schema and is regenerated
  (`bun tools/contracts/generate.mjs`). Whoever changes a contract tells the other owner in the PR, and both sides'
  contract tests must pass in that PR.

## 4. The work, step by step

### A. Read-in and local setup (Dev 4, now)

1. Read the documents in the "Read with" line above, in that order.
2. Get a clean local setup with its **own** `bun install` (a shared `node_modules` symlink loads the wrong
   `@ats/*` packages; see the 9a hardening note in `phase-log.md`).
3. For each service: `uv sync`, `uv run pytest -q`, `uv run ruff check app tests`, `uv run mypy app`, and from the
   repo root `bun tools/contracts/generate.mjs --check`. All green, as CI's `python-services` job runs them.
4. Run `bun scripts/parser-parity-corpus.mjs` and reproduce the 200/200 result.
5. Run `bun test scripts/parser-shadow.test.ts scripts/matching-shadow.test.ts`.
6. Note anything that doesn't reproduce in a handoff note (template E2), not in a fix.

### B. Service readiness (Dev 4)

1. **Parser:** the parity gap vs pdf.js noted in `services/parser/app/extraction.py` and the README
   (`painted_background` is judged per page, where pdf.js judges it at each text operation). Either close it, or add
   fixtures that size it on real-shaped documents, as the file's own note expects. Keep "auth fails closed even with no token" as it is.
2. **matching-ml:** a fixture set that runs `eval:matching` cases through the service and reports per-score deltas
   and rank agreement against the proposed pass mark in §5a.
3. **analytics-ml:** "same numbers as TypeScript on a fixed snapshot" (plan §9). A fixture snapshot and a test that
   compares the three computations (selection parity, pool coverage, demand outlook) with the TypeScript output.
4. **Docs:** `services/matching-ml/README.md` still carries the template's text; rewrite it for the service.
5. No service gains database access, AI provider keys, disk writes or network egress (plan §9 rules 1, 4, 7).
6. **Request identity (plan §9 rule 3):** every endpoint of all three services requires `x-org-id` and
   `x-request-id`, returns a generic 400 when either is missing, and puts both in every log line. Today parser and
   analytics-ml carry neither, and matching-ml only logs `orgId` when the payload happens to include it. Add the headers
   to the contracts so the drift check covers them; the TypeScript callers (E, F) send them.
7. **Parser timeout ends the work:** `/parse` currently returns 504 at `PARSE_LIMIT_MS` while the extraction thread
   keeps running. Run extraction in a child process (per request or a small bounded pool), terminate it at the limit,
   and cap concurrent parses with a 503 above the cap. Add a test with a deliberately slow document that proves the
   work stops.
8. **Malformed `content-length`** on `/parse` returns 400, not an unhandled 500. Add a test for it.

### C. Parity harness (Dev 4)

One script per service, or one script with a `--service` flag, that:

- takes requests captured from the app's shadow clients and feeds them to the service in-process (FastAPI
  `TestClient`, as `cutover-test-plan.md` §B item 6 does), with **no network and no listening port**;
- compares the result with the TypeScript result for the same request;
- prints **counts, rates and numeric deltas only**: never document text, names, file names, scores tied to a
  person, or a hash of any of them (plan rule 7; the shadow callers follow the same rule);
- exits non-zero when a service misses its pass mark (§5).

Dev 4 proves it on the synthetic parser corpus and on fixture data for the other two.

### D. Helm chart (Claude in Dev 3's role, draft PR #164)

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
8. **Old manifests stay.** `apps/web/infra/gke/35-parser-shadow.yaml` and the matching step in
   `.github/workflows/deploy-gke.yml` target the legacy deploy path. The product owner decided on 2026-12-14 to
   leave them as they are.
9. Gate 9's doc rule: `apps/web/SECURITY.md` and `apps/web/DEPLOYMENT-GCP.md` are updated **in the same PR**.

### E. TypeScript callers: the `on` path (Claude in Dev 3's role, draft PR #165)

1. Read the mode from deployment config: `<SERVICE>_SHADOW_URL` plus `<SERVICE>_SERVICE_MODE` (`shadow` or `on`), set
   by the chart. No URL means off.
2. **Calls go through safeFetch's rules** (decided 2026-12-14). safeFetch refuses private addresses, and the
   services live on the private cluster network, so PR #165 adds `serviceFetch` beside it in `packages/security`:
   every safeFetch guard stays, and private addresses are allowed only for the exact origins configured in the
   three `*_SHADOW_URL` variables, never for anything from a request. `packages/security` is Dev 1's package, so
   Dev 1 and the reviewer approve that part.
3. In `on`: serve the Python result, keep computing the TypeScript result, and **fall back to TypeScript** on an
   error, a timeout or a contract validation failure. Log the diff exactly as shadow mode does (numbers only).
4. The TypeScript path stays for **one release after the switch** (plan §9). Removing it is a separate PR after
   that release.
5. For matching: Python returns **scores only**. Gates, shortlists and stage decisions stay in TypeScript
   (plan §9, services table).
6. Tests: `off` = no call; `shadow` = TypeScript served; `on` = Python served; `on` with the service down =
   TypeScript served, and the fallback is logged.

### F. Analytics shadow caller (Claude in Dev 2's role, draft PR #166)

`analytics-ml` had a service and fixtures (#68) but no caller in the app; its PR said the hooks would follow after
review. PR #166 adds the callers. The three computations sit in code Dev 2 owns (`@ats/matching` and `apps/web`;
there is no separate analytics package yet), so Dev 2 reviews it.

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

1. About 2 clean days after cut-over, in working hours, and **only after the database role switch that follows
   cut-over is done** (decided 2026-12-14), so only one production change is in flight at a time.
2. Through `scripts/deploy-helm.sh`: guards, build (now including the service images), boot proofs, `helm diff`,
   operator confirmation, `helm upgrade --atomic`. No database migration is expected; if one is, the migrate Job
   stays manual (Phase 8 decision 4).
3. Every service approved in H goes to **`shadow`**; the rest stay `off`. No service goes straight to `on`.
   (Superseded 2026-12-15 by decision 11: all three go straight to `on`.)
4. **Rollback:** set the service back to `shadow` or `off` and upgrade again; the TypeScript path is still there.
   `--atomic` covers a failed rollout, and `helm rollback` covers a bad one.
5. After the deploy: watch each service's diff logs (numbers only) for the shadow period.

### J. Turning each service `on` (Dev 3, with the reviewer and product owner)

1. Per service, once its production shadow diffs meet the same pass mark as §5 over **one week** in production
   (decided 2026-12-14).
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

1. **Now, before cut-over:** A, then B and C (Dev 4). D, E and F are built as draft PRs #164 to #166 and wait for review. Everything stays local or in PRs; nothing is deployed.
2. **Right after cut-over:** the product owner takes a new, complete production dump (G.2).
3. **About 1 to 2 days after cut-over:** G, the parity run on the production copy (Dev 3), using the harness from C.
4. **Then, per service:** H, the Gate 9 review and the go-ahead for `shadow`.
5. **About 2 clean days after cut-over, and after the database role switch:** I, the one deploy, with every
   approved service in `shadow`.
6. **After a week in `shadow` per service:** J, that service goes `on`.

## 8. What this plan does NOT do

- No change to production, `values-prod.yaml`, secrets or the database before the deploy in I.
- No `voice` service.
- No change to who owns the TypeScript packages; the owners review the PRs that touch them.
- No auto-migration and no deploy from CI.

## 9. Decisions and open questions

**Decided by the product owner, 2026-12-14:**

1. **The one deploy runs `shadow` first.** Each approved service goes to `shadow`; `on` follows per service (J).
2. **The analytics caller moves from Dev 2** (F). Built by Claude in Dev 2's role (decision 5); Dev 2 reviews.
3. **The matching tolerance follows the usual standard.** The concrete numbers in §5a are a proposal for the
   reviewer to confirm in H.
4. **Each service runs one week in `shadow` in production before it can go `on`** (J), so the shadow
   period covers a full weekly cycle, weekends and scheduled jobs included.

5. **Claude agent sessions build Dev 2's and Dev 3's code pieces** (D, E, F) as draft PRs, reviewed by the package
   owners and merged only in the merge turns.
6. **The one deploy waits for the database role switch** after cut-over (I.1).
7. **The legacy parser-shadow manifest and deploy step stay as they are** (D.8).
8. **The app calls the services through safeFetch's rules**, via `serviceFetch` (E.2), not a raw `fetch`.
9. **Plan §9 is updated to match this plan** in the same PR as this document.

10. **The new developer is Dev 4.** The team brief lists Dev 4 with `services/parser`, `services/matching-ml`,
    `services/analytics-ml` and `scripts/parity/` for Phase 9c (A, B, C).

**Decided by the product owner, 2026-12-15:**

11. **Every service goes straight to `on` in the one deploy.** The week in `shadow` (decision 4, J.1) and the
    production-copy parity run (G) are skipped by the product owner's choice. This supersedes decision 1, I.3 and
    J.1 to J.3. The pass marks in §5 were met only on the local and CI fixtures, not on production data.
    Rollback stays as I.4: set a service to `off` (or `shadow`) and upgrade again; the TypeScript path is still
    there and every `on` call falls back to it on any error.
12. **Dev 1, Dev 2 and the reviewer were out of usage**, so at the product owner's request Claude took their
    review role for #161 to #171 and merged them (`reviews/phase-9c-review.md`). The same agent built most of
    these PRs, so that review is not independent.

Nothing is still open.
