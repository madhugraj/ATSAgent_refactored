# Phase 8: the Helm-based deploy path (PLAN, for review)

**Status:** plan only. Nothing here touches production or the live repo. Every production step (the first
`helm upgrade` from this repo) needs the product owner's OK at cut-over (Phase 10).
**Written:** 2026-12-09, Dev 3. **Depends on:** sync #78, which brings the live chart in at
`apps/web/infra/helm/ats-agent/` (moved to `infra/helm/ats-agent/` by PR A).

## 1. Why

Production is the Helm release `ats-agent` in namespace `ats-agent-prod` (cluster `yavar-studio-cluster`,
read-only check in `evidence/prod-catch-up.md` §0). `scripts/deploy.sh` only rolls the legacy `atsiq`
namespace (it now says so in its header, #75). The refactor's real deploy path has to be the chart. The image
boot proof (#75) moves into that flow as a **pre-upgrade check**: an image that can't boot all three
entrypoints never reaches `helm upgrade`.

## 2. How production deploys today (live repo, `dev/combined`, read-only)

From the live `docs/deployment-scouts-gcp.md` §L.1:

1. Push to `dev/combined`.
2. A **Kaniko Job in the cluster** builds two images from the Git ref: `ats-agent:<sha>` and
   `ats-agent:<sha>-migrate` (`--target=migrate`). There's no local Docker and Cloud Build is off.
3. `helm upgrade ats-agent infra/helm/ats-agent -n ats-agent-prod -f values-prod.yaml --set image.tag=<sha>`.
4. Migrations do **not** run on upgrade (`migrate.enabled: false`). They run once, when needed, by rendering
   `templates/migrate-job.yaml` with `migrate.enabled=true` and applying it.
5. Go-live check.

Constraint: the CNPG operator (`cnpg-system`) is scaled to zero 9 PM–8 AM IST and at weekends. Any upgrade
that touches the database must run in working hours.

The refactor keeps this flow. It changes only the source repo, the chart's location and the gate in front of
`helm upgrade`.

## 3. Changes (one PR each, in order)

### PR A: move the chart to its final home (after #78)

- `git mv apps/web/infra/helm/ats-agent infra/helm/ats-agent` (map §4: `infra/` at the repo root).
- Repoint every reference (docs, workflows, scripts).
- **Proof:** `helm template` with `values-prod.yaml` renders **byte-identical** before and after the move.
  Also render once against `helm -n ats-agent-prod get values ats-agent` (read-only) and diff it with the
  chart as it is on live `dev/combined`. The expected diff is empty.

### PR B: build from this repo's layout

- Kaniko builds from `madhugraj/ATSAgent_refactored` with `--dockerfile=apps/web/Dockerfile`, context = repo
  root (the one-`.output` image from Phase 8 prep: web server, `.output/parser-worker`, `.output/voice-worker`).
- The migrate image keeps `--target=migrate` (`packages/db/scripts/migrate-pg.mjs`).
- The two images get the same tags as today (`<sha>`, `<sha>-migrate`), so the chart and `values-prod.yaml`
  don't change.
- **Check:** the `entrypoint` / `command` of each Deployment in the chart (`app`, `parser`, `voice-worker`)
  matches the paths in the image. `image-boot-proof.mjs` uses the same three paths. A unit test greps the
  rendered chart for them, so the chart and the image can't drift apart.

### PR C: the boot proof as a Helm pre-upgrade hook

- New chart template `templates/boot-proof-hook.yaml`, rendered when `bootProof.enabled` (default **true**):
  - A `Job` annotated `helm.sh/hook: pre-install,pre-upgrade`, `helm.sh/hook-weight: "-5"`,
    `helm.sh/hook-delete-policy: before-hook-creation,hook-succeeded`.
  - Image: the release's own image (`{{ .Values.image.repository }}:{{ .Values.image.tag }}`), so it proves
    the exact image the upgrade is about to roll.
  - Command: `node /proof/image-boot-proof.mjs`. The script comes from a ConfigMap hook (weight `-10`)
    that is built with `.Files.Get "files/image-boot-proof.mjs"`.
  - Hardening: `automountServiceAccountToken: false`, no `envFrom` / secrets, throwaway env only,
    `restartPolicy: Never`, `backoffLimit: 0`, `activeDeadlineSeconds: 300`. A NetworkPolicy denies all
    egress (the proof talks only to localhost).
- If the hook fails, **Helm aborts the upgrade before any Deployment changes**. With `--atomic`, the release
  stays on the previous revision.
- **Single source of the proof:** the chart can't read files outside its directory, so
  `infra/helm/ats-agent/files/image-boot-proof.mjs` is a copy of `scripts/image-boot-proof.mjs`. A CI check
  (`cmp`) fails if the two differ.
- The same proof also runs **before** the hook, right after the Kaniko build, with
  `scripts/image-boot-proof.sh IMAGE <scratch-namespace>`. That catches a bad image without touching the
  release at all. The hook is the gate Helm itself enforces.

### PR D: `scripts/deploy-helm.sh`, replacing `deploy.sh`

Steps:

1. **Guards.**
   - `kubectl` context is `gke_yavar-studio_asia-south1_yavar-studio-cluster`.
   - Namespace is `ats-agent-prod`, and release `ats-agent` exists.
   - The gcloud account is right.
   - The commit is pushed.
   - If the release has migrations, the time is inside **working hours IST** (the CNPG operator rule).
2. **Build.** The Kaniko Job (PR B) builds both images.
3. **Proof.** `image-boot-proof.sh` against the new image, in a scratch namespace.
4. **Diff.** `helm diff upgrade` against `values-prod.yaml --set image.tag=<sha>`. The operator confirms.
5. **Migrate**, only if the release adds files under `packages/db/drizzle/pg-migrations/`: render and apply the
   migrate Job as §2.4 does, then check the newest `pg_migrations` row.
6. **Upgrade.** `helm upgrade --atomic --wait --timeout 15m`. The pre-upgrade boot-proof hook runs first.
   The voice worker's 1900 s grace period means its rollout can take up to about 32 min; `--timeout` has to
   cover it, or the voice worker gets a separate wait.
7. **Smoke.** `www.scouts.yavar.ai/healthz` returns 200, then the go-live check from `docs/testing-guide.md`.
8. **Rollback.** `--atomic` covers a failed rollout. A bad release that rolled out cleanly is fixed with
   `helm rollback ats-agent <prev-revision>`. The script prints the previous revision before step 6.

`deploy.sh` stays, marked legacy, until the product owner decides about the `atsiq` namespace. After that it
is deleted.

**Phase 9c addendum (the Python services).** The script reads which of `parser-py`, `matching-ml` and
`analytics-ml` are not `off` from the chart's own render of `values-prod.yaml`. For each of them it checks,
in the guards and read-only, that its secret (`ats-agent-parser-py`, `ats-agent-matching-ml`,
`ats-agent-analytics-ml`) has a non-empty `SERVICE_TOKENS`; the Kaniko Job builds
`<image.repository>-<service>:<sha>` from `services/<service>/Dockerfile` (context `services/<service>`) as one
more init container; and the upgrade pins each with `pythonServices.<key>.image.repository` and `.image.digest`.
Services that are `off` are neither checked nor built. How to create the secrets: the deploy-order header of
`infra/helm/ats-agent/values.yaml` and `apps/web/DEPLOYMENT-GCP.md`.

### PR E: CI

- `helm lint` and `helm template` with `values.yaml` and with `values-prod.yaml`, on every PR that touches
  `infra/helm/**`.
- The `cmp` check from PR C.
- `scripts/image-boot-proof.sh --local apps/web` after `bun run build` in `verify`. This proves the proof on
  every PR with no cluster.

## 4. What this plan does NOT do

- No change to production, `values-prod.yaml` values, secrets or the database.
- No CNPG backups. That's #66, which is plan-only and waits on the product owner's decision.
- No GitHub Actions deploy job (the live `deploy-gke.yml` needs Docker on a runner plus Workload Identity
  Federation). That's a later step, if the product owner wants deploys from CI.

## 5. Decisions (reviewer, 2026-12-09)

1. **The boot-proof hook runs in `ats-agent-prod`**, with no scratch namespace (step D3 also uses
   `ats-agent-prod`). Hardening is required: no secrets mounted, `automountServiceAccountToken: false`, a
   NetworkPolicy denying all egress, CPU/memory limits, `activeDeadlineSeconds`, `ttlSecondsAfterFinished`,
   and **the image pinned by digest** (`repository@sha256:…`, not only the tag).
2. Accepted with that hardening. A separate namespace would add RBAC and scaler complexity without real
   isolation.
3. Retiring `atsiq` / `z-atsiq.yavar.ai` is the product owner's decision. The recommendation is to keep it
   until cut-over is verified, then retire it in a separate step.
4. **The migrate Job stays MANUAL** (as in the production recipe: migrate hook off, a manual Job, an image
   from the exact tip SHA). Auto-migrating would couple schema changes to rollouts, and the 2026-12-07
   production DB incident argues for a human gate. Revisit after cut-over.

Every implementation PR that touches deploy is reviewer-gated. Nothing touches production until the product
owner approves the cut-over window.
