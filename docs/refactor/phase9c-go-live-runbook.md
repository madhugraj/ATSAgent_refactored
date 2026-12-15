# Phase 9c go-live runbook: the three Python services, straight to `on`

For the operator who deploys from their own computer (signed in to Google Cloud and the cluster), step by step.
The product owner chose on 2026-12-15 to skip the week in `shadow` and go straight to `on`
(`phase9c-switchover-plan.md` decision 11). Nothing here was run by the agent that wrote it: that session had no
Google Cloud access.

The repo is public, so this file names no project, cluster, namespace, registry or account. They are already set in
`scripts/deploy-helm.sh` (`CONTEXT`, `NS`, `REQUIRED_ACCOUNT`) and `infra/helm/ats-agent/values.yaml`
(`image.repository`). The shell variables below read them from there.

The release goes out in **two deploys**, because the service tokens are issued from a page that only exists once
the new app is live, and the deploy script refuses to turn a service on without its token secret:

1. **Deploy 1:** the app with the token page, all three Python services `off`.
2. **Tokens and secrets:** issue the three tokens on that page, load each into its secret.
3. **Deploy 2:** the commit that turns the three services `on` (`values-prod.yaml`).

## 0. Before you start

- [ ] Cut-over is done and accepted (`evidence/cutover-runsheet-2026-12-15.md` §11).
- [ ] The RLS app-role switch (`apps/web/docs/security/rls-cutover.md`) is its own product-owner step. Plan
      decision 6 had this deploy wait for it. Decide whether it goes first; this runbook does not do it.
- [ ] Weekday, 08:00 to 21:00 IST, with the CNPG operator running (the script checks both).
- [ ] Tools: `gcloud`, `kubectl`, `helm` 3, `git`, `curl`, `python3`.

## 1. Local Git matches origin

```bash
cd ATSAgent_refactored            # your clone
git fetch origin
git checkout main
git reset --hard origin/main      # discards local changes on main; stash them first if you have any
git status                        # "nothing to commit, working tree clean"
git rev-parse --short=7 HEAD      # note this: MAIN
```

The two commits to deploy:

```bash
# Deploy 2: the merge that turned the services on (the newest change to values-prod.yaml).
ON=$(git log -1 --first-parent --format=%h -- infra/helm/ats-agent/values-prod.yaml)
# Deploy 1: main just before it.
BEFORE=$(git rev-parse --short=7 "$ON^1")
echo "deploy 1: $BEFORE   deploy 2: $ON   main: $(git rev-parse --short=7 HEAD)"
```

`$ON` should equal MAIN. If main has moved on since, deploy MAIN in step 5 instead of `$ON`.

## 2. Sign-in and the context the script uses

```bash
CONTEXT=$(sed -n 's/^CONTEXT=//p' scripts/deploy-helm.sh)
NS=$(sed -n 's/^NS=//p' scripts/deploy-helm.sh)
ACCOUNT=$(sed -n 's/^REQUIRED_ACCOUNT=//p' scripts/deploy-helm.sh)
# CONTEXT is gke_<project>_<region>_<cluster>
PROJECT=$(echo "$CONTEXT" | cut -d_ -f2); REGION=$(echo "$CONTEXT" | cut -d_ -f3); CLUSTER=$(echo "$CONTEXT" | cut -d_ -f4-)

gcloud auth login "$ACCOUNT"
gcloud config set project "$PROJECT"
gcloud container clusters get-credentials "$CLUSTER" --region "$REGION" --project "$PROJECT"
kubectl config get-contexts "$CONTEXT"
helm --kube-context="$CONTEXT" -n "$NS" history ats-agent --max 3   # note the newest revision: PREV_REV
```

## 3. Permissions (a project owner grants these once)

`helm upgrade` changes the database Cluster, its backups and the gateway routes, which needs
`container.thirdPartyObjects.create/update`. Either the broad role:

```bash
# Run by a project owner, not by the operator.
gcloud projects add-iam-policy-binding "$PROJECT" \
  --member="user:$ACCOUNT" --role="roles/container.developer"
```

or a namespaced Role, applied by a cluster admin:

```bash
cat <<'YAML' | kubectl --context="$CONTEXT" -n "$NS" apply -f -
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: { name: ats-agent-deployer-crds }
rules:
  - apiGroups: ["postgresql.cnpg.io"]
    resources: ["clusters", "backups", "scheduledbackups"]
    verbs: ["get", "list", "create", "patch", "update"]
  - apiGroups: ["gateway.networking.k8s.io"]
    resources: ["gateways", "httproutes"]
    verbs: ["get", "list", "create", "patch", "update"]
YAML
kubectl --context="$CONTEXT" -n "$NS" create rolebinding ats-agent-deployer-crds \
  --role=ats-agent-deployer-crds --user="$ACCOUNT"
```

If the gateway object lives in another namespace, the same Role and binding are needed there too.

Check:

```bash
for r in clusters.postgresql.cnpg.io backups.postgresql.cnpg.io scheduledbackups.postgresql.cnpg.io \
         gateways.gateway.networking.k8s.io httproutes.gateway.networking.k8s.io; do
  printf '%-45s ' "$r"; kubectl --context="$CONTEXT" -n "$NS" auth can-i patch "$r"
done   # every line: yes
```

## 4. Deploy 1: the app with the token page, services off

```bash
git checkout --detach "$BEFORE"
scripts/deploy-helm.sh --sha "$BEFORE"                  # dry run: guards, rendered diff; exits 3
```

Read the diff. The Python services must not appear ("Python services: all off"). Then:

```bash
scripts/deploy-helm.sh --sha "$BEFORE" --cutover-approved --migrations none
```

It builds the image in the cluster, pins it by digest, runs the boot proof, asks before `helm upgrade --atomic`, and
checks `/healthz`. If it says the release adds migrations, stop: run the manual migrate Job as the
`values-prod.yaml` header says, then re-run with `--migrations applied`.

## 5. Issue the three tokens and load them

1. Sign in to the live app as a platform admin and open `/platform/service-tokens`.
2. For **parser**, **matching-ml** and **analytics-ml** in turn: rotate, copy the token it shows **once**, and load
   it straight into that service's secret. Nothing is echoed and nothing is written to disk:

```bash
for pair in parser:ats-agent-parser-py matching-ml:ats-agent-matching-ml analytics-ml:ats-agent-analytics-ml; do
  svc=${pair%%:*}; secret=${pair#*:}
  printf 'Paste the %s token, then Enter: ' "$svc"; read -rs TOKEN; echo
  kubectl --context="$CONTEXT" -n "$NS" create secret generic "$secret" \
    --from-literal=SERVICE_TOKENS="$TOKEN" --dry-run=client -o yaml \
    | kubectl --context="$CONTEXT" -n "$NS" apply -f -
  unset TOKEN
done
```

3. Check each secret has the key (this prints only yes or nothing, never the value):

```bash
for s in ats-agent-parser-py ats-agent-matching-ml ats-agent-analytics-ml; do
  printf '%-24s ' "$s"
  kubectl --context="$CONTEXT" -n "$NS" get secret "$s" \
    -o go-template='{{with .data}}{{if index . "SERVICE_TOKENS"}}yes{{end}}{{end}}'; echo
done
```

Never paste a token into chat, a ticket or a file. Rotating a token again later breaks that service (401, and the
app falls back to TypeScript) until its secret holds the new value and its pods restart.

## 6. Deploy 2: the three services on

```bash
git checkout --detach "$ON"
scripts/deploy-helm.sh --sha "$ON"                      # dry run
```

The dry run must list all three services with "secret … has SERVICE_TOKENS", and the diff must show the three
Deployments, Services and NetworkPolicies, plus `PARSER_`, `MATCHING_` and `ANALYTICS_SERVICE_MODE=on` on the app.

```bash
scripts/deploy-helm.sh --sha "$ON" --cutover-approved --migrations none
```

This also builds the three service images from `services/*/Dockerfile` and pins each by digest.

### Smoke checks

```bash
k() { kubectl --context="$CONTEXT" -n "$NS" "$@"; }
k rollout status deploy/ats-agent-parser-py   --timeout=5m
k rollout status deploy/ats-agent-matching-ml --timeout=5m
k rollout status deploy/ats-agent-analytics-ml --timeout=5m
k get pods -l 'app.kubernetes.io/component in (parser-py,matching-ml,analytics-ml)'
SITE=$(sed -n 's/^SITE=//p' scripts/deploy-helm.sh); curl -sf -o /dev/null "$SITE/healthz" && echo app ok
```

Then, in the app: upload one CV (parser), open a role's shortlist (matching) and an analytics page (analytics).
Watch the app logs for 30 minutes. The counts only, never document content:

```bash
k logs deploy/ats-agent-app --since=30m | grep -oE '"(parser|matching|analytics)\.service_fallback"' | sort | uniq -c
k logs deploy/ats-agent-app --since=30m | grep -E 'service_fallback' | grep -oE '"reason":"[a-z_]+"' | sort | uniq -c
```

A fallback count that keeps rising means a service is failing and users are getting the TypeScript result. That is
safe, but go to §7 for that service.

## 7. Rollback to the TypeScript path

- **Whole release, fastest:** `helm --kube-context="$CONTEXT" -n "$NS" rollback ats-agent <PREV_REV>`
  (PREV_REV from §2). The cluster then no longer matches main; follow with the next bullet so it does again.
- **One service:** in `infra/helm/ats-agent/values-prod.yaml` set that service to `mode: "off"`, commit, open a PR,
  merge it after CI, then `scripts/deploy-helm.sh --sha <that commit> --cutover-approved --migrations none
--skip-build` (its images already exist). The app goes back to the TypeScript path for that service at once,
  because with the mode unset the app never calls it.
- `--atomic` already undoes a rollout that fails to become ready.

## 8. Confirm the cluster matches main

```bash
git fetch origin; MAIN=$(git rev-parse --short=7 origin/main)
k get deploy -o custom-columns='NAME:.metadata.name,IMAGE:.spec.template.spec.containers[*].image'
helm --kube-context="$CONTEXT" -n "$NS" get values ats-agent | grep -E 'tag:|digest:'
```

- The app image tag equals `$MAIN`, and each Python service image is pinned by digest.
- `git checkout --detach "$MAIN" && scripts/deploy-helm.sh --sha "$MAIN"` (a dry run) shows **no diff** against the
  live release. An empty diff is the proof that Git and the cluster match.
- Record `$MAIN`, the Helm revision, the newest `pg_migrations` row and the time in
  `docs/refactor/evidence/phase9c-go-live.md` (counts and SHAs only), in a PR.
