# Backups switch-on, Mon 14 Dec 2026: exact command plan (decisions D1–D4 ruled 12 Dec; nothing run)

**Approved by the product owner (relayed by the reviewer, 2026-12-12):** switch on DB and MinIO backups on Monday
14 Dec, before Tuesday's cut-over. **This file is the plan the reviewer reviews before anything runs.** Operator:
Dev 3. Every command that changes something is marked **WRITE**; everything else is read-only.

Constraints from the product owner:

1. Prod runs the LIVE chart, and live `dev/combined` is frozen. So: no change to the live repo, and no `helm upgrade`
   with the refactored chart before cut-over. Apply the backup objects **directly and minimally**.
2. The CNPG `Cluster` change may roll the DB pods. Only inside the weekday window (08:00–21:00 IST, operator up),
   both pods healthy first, and watch that the primary doesn't restart unexpectedly.
3. Find out early whether our GCP access can do the IAM and bucket work. If not, name the exact grant.
4. The refactored chart's `values-prod.yaml` must enable the **same** backup settings, so the cut-over upgrade adopts
   them (diff: no change for them).
5. Verify: the first base backup completes, WAL archiving is OK, the MinIO mirror runs once, and a **test restore**
   succeeds.

## Decisions (ruled by the reviewer, 12 Dec)

| #   | Decision         | Recommendation                                                                                                                                                                                                                                                                                                  |
| --- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Bucket           | **APPROVED: dedicated `gs://ats-agent-backups`** in project `atsiq-508808`, `asia-south1` (the cluster's region), uniform bucket-level access, public access prevention enforced, versioning, 30-day noncurrent lifecycle.                                                                                      |
| D2  | DB credential    | **APPROVED: Workload Identity.** If M1 shows WI off on the cluster or the DB node pool: **STOP and tell the reviewer.** No key-file fallback without a separate approval.                                                                                                                                       |
| D3  | MinIO credential | **NO HMAC key** (it would be a new long-lived key). The mirror uses **rclone**: the MinIO side reads the existing in-cluster MinIO Secret; the GCS side uses Workload Identity (ADC) via its own KSA. No new key exists anywhere. Pinned digest, the same hardened pod, `rclone sync` (= `mc mirror --remove`). |
| D4  | Test restore     | **APPROVED: scratch namespace `ats-agent-restore-check`**, deleted afterwards and the deletion recorded.                                                                                                                                                                                                        |

Projects: the cluster, the GSAs and the WI pool live in `yavar-studio` (`$P`); the bucket lives in `atsiq-508808` (`$BP`). A GSA in one project can be granted on a bucket in another.

## M0. 08:00–08:30 IST: preconditions (read-only)

```bash
CTX=gke_yavar-studio_asia-south1_yavar-studio-cluster; NS=ats-agent-prod; P=yavar-studio; BP=atsiq-508808
k() { kubectl --context=$CTX -n $NS "$@"; }
kubectl --context=$CTX -n cnpg-system get deploy cnpg-controller-manager -o jsonpath='{.status.readyReplicas}{"\n"}'   # ≥1
kubectl --context=$CTX -n cnpg-system get deploy cnpg-controller-manager -o jsonpath='{.spec.template.spec.containers[0].image}{"\n"}'  # record CNPG version
k get cluster ats-agent-db -o jsonpath='{.status.phase} {.status.readyInstances}/{.status.instances} primary={.status.currentPrimary}{"\n"}'
#   expect: "Cluster in healthy state 2/2 primary=ats-agent-db-2"   (record the primary)
k get cluster ats-agent-db -o jsonpath='{.spec.primaryUpdateStrategy} {.spec.primaryUpdateMethod}{"\n"}'   # record (default: unsupervised restart)
k get cluster ats-agent-db -o jsonpath='{.spec.backup}{"\n"}'                                            # expect EMPTY
k get pods -l cnpg.io/cluster=ats-agent-db -o wide                                                       # both Running, 0 restarts; record restarts
k get scheduledbackup,backup 2>&1                                                                        # expect none
helm --kube-context=$CTX -n $NS history ats-agent --max 1                                                # record revision (98 on 10 Dec)
```

**STOP** if: the operator isn't ready, the Cluster isn't healthy 2/2, `spec.backup` isn't empty, or a pod has restarted
since Friday without explanation.

## M1. 08:30: can our account do the GCP side? (read-only)

```bash
gcloud auth list --filter=status:ACTIVE --format='value(account)'
gcloud container clusters describe yavar-studio-cluster --region asia-south1 --project $P \
  --format='value(workloadIdentityConfig.workloadPool)'          # expect "yavar-studio.svc.id.goog"; empty → STOP (D2), tell the reviewer
gcloud container node-pools list --cluster yavar-studio-cluster --region asia-south1 --project $P \
  --format='table(name,config.workloadMetadataConfig.mode)'       # expect GKE_METADATA on the pool running the DB pods
gcloud projects get-iam-policy $P --flatten=bindings --filter="bindings.members:$(gcloud config get account)" \
  --format='value(bindings.role)'                                  # our roles
```

Needed (the least set; a GCP admin can grant exactly these, or run M2 for us):

| For                                                        | Permission(s)                                                                      | Role that has it                                                                                          |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Create the backup service accounts (on `yavar-studio`)     | `iam.serviceAccounts.create`                                                       | `roles/iam.serviceAccountCreator`                                                                         |
| Bucket create/versioning/lifecycle/IAM (on `atsiq-508808`) | `storage.buckets.create`, `storage.buckets.update`, `storage.buckets.setIamPolicy` | `roles/storage.admin` (on project, or ask the admin to create the bucket and grant us bucket-level admin) |
| Bind WI (`workloadIdentityUser`) on the two GSAs           | `iam.serviceAccounts.setIamPolicy` on those GSAs                                   | `roles/iam.serviceAccountAdmin` (on those GSAs only)                                                      |

If any is missing: **stop the GCP part**, send this table to the reviewer with what's missing, and continue only with
what doesn't need it (nothing below does, except the dry renders).

## M2. 09:00: GCP side (WRITE, outside the cluster)

```bash
B=gs://ats-agent-backups                # D1
gcloud storage buckets create $B --project $BP --location asia-south1 --uniform-bucket-level-access --public-access-prevention   # WRITE
gcloud storage buckets update $B --versioning                                                        # WRITE (MinIO design)
cat > /tmp/lifecycle.json <<'JSON'
{"rule":[
 {"action":{"type":"Delete"},"condition":{"isLive":false,"daysSinceNoncurrentTime":30,"matchesPrefix":["minio/"]}},
 {"action":{"type":"Delete"},"condition":{"isLive":false,"daysSinceNoncurrentTime":1,"matchesPrefix":["cnpg/"]}}
]}
JSON
gcloud storage buckets update $B --lifecycle-file=/tmp/lifecycle.json && rm /tmp/lifecycle.json      # WRITE
# No retention policy, no bucket lock: candidate erasure must stay possible (#66).

gcloud iam service-accounts create ats-agent-db-backup   --project $P --display-name "ats-agent DB backups (CNPG)"     # WRITE
gcloud iam service-accounts create ats-agent-minio-backup --project $P --display-name "ats-agent MinIO mirror"         # WRITE
for sa in ats-agent-db-backup ats-agent-minio-backup; do
  gcloud storage buckets add-iam-policy-binding $B --member="serviceAccount:$sa@$P.iam.gserviceaccount.com" \
    --role=roles/storage.objectAdmin                                                                   # WRITE (bucket only)
done
gcloud iam service-accounts add-iam-policy-binding ats-agent-db-backup@$P.iam.gserviceaccount.com \
  --role roles/iam.workloadIdentityUser --member "serviceAccount:$P.svc.id.goog[$NS/ats-agent-db]"     # WRITE (D2: CNPG's SA = cluster name)
gcloud iam service-accounts add-iam-policy-binding ats-agent-minio-backup@$P.iam.gserviceaccount.com \
  --role roles/iam.workloadIdentityUser --member "serviceAccount:$P.svc.id.goog[$NS/ats-agent-minio-backup]"   # WRITE (D3: the mirror's KSA)
```

Expected: each command prints the created resource; `gcloud storage buckets describe $B --format='value(versioning,lifecycle)'`
shows versioning enabled and both rules; `--format='value(iamConfiguration.publicAccessPrevention)'` = `enforced`.

## M3. 09:30: the mirror's KSA (WRITE, in the cluster; no Secret, no key)

```bash
k create serviceaccount ats-agent-minio-backup                                                          # WRITE
k annotate serviceaccount ats-agent-minio-backup \
  iam.gke.io/gcp-service-account=ats-agent-minio-backup@$P.iam.gserviceaccount.com                       # WRITE
# + the Helm ownership labels/annotations (as in M5), so the cut-over upgrade adopts it
```

## M4. 10:00: DB archiving: patch the `Cluster` (WRITE; rolls pods)

The refactored chart PR (**#TBD**, see "Chart parity" below) renders this exact `spec.backup`; apply it now with a merge
patch. Nothing else in the spec changes.

```bash
k get cluster ats-agent-db -o yaml > /tmp/cutover/cluster-before.yaml                                  # record
k patch cluster ats-agent-db --type merge -p '{
  "spec": {
    "serviceAccountTemplate": {"metadata": {"annotations": {"iam.gke.io/gcp-service-account": "ats-agent-db-backup@yavar-studio.iam.gserviceaccount.com"}}},
    "backup": {
      "barmanObjectStore": {
        "destinationPath": "gs://ats-agent-backups/cnpg/ats-agent-db",
        "googleCredentials": {"gkeEnvironment": true},
        "wal":  {"compression": "gzip"},
        "data": {"compression": "gzip"}
      },
      "retentionPolicy": "30d"
    }
  }
}'                                                                                                      # WRITE
```

Watch (every 30 s, up to 15 min):

```bash
k get pods -l cnpg.io/cluster=ats-agent-db -o custom-columns=NAME:.metadata.name,ROLE:.metadata.labels.cnpg\\.io/instanceRole,READY:.status.containerStatuses[0].ready,RESTARTS:.status.containerStatuses[0].restartCount
k get cluster ats-agent-db -o jsonpath='{.status.phase} primary={.status.currentPrimary}{"\n"}'
```

Expected: archive_mode needs a restart. CNPG restarts the **standby first**, then the primary
(`primaryUpdateMethod` from M0: `restart` = in place, `switchover` = the standby becomes primary). Either is expected
**once**. The app sees one short write blip (seconds).

**STOP and roll back** (`kubectl patch … --type json -p '[{"op":"remove","path":"/spec/backup"}]'`) if:

- the Cluster isn't back to `Cluster in healthy state` 2/2 within 15 min;
- the primary restarts **more than once**, or a pod CrashLoops;
- `https://www.scouts.yavar.ai/healthz` isn't 200 for more than 1 min.

## M5. 10:20: WAL archiving and the first base backup

```bash
k get cluster ats-agent-db -o jsonpath='{.status.conditions[?(@.type=="ContinuousArchiving")].status} {.status.conditions[?(@.type=="ContinuousArchiving")].message}{"\n"}'  # True
gcloud storage ls gs://ats-agent-backups/cnpg/ats-agent-db/ats-agent-db/wals/ | tail -3              # WAL files appear
```

Then the ScheduledBackup (WRITE), applied **with Helm's ownership labels and annotations**, so the cut-over upgrade
adopts it instead of failing with "cannot be imported":

```yaml
apiVersion: postgresql.cnpg.io/v1
kind: ScheduledBackup
metadata:
  name: ats-agent-db-nightly
  namespace: ats-agent-prod
  labels:
    app.kubernetes.io/name: ats-agent
    app.kubernetes.io/instance: ats-agent
    app.kubernetes.io/managed-by: Helm
    app.kubernetes.io/part-of: ats-agent
    app.kubernetes.io/component: postgres-backup
  annotations:
    meta.helm.sh/release-name: ats-agent
    meta.helm.sh/release-namespace: ats-agent-prod
spec:
  schedule: "0 0 3 * * *" # 03:00 UTC = 08:30 IST
  backupOwnerReference: self
  cluster: { name: ats-agent-db }
  immediate: true # first base backup now
```

```bash
k apply -f scheduledbackup.yaml                                                                         # WRITE
k get backup -w            # expect one Backup → phase "completed" (size ~ DB 700 MB, minutes)
```

**STOP** if the Backup ends `failed`: read `k describe backup <name>`. The likely causes are WI or IAM. Archiving
can stay on; fix the cause, then `k delete backup <name>` and re-run with `cnpg backup` / a manual `Backup`.

## M6. 11:00: MinIO mirror with rclone (WRITE; D3)

The CronJob as the chart will render it after M8 (`templates/minio-backup.yaml`, switched from `mc` to rclone), with
the Helm labels/annotations above:

- image `rclone/rclone:1.68.2@sha256:74c51b8817e5431bd6d7ed27cb2a50d8ee78d77f6807b72a41ef6f898845942b`;
- `serviceAccountName: ats-agent-minio-backup` (WI, M3); the same hardened pod as #123 (non-root, read-only root FS,
  no privilege escalation, all capabilities dropped, `/tmp` emptyDir, `concurrencyPolicy: Forbid`);
- remotes from env only, no config file: `RCLONE_CONFIG_SRC_TYPE=s3`, `…_PROVIDER=Minio`, `…_ENDPOINT=http://ats-agent-minio:9000`,
  `…_ACCESS_KEY_ID`/`…_SECRET_ACCESS_KEY` from the existing MinIO Secret (secretKeyRef); `RCLONE_CONFIG_DST_TYPE=google cloud storage`,
  `…_ENV_AUTH=true`, `…_BUCKET_POLICY_ONLY=true`;
- command `rclone sync src:<minio bucket> dst:ats-agent-backups/minio/ --checksum --stats-one-line -v`
  (`sync` deletes on the destination what MinIO no longer has, as `mc mirror --remove` did; versioning keeps those 30 days).

```bash
k apply -f minio-backup-cronjob.yaml                                                                    # WRITE
k create job --from=cronjob/ats-agent-minio-backup ats-agent-minio-backup-first                       # WRITE (one run)
k wait --for=condition=complete job/ats-agent-minio-backup-first --timeout=60m
k logs job/ats-agent-minio-backup-first | tail -5                                                       # expect 0 errors
gcloud storage du -s gs://ats-agent-backups/minio/          # ≈ MinIO used size
```

Object count check: `rclone size src:<bucket>` vs `rclone size dst:ats-agent-backups/minio/` (one-off pod, same image,
same KSA), plus `rclone check src: dst: --one-way`. Counts must match and `check` report 0 differences. **STOP** if not.

## M7. 12:00: test restore (WRITE in a scratch namespace; D4)

```bash
kubectl --context=$CTX create namespace ats-agent-restore-check                                        # WRITE
# KSA for WI in the scratch namespace + a READ-ONLY role on the bucket for the restore:
gcloud iam service-accounts add-iam-policy-binding ats-agent-db-backup@$P.iam.gserviceaccount.com \
  --role roles/iam.workloadIdentityUser --member "serviceAccount:$P.svc.id.goog[ats-agent-restore-check/ats-agent-db-restore]"  # WRITE (removed after)
```

```yaml
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata: { name: ats-agent-db-restore, namespace: ats-agent-restore-check }
spec:
  instances: 1
  imageName: ghcr.io/cloudnative-pg/postgresql:16.4
  storage: { size: 10Gi, storageClass: standard-rwo }
  serviceAccountTemplate:
    metadata:
      {
        annotations:
          {
            iam.gke.io/gcp-service-account: ats-agent-db-backup@yavar-studio.iam.gserviceaccount.com,
          },
      }
  bootstrap: { recovery: { source: ats-agent-db } }
  externalClusters:
    - name: ats-agent-db
      barmanObjectStore:
        destinationPath: gs://ats-agent-backups/cnpg/ats-agent-db
        googleCredentials: { gkeEnvironment: true }
        wal: { compression: gzip }
```

Checks once it's healthy: the same row counts as prod for 5 key tables (read-only `select count(*)` on both; record the
counts only), `select name from pg_migrations order by name desc limit 1` matches, and the `vector` extension is present.
Then delete: `kubectl delete namespace ats-agent-restore-check` and remove the WI binding (**WRITE**). The restored copy
holds candidate PII; it lives only for the check, inside the cluster.

## M8. Chart parity (constraint 4), a PR the same day

The refactored chart must render **exactly** what M4–M6 applied, or the cut-over upgrade would change or remove it:

- `templates/postgres-cnpg.yaml`: support `postgres.backup.workloadIdentity.gcpServiceAccount` → renders
  `googleCredentials: { gkeEnvironment: true }` and `serviceAccountTemplate` annotations (else the existing secret form).
- `templates/minio-backup.yaml` (#123's template): `mc` → rclone exactly as M6 (image digest, KSA via
  `minio.backup.serviceAccountName`, env remotes, `rclone sync`); drop the HMAC Secret reference; keep the hardened pod.
- `values-prod.yaml`: `postgres.backup.enabled: true`, `destinationPath: gs://ats-agent-backups/cnpg/ats-agent-db`,
  `workloadIdentity.gcpServiceAccount: ats-agent-db-backup@yavar-studio.iam.gserviceaccount.com`;
  `minio.backup.enabled: true`, `destination: ats-agent-backups/minio/`.
- CI asserts the prod render contains the backup block, the ScheduledBackup and the mirror CronJob.
- Proof before merge: render the Cluster / ScheduledBackup / CronJob and diff them against `kubectl get -o yaml` of
  the live objects (read-only): **no field differences** except server-set fields.
- Runbook §5 adoption list grows by 2: + `CronJob/ats-agent-minio-backup`, `ServiceAccount/ats-agent-minio-backup` (the ScheduledBackup is created
  already labelled/annotated in M5, so it needs no extra step; check both anyway).

## Rollback notes (go into the Tuesday run sheet §10)

- Before cut-over: archiving off = remove `/spec/backup` (JSON patch above). Bucket contents stay and age out.
- **After cut-over, a `helm rollback` to the live revision (98) would REMOVE the backup block, the ScheduledBackup and
  the mirror CronJob** (they're not in the live chart's manifest). Re-apply M4–M6 straight after any rollback.

## What gets recorded (evidence/cutover-tests-RC.md)

Times; the primary before and after; restarts; the `ContinuousArchiving` status; the Backup name and size;
the mirror's object count on both sides and the `rclone check` result; that no HMAC or key file was created; the restore check's counts; the scratch namespace's deletion; the WI
binding's removal. No names, emails or CV text.
