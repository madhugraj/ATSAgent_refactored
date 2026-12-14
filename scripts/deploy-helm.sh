#!/usr/bin/env bash
# Production deploy through the Helm release `ats-agent` in ats-agent-prod
# (Phase 8 plan, docs/refactor/phase8-helm-deploy-plan.md §3 PR D). Replaces
# the legacy scripts/deploy.sh (atsiq namespace).
#
#   scripts/deploy-helm.sh [--sha SHA] [--cutover-approved] [--skip-build] [--migrations none|applied] [--yes]
#
# DEFAULT IS A DRY RUN. Until cut-over (Phase 10), production is deployed from
# the LIVE repo; a run of this script from the refactor repo would replace
# production with the refactored build. Without --cutover-approved it only
# reads (guards, digest if the image exists, rendered diff against the live
# release) and exits 3. It never builds, pushes or upgrades.
#
#   --cutover-approved  REAL deploy: build, push, helm upgrade. Requires the
#                       product owner's explicit approval of the cut-over
#                       window. Never pass it on your own judgement.
#   --sha SHA         commit to deploy (default: HEAD); must be pushed to origin
#   --skip-build      the images <sha> and <sha>-migrate (and <repo>-<service>:<sha>
#                     for every Python service that is not off) already exist
#   --migrations X    required when the script cannot tell whether this release
#                     adds migrations: "none", or "applied" (you ran the manual
#                     migrate Job for this SHA — see values-prod.yaml header)
#   --yes             do not ask before the upgrade (still prints the diff)
#
# Phase 9c Python services (pythonServices in the chart): every service whose
# effective mode is not "off" must have its pre-created secret with key
# SERVICE_TOKENS (checked read-only, before any build), and its image
# <repo>-<service>:<sha> is built from services/<service>/Dockerfile beside
# the app image and pinned by digest. Services that are off are neither
# checked nor built.
#
# Steps: guards → build (Kaniko, in-cluster) → digest → diff → upgrade
# (--atomic; the chart's hardened pre-upgrade boot-proof hook runs the image,
# pinned by digest, before any Deployment changes — #81 §5) → smoke. Migrations stay MANUAL (reviewer, #81 §5.4): this script
# stops if the release adds migration files that were not applied.
set -euo pipefail

NS=ats-agent-prod
RELEASE=ats-agent
CONTEXT=gke_yavar-studio_asia-south1_yavar-studio-cluster
REQUIRED_ACCOUNT=madhu.r@yavar.ai
REPO_URL=github.com/madhugraj/ATSAgent_refactored.git
CHART=infra/helm/ats-agent
VALUES=$CHART/values-prod.yaml
SITE=https://www.scouts.yavar.ai
KANIKO=gcr.io/kaniko-project/executor:v1.23.2
# Phase 9c Python services: "<values key>:<object name>:<services/ dir = image suffix>".
PY_SERVICES="parser:parser-py:parser matchingMl:matching-ml:matching-ml analyticsMl:analytics-ml:analytics-ml"
MIGRATIONS_DIR=packages/db/drizzle/pg-migrations

SHA="" SKIP_BUILD=0 MIGRATIONS="" YES=0 APPROVED=0
# The AI stub is for the local cut-over test rig only (packages/ai/src/server/ai-stub.ts).
for a in "$@"; do
  case "$a" in *AI_STUB*|*ai_stub*) echo "refusing: AI_STUB is never deployed (local cut-over rig only)" >&2; exit 2 ;; esac
done
if env | grep -q '^AI_STUB'; then echo "refusing: AI_STUB is set in this shell; unset it before deploying" >&2; exit 2; fi

while [ $# -gt 0 ]; do
  case "$1" in
    --sha) SHA="$2"; shift 2 ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --migrations) MIGRATIONS="$2"; shift 2 ;;
    --yes) YES=1; shift ;;
    --cutover-approved) APPROVED=1; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

step() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
fail() { printf '\033[1;31mFAIL:\033[0m %s\n' "$*" >&2; exit 1; }
k() { kubectl --context="$CONTEXT" -n "$NS" "$@"; }
h() { helm --kube-context="$CONTEXT" -n "$NS" "$@"; }

cd "$(git rev-parse --show-toplevel)"
SHA=$(git rev-parse --short=7 "${SHA:-HEAD}")
FULL_SHA=$(git rev-parse "$SHA")
REPO=$(sed -n 's/^  repository: *//p' "$CHART/values.yaml" | head -1)
[ -n "$REPO" ] || fail "cannot read image.repository from $CHART/values.yaml."
WORK=$(mktemp -d)
JOB=""
cleanup() {
  rm -rf "$WORK"
  [ -n "$JOB" ] && k delete job "$JOB" --ignore-not-found --wait=false >/dev/null 2>&1 || true
  # Only clean up what this run created (a dry run creates nothing).
  [ -n "$JOB" ] && k delete secret "kaniko-push-$SHA" --ignore-not-found >/dev/null 2>&1 || true
}
trap cleanup EXIT

if [ "$APPROVED" = 1 ]; then
  echo "MODE: REAL DEPLOY (--cutover-approved) — requires the product owner's approval of the cut-over window."
else
  echo "MODE: DRY RUN — no build, no push, no upgrade. A real deploy needs --cutover-approved (product owner's approval)."
fi

# ------------------------------------------------------------------ guards
step "Guards"
[ "$(gcloud config get-value account 2>/dev/null)" = "$REQUIRED_ACCOUNT" ] \
  || fail "gcloud account is not $REQUIRED_ACCOUNT."
kubectl config get-contexts "$CONTEXT" >/dev/null 2>&1 || fail "no kube context $CONTEXT."
h status "$RELEASE" >/dev/null 2>&1 || fail "no Helm release $RELEASE in $NS."
if [ "$APPROVED" = 1 ]; then
git fetch -q origin
git branch -r --contains "$FULL_SHA" | grep -q . || fail "$SHA is not pushed to origin."
# CNPG operator: scaled to zero 9 PM–8 AM IST and at weekends. The release
# renders the database Cluster, so an upgrade must not run while it is down.
ready=$(kubectl --context="$CONTEXT" -n cnpg-system get deploy cnpg-controller-manager \
  -o jsonpath='{.status.readyReplicas}' 2>/dev/null || true)
[ "${ready:-0}" -ge 1 ] || fail "CNPG operator (cnpg-system) is not running — upgrades only in its window (08:00–21:00 IST, weekdays). Do not scale it up without the owner."
dow=$(TZ=Asia/Kolkata date +%u); hr=$(TZ=Asia/Kolkata date +%H)
{ [ "$dow" -le 5 ] && [ "$((10#$hr))" -ge 8 ] && [ "$((10#$hr))" -lt 21 ]; } \
  || fail "outside the working-hours window (weekdays 08:00–21:00 IST)."
fi
PREV_REV=$(h history "$RELEASE" --max 1 -o json | python3 -c 'import json,sys; print(json.load(sys.stdin)[-1]["revision"])')
PREV_TAG=$(h get values "$RELEASE" -o json | python3 -c 'import json,sys; print((json.load(sys.stdin).get("image") or {}).get("tag",""))')
echo "  release $RELEASE rev $PREV_REV runs $PREV_TAG → deploying $SHA"

# Migrations stay manual: stop if this release adds files that were not applied.
if git cat-file -e "${PREV_TAG}^{commit}" 2>/dev/null; then
  NEW_MIG=$(git diff --name-only --diff-filter=A "$PREV_TAG" "$FULL_SHA" -- "$MIGRATIONS_DIR" | wc -l | tr -d ' ')
  if [ "$NEW_MIG" != 0 ] && [ "$MIGRATIONS" != applied ] && [ "$APPROVED" = 1 ]; then
    fail "$NEW_MIG new migration file(s) since $PREV_TAG. Run the manual migrate Job (values-prod.yaml header) with the $SHA-migrate image, then re-run with --migrations applied."
  fi
  echo "  migrations: $NEW_MIG new file(s)${MIGRATIONS:+ ($MIGRATIONS)}"
else
  case "$MIGRATIONS" in none|applied) echo "  migrations: $MIGRATIONS (operator-declared; $PREV_TAG is not in this repo's history)" ;;
    *) [ "$APPROVED" = 1 ] && fail "cannot diff migrations against the deployed tag $PREV_TAG (not in this repo). Pass --migrations none|applied."
       echo "  migrations: unknown ($PREV_TAG is not in this repo's history; a real deploy needs --migrations none|applied)" ;; esac
fi

# Python services the release will run (mode not off) and their secrets, read
# from the chart's own render of $VALUES (Helm merges the values; the awk
# program reads the result). A service that is not off with no secret name
# fails this render with the chart's own message.
PLACEHOLDER_DIGEST="sha256:$(printf '%064d' 0)"
h template "$RELEASE" "$CHART" -f "$VALUES" --set "image.tag=$SHA" \
  --set "bootProof.imageDigest=$PLACEHOLDER_DIGEST" --no-hooks > "$WORK/modes.yaml" \
  || fail "the chart does not render with $VALUES (error above)."
PY_ON="" # lines "<key> <name> <service> <secret>"
while read -r name secret; do
  [ -n "$name" ] || continue
  for row in $PY_SERVICES; do
    IFS=: read -r key n svc <<< "$row"
    if [ "$n" = "$name" ]; then PY_ON="$PY_ON$key $name $svc $secret
"; fi
  done
done < <(awk -f scripts/deploy-helm-python-services.awk "$WORK/modes.yaml")
if [ -z "$PY_ON" ]; then
  echo "  Python services: all off (nothing to check or build)"
fi
while read -r key name svc secret; do
  [ -n "$key" ] || continue
  # Read-only: prints "yes" when the key is present and non-empty, never its value.
  has=$(k get secret "$secret" \
    -o go-template='{{with .data}}{{if index . "SERVICE_TOKENS"}}yes{{end}}{{end}}' 2>/dev/null) \
    || fail "Python service $name is not off, but secret $secret cannot be read in $NS (missing, or no access). Create it with key SERVICE_TOKENS first (values.yaml header, deploy order step 2)."
  [ "$has" = yes ] \
    || fail "secret $secret in $NS has no non-empty key SERVICE_TOKENS (needed by Python service $name; values.yaml header, deploy order step 2)."
  echo "  Python service $name: secret $secret has SERVICE_TOKENS; image $REPO-$svc:$SHA"
done <<< "$PY_ON"

# ------------------------------------------------------------------ build
if [ "$APPROVED" = 1 ] && [ "$SKIP_BUILD" = 0 ]; then
  step "Building $REPO:$SHA and :$SHA-migrate with Kaniko (in-cluster, from $REPO_URL@$SHA)"
  TOKEN=$(gcloud auth print-access-token)
  REGISTRY_HOST=${REPO%%/*}
  printf '{"auths":{"%s":{"username":"oauth2accesstoken","password":"%s"}}}' "$REGISTRY_HOST" "$TOKEN" \
    > "$WORK/config.json"
  JOB="kaniko-$SHA" # set first: cleanup then removes the push secret on any failure
  k create secret generic "kaniko-push-$SHA" --from-file=config.json="$WORK/config.json" >/dev/null
  rm -f "$WORK/config.json"
  cat > "$WORK/kaniko.yaml" <<YAML
apiVersion: batch/v1
kind: Job
metadata: { name: $JOB, namespace: $NS }
spec:
  backoffLimit: 0
  ttlSecondsAfterFinished: 600
  template:
    metadata:
      annotations: { cluster-autoscaler.kubernetes.io/safe-to-evict: "false" }
    spec:
      restartPolicy: Never
      automountServiceAccountToken: false
      volumes:
        - name: docker-config
          secret: { secretName: kaniko-push-$SHA, items: [{ key: config.json, path: config.json }] }
      initContainers:
        - name: migrate-image
          image: $KANIKO
          args: ["--context=git://$REPO_URL#$FULL_SHA", "--dockerfile=apps/web/Dockerfile",
                 "--target=migrate", "--destination=$REPO:$SHA-migrate", "--cleanup"]
          volumeMounts: [{ name: docker-config, mountPath: /kaniko/.docker }]
          resources: { requests: { cpu: "2", memory: 6Gi, ephemeral-storage: 9Gi }, limits: { memory: 8Gi, ephemeral-storage: 10Gi } }
YAML
  # One init container per Python service that is not off: its own directory
  # is the build context, so only that service's lockfile and app go in.
  while read -r key name svc secret; do
    [ -n "$key" ] || continue
    echo "  + $REPO-$svc:$SHA (services/$svc/Dockerfile)"
    cat >> "$WORK/kaniko.yaml" <<YAML
        - name: $name-image
          image: $KANIKO
          args: ["--context=git://$REPO_URL#$FULL_SHA", "--context-sub-path=services/$svc",
                 "--dockerfile=Dockerfile", "--destination=$REPO-$svc:$SHA", "--cleanup"]
          volumeMounts: [{ name: docker-config, mountPath: /kaniko/.docker }]
          resources: { requests: { cpu: "1", memory: 2Gi, ephemeral-storage: 4Gi }, limits: { memory: 4Gi, ephemeral-storage: 5Gi } }
YAML
  done <<< "$PY_ON"
  cat >> "$WORK/kaniko.yaml" <<YAML
      containers:
        - name: app-image
          image: $KANIKO
          args: ["--context=git://$REPO_URL#$FULL_SHA", "--dockerfile=apps/web/Dockerfile",
                 "--destination=$REPO:$SHA", "--cleanup"]
          volumeMounts: [{ name: docker-config, mountPath: /kaniko/.docker }]
          resources: { requests: { cpu: "2", memory: 6Gi, ephemeral-storage: 9Gi }, limits: { memory: 8Gi, ephemeral-storage: 10Gi } }
YAML
  k apply -f "$WORK/kaniko.yaml" >/dev/null
  BUILD_TIMEOUT=45m; [ -n "$PY_ON" ] && BUILD_TIMEOUT=60m # the service images build first, in turn
  k wait --for=condition=complete "job/$JOB" --timeout="$BUILD_TIMEOUT" >/dev/null 2>&1 \
    || { k logs "job/$JOB" --all-containers --tail=40 || true; fail "image build failed."; }
  k delete secret "kaniko-push-$SHA" --ignore-not-found >/dev/null
  echo "  built $REPO:$SHA and $REPO:$SHA-migrate"
  while read -r key name svc secret; do
    if [ -n "$key" ]; then echo "  built $REPO-$svc:$SHA"; fi
  done <<< "$PY_ON"
fi

# ------------------------------------------------------------------ digest
DIGEST=$(gcloud artifacts docker images describe "$REPO:$SHA" --format='value(image_summary.digest)' 2>/dev/null || true)
case "$DIGEST" in
  sha256:*) echo "  digest $DIGEST" ;;
  *) [ "$APPROVED" = 1 ] && fail "cannot resolve the digest of $REPO:$SHA."
     DIGEST="sha256:$(printf 'dry-run-%s' "$SHA" | shasum -a 256 | cut -c1-64)"
     echo "  $REPO:$SHA not built yet — dry run renders with a placeholder digest" ;;
esac
SET=(--set "image.tag=$SHA" --set "bootProof.imageDigest=$DIGEST")
# Each Python service that is not off runs its own image, pinned by digest.
while read -r key name svc secret; do
  [ -n "$key" ] || continue
  d=$(gcloud artifacts docker images describe "$REPO-$svc:$SHA" --format='value(image_summary.digest)' 2>/dev/null || true)
  case "$d" in
    sha256:*) echo "  $name digest $d" ;;
    *) [ "$APPROVED" = 1 ] && fail "cannot resolve the digest of $REPO-$svc:$SHA (Python service $name)."
       d="sha256:$(printf 'dry-run-%s-%s' "$svc" "$SHA" | shasum -a 256 | cut -c1-64)"
       echo "  $REPO-$svc:$SHA not built yet — dry run renders with a placeholder digest" ;;
  esac
  SET+=(--set "pythonServices.$key.image.repository=$REPO-$svc" --set "pythonServices.$key.image.digest=$d")
done <<< "$PY_ON"

# ------------------------------------------------------------------ diff
step "Diff against the live release"
h get manifest "$RELEASE" > "$WORK/live.yaml"
h template "$RELEASE" "$CHART" -f "$VALUES" "${SET[@]}" --no-hooks > "$WORK/next.yaml"
diff -u "$WORK/live.yaml" "$WORK/next.yaml" | grep -E '^[+-][^+-]' | head -80 || true
if [ "$APPROVED" = 0 ]; then
  step "DRY RUN complete — nothing was built, pushed or upgraded"
  echo "  A real deploy needs --cutover-approved, which requires the product owner's approval."
  exit 3
fi
if [ "$YES" = 0 ]; then
  read -r -p "Upgrade $RELEASE to $SHA? [y/N] " ok
  [ "$ok" = y ] || fail "aborted by operator."
fi

# ------------------------------------------------------------------ upgrade
step "helm upgrade --atomic (pre-upgrade boot-proof hook first)"
echo "  rollback target: revision $PREV_REV ($PREV_TAG) — helm -n $NS rollback $RELEASE $PREV_REV"
# The voice worker waits up to 1900 s for calls in progress; the timeout covers it.
h upgrade "$RELEASE" "$CHART" -f "$VALUES" "${SET[@]}" --atomic --wait --timeout 40m \
  || fail "upgrade failed; --atomic rolled back to revision $PREV_REV."

# ------------------------------------------------------------------ smoke
step "Smoke"
curl -sf -o /dev/null "$SITE/healthz" && echo "  $SITE/healthz: 200" || fail "$SITE/healthz is not 200 — consider: helm -n $NS rollback $RELEASE $PREV_REV"
echo "  now run the go-live check (docs/testing-guide.md → Release test record)."
step "DONE — $SHA is live (revision $(h history "$RELEASE" --max 1 -o json | python3 -c 'import json,sys; print(json.load(sys.stdin)[-1]["revision"])'))"
