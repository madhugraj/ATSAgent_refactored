# Phase 10: production cut-over runbook (DRAFT, for review)

**Status:** draft. Nothing in this file has been run. **Written:** 2026-12-10, Dev 3.
**What it does:** moves production (Helm release `ats-agent`, namespace `ats-agent-prod`, cluster
`yavar-studio-cluster`, `www.scouts.yavar.ai`) from the live repo `ATSAgent` (`dev/combined`) to this repo.

Steps marked **🔒 PO** need the product owner's explicit approval, given for that step in that window.
An approval for one step does not cover the next one. Every other step is read-only or happens in this repo.

Sources: `phase8-helm-deploy-plan.md`, `evidence/prod-catch-up.md` §0 / §0b (inventory and adoption),
`infra/backups/README.md` (#66), `scripts/deploy-helm.sh`, `scripts/refactor/parity.mjs`.

## 0. The window

- **🔒 PO: approve the cut-over window.** It must be a **weekday, 08:00–21:00 IST**. The CNPG operator
  (`cnpg-system`) is scaled to zero 9 PM–8 AM IST and at weekends, and `deploy-helm.sh` refuses to run outside
  those hours. Allow 3 hours: the voice worker's 1900 s grace period alone can take about 32 min to roll out.
- People: one operator at the keyboard, the reviewer, and the product owner reachable for the 🔒 steps.
- Record here: the window, the operator, the state of the three live workflows before §1b (for rollback), the live release revision at the start (`helm -n ats-agent-prod history
ats-agent --max 1`; it was 98 on 2026-12-10), and the refactor SHA being deployed.

## 1. Freeze and final sync (T−3 to T−1 days)

1. **🔒 PO: freeze the live repo** for 2–3 days before the window: no merges to live `main` or `dev/combined`,
   and no manual `kubectl apply` or `helm upgrade` against `ats-agent-prod`. Announce it to everyone who deploys.
2. Dev 1: the final catch-up sync (`scripts/refactor/sync.mjs`) to the frozen live SHA. Record that SHA.
3. The refactor's `main` is green (`verify`, `python-services`) at the SHA to deploy.

## 1b. Switch off the live automated deploys (🔒 PO; at the START of the window, before §4)

The freeze stops merges, but not a cron or a manual `workflow_dispatch`. Between adoption (§5) and the end of
the window, any run of these could redeploy the **live** chart over the refactored release, or "fix drift"
back to live. So all three are disabled **first**, before anything touches the release:

```bash
L=madhugraj/ATSAgent   # the live repo
gh -R $L workflow list --all --json path,state -q '.[] | "\(.path) \(.state)"'   # RECORD this in §0
for w in deploy-gke.yml deploy.yml fix-drift.yml; do gh -R $L workflow disable "$w"; done
gh -R $L workflow list --all --json path,state -q '.[] | "\(.path) \(.state)"'   # all three: disabled_manually
gh -R $L run list --status in_progress --limit 20        # must be empty for these three; wait or cancel
```

- Record each workflow's state from before in §0. Read-only check on 2026-12-10: all three were `active`. §10 rollback restores exactly those states.
- Also tell everyone with cluster access: no manual `helm upgrade` or `kubectl apply` in `ats-agent-prod` until
  sign-off.
- The disable is reversible. Permanent retirement (deleting the files, superseding the docs) is §9, after
  sign-off.

## 2. Gate: parity (must be green)

```bash
node scripts/refactor/parity.mjs <live-checkout-at-frozen-SHA> --cutover
```

It must exit 0, which needs all of the following:

- **0 missing** files.
- **0 pending Helm conversion**: live `infra/k8s/cronjobs.yaml` maps to `templates/cronjobs.yaml` (#108).
- **0 pending prod-only objects**: MinIO maps to `templates/minio.yaml` (#113, via #114).
- **Every `EXCLUDED_PROD_OBJECTS` entry acknowledged.** **🔒 PO:** fill in `ackedBy` (name and date) for each
  one. Today that is `CronJob/backfill-role-closed`: the live owner confirms the manual run succeeded.

If any of these fails, **stop**. Fix it in a PR and re-run.

## 3. Gate: fresh backups, verified (same day, before §4)

Both stores have no backups today (inventory §0b). The plans are in #66 (`infra/backups/README.md`).

1. **🔒 PO: approve and apply the backup plan** (#66): DB WAL archiving plus a nightly base backup, and the
   MinIO mirror. This should ideally land days before the window. Otherwise take an on-demand backup in the
   window.
2. **DB:** a `Backup` taken **today** has `phase: completed`; `ContinuousArchiving=True`; and the newest WAL is in
   `gs://atsiq/cnpg/ats-agent-db/` (#66 §3–§4).
3. **MinIO:** a mirror run **today** finished, and the object count and size in `gs://atsiq/minio/` match
   `mc du` of the live MinIO (#66 MinIO A.4).
4. Write down both backup names and times here. Without them, **stop**.

## 4. Build and dry run (no production change)

```bash
scripts/deploy-helm.sh --sha <refactor SHA>     # default dry run: guards, digest, rendered diff; exits 3
```

Read the diff. Expected changes: the image (tag and digest), the hook objects, and the objects in §5 that are
about to be adopted. Anything else means **stop** and explain it.

**Gate: the database is not ahead of the image (read-only).** Production must never run an image that does not
ship every migration production has applied (a prod schema the code does not know). From a checkout of the refactor
SHA, on the **standby** pod (read-only; no port-forward, nothing written):

```bash
kubectl -n ats-agent-prod exec ats-agent-db-1 -- psql -At -d scouts -c 'select name from pg_migrations' \
  | node packages/db/scripts/migration-guard.mjs     # exit 2 + the names = STOP: sync them in first
```

**Read the output; the exit code alone is not enough.** PASS only if the guard prints its explicit line
`ok: <n> applied, none unknown; <m> pending in this checkout` and `<n>` matches the row count of `pg_migrations`.
**STOP** if it prints `REFUSING`, prints anything else, or prints **nothing** (an empty output is a failure, even
with exit 0: that is how a skipped check looks).

The only names allowed without a matching file are the three renumbered ones (`RENUMBERED` in
`migration-guard.mjs`: 0046/0052 org_agreements, 0068/0070 panel_directory, 0094/0095 candidate_identity), and only
while their replacement ships. The migrate Job (`migrate-pg.mjs`) runs the same check first and refuses to apply
anything if it fails; `migrate-pg.mjs --check` is its read-only form.

## 5. Adoption (🔒 PO: this is a production change, done only now)

Follow `prod-catch-up.md` §0b exactly. In short:

1. **🔒 PO:** label and annotate the 7 objects in place (`app.kubernetes.io/managed-by=Helm`,
   `meta.helm.sh/release-name=ats-agent`, `meta.helm.sh/release-namespace=ats-agent-prod`):
   - `pvc/ats-agent-minio`, `svc/ats-agent-minio`, `deploy/ats-agent-minio`;
   - CronJobs `ats-agent-{agent-tick,cv-processing,process-email-outbox,inbox-sync}`.
2. **STOP rules** (all required):
   - Every object shows the label and both annotations.
   - `helm upgrade … --dry-run=server` **succeeds**. "cannot be imported" means one object is not adopted.
   - `helm diff upgrade` shows **no `has been added`** for any of the 7. **One on `PersistentVolumeClaim
ats-agent-minio` is a hard STOP**: the stored files would be at risk.
3. If any STOP rule fires: un-adopt (remove the label and annotations), stop, and report.

## 6. Migrations (manual; 🔒 PO if any)

Migrations never run on upgrade (`migrate.enabled: false`; reviewer #81 §5.4).

1. List new files under `packages/db/drizzle/pg-migrations/` between the live release's SHA and the refactor SHA.
2. If there are none, pass `--migrations none` in §7.
3. If there are some: **🔒 PO approves**, the DB backup from §3 is less than a few hours old, and then render and
   apply the migrate Job from the `<sha>-migrate` image (header of `values-prod.yaml`). Check the newest
   `pg_migrations` row (database `scouts`), then pass `--migrations applied`.

## 7. The upgrade (🔒 PO)

```bash
scripts/deploy-helm.sh --sha <refactor SHA> --cutover-approved --migrations <none|applied>
```

What runs:

- The guards: context, namespace, release, pushed commit, CNPG operator up, weekday hours IST.
- The Kaniko build and the digest.
- The diff, which the operator confirms.
- `helm upgrade --atomic --wait --timeout 40m`.
- The **boot-proof pre-upgrade hook**, which runs the exact image, pinned by digest, before any Deployment
  changes. If it fails, Helm aborts and the release stays on the previous revision.
- The smoke test.

Record the new revision number.

## 8. Checks after the upgrade

1. `https://www.scouts.yavar.ai/healthz` returns 200, plus the go-live check from `docs/testing-guide.md`
   (sign in, open a candidate, view a CV from MinIO, run a search).
2. All Deployments are Ready: `kubectl -n ats-agent-prod get deploy` (app, parser, voice-worker, minio).
3. **CronJobs run under Helm:** within 5 min, each of the 4 has a successful Job (`kubectl get jobs`).
   `inbox-sync` (the M365 careers mailbox) logs a sync.
4. MinIO is the **same** volume: the PVC has the same `volumeName` (`pvc-70a7fa8f-…`) as before, and an existing
   CV opens.
5. The DB has not changed: `Cluster` is healthy with 2 instances, and the WAL archive is still advancing.

## 9. Retire the live deploy paths for good (🔒 PO; after §8 and sign-off)

The three workflows have been **disabled** since §1b. This step makes the switch-off permanent, in the live
repo (live main `65e851d`):

| Path                                                                      | Action                                                                                         |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `.github/workflows/deploy-gke.yml` (push to `main`, plus manual dispatch) | Disabled in §1b; delete it in a final live PR                                                  |
| `.github/workflows/deploy.yml` (Cloud Run, push to `main`)                | Disabled in §1b; delete it (the legacy target)                                                 |
| `.github/workflows/fix-drift.yml` (daily cron)                            | Disabled in §1b; delete it, or confirm it never touches `ats-agent-prod` before re-enabling it |
| Manual Kaniko + `helm upgrade` from `dev/combined` (deployment doc §L.1)  | Mark the doc superseded and point it at this runbook                                           |
| Manual `kubectl apply -f infra/k8s/cronjobs.yaml`                         | Mark the file "Helm-owned, do not apply", or delete it                                         |
| `scripts/deploy.sh` here (legacy `atsiq`)                                 | Product owner decides on retiring `atsiq` (#81 §5.3), then delete it                           |

Then archive the live repo, or make it read-only, when the product owner says so.

## 10. Rollback

| Situation                                                   | Action                                                                                                                                                                             |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The hook or the rollout fails during §7                     | Nothing to do: `--atomic` keeps the previous revision. Un-adopt per §5.3 if the window ends                                                                                        |
| A clean rollout but a bad release                           | **🔒 PO:** `helm -n ats-agent-prod rollback ats-agent <revision recorded in §0>`. That rolls back to the live chart's last revision                                                |
| Rolled back, and live must own the objects again            | Un-adopt the 7 objects (remove the label and annotations). The rollback leaves them in place because they were not in the old revision's manifest; check that the PVC still exists |
| A migration ran (§6) and the old code can't read the schema | Point-in-time restore of the DB into a **new** cluster from the §3 backup (#66 §5), then switch over. Never restore in place                                                       |

Rollback never deletes the MinIO PVC (`helm.sh/resource-policy: keep`) or the CNPG volumes.

## 11. Sign-off

- [ ] Steps §2–§8 green, with evidence pasted in a PR (`evidence/phase10-cutover.md`).
- [ ] §9 done.
- [ ] Reviewer sign-off.
- [ ] **🔒 PO: cut-over accepted.**
