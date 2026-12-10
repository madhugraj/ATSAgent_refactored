# Production data protection (ats-agent-db + MinIO): apply runbook

**Status: PLAN ONLY. Applying any step needs the product owner's explicit OK.**

Target (checked read-only 2026-12-09, prod-catch-up.md §0): the CloudNativePG
cluster **`ats-agent-db`** in namespace **`ats-agent-prod`** (cluster
`yavar-studio-cluster`). It has 2 instances already, PG 16.4, 10Gi `standard-rwo`.
**There's no `spec.backup` and there are no Backup or ScheduledBackup objects.**
The Cluster is rendered by the Helm release `ats-agent`, so every change goes
through the chart and `helm upgrade`, never `kubectl patch` or `apply`.

The old `atsiq/atsiq-db` (the earlier target of this PR) isn't production any
more and is out of scope.

## What this buys

| Before                            | After                                                          |
| --------------------------------- | -------------------------------------------------------------- |
| No backup settings, no backups    | WAL archiving to object storage from the moment §2 lands       |
| 2 instances (one cluster's disks) | Same, plus off-cluster recovery from the bucket                |
| No scheduled backups              | Nightly base backup, first one immediate (§4)                  |
| —                                 | 30d retention, **unlocked** (candidate erasure stays possible) |

## §0. Before the window

- Product owner OK, and the bucket confirmed (default `gs://atsiq/cnpg/ats-agent-db`).
- **The CNPG operator (`cnpg-system`) is scaled to zero 9 PM–8 AM IST and at
  weekends** (live deployment doc). Run §2–§4 in working hours only.
- Chart change merged (chart: `infra/helm/ats-agent`). It
  adds the `backup:` block from `10-db-cluster-backup.yaml` to
  `templates/postgres-cnpg.yaml` and `20-db-scheduled-backup.yaml.tmpl` (a Helm template, hence the extension) as
  `templates/postgres-scheduled-backup.yaml`. With `postgres.backup.enabled: false`
  (the default), `helm template` must render the Cluster **byte-identical** to
  today's. Prove that with `helm diff` / `helm template` against
  `helm -n ats-agent-prod get values ats-agent`.

## §1. One-time: the GCS credential (least privilege)

```bash
gcloud iam service-accounts create ats-agent-db-backup --project=yavar-studio
gcloud storage buckets add-iam-policy-binding gs://atsiq \
  --member="serviceAccount:ats-agent-db-backup@yavar-studio.iam.gserviceaccount.com" \
  --role=roles/storage.objectAdmin
gcloud iam service-accounts keys create /tmp/ats-agent-db-backup-sa.json \
  --iam-account=ats-agent-db-backup@yavar-studio.iam.gserviceaccount.com
kubectl -n ats-agent-prod create secret generic ats-agent-db-backup-gcs \
  --from-file=gcsCredentials=/tmp/ats-agent-db-backup-sa.json
rm /tmp/ats-agent-db-backup-sa.json
```

(Workload Identity on the CNPG service account is the keyless alternative, if
the product owner prefers it.)

## §2. Turn on WAL archiving (helm upgrade)

Set in `values-prod.yaml`: `postgres.backup.enabled: true`. Then:

```bash
helm -n ats-agent-prod diff upgrade ats-agent infra/helm/ats-agent -f values-prod.yaml   # review: only spec.backup + ScheduledBackup
helm -n ats-agent-prod upgrade ats-agent infra/helm/ats-agent -f values-prod.yaml
```

CNPG restarts the instances to enable archiving (rolling, standby first, then
a switchover). Expect one brief primary change.

## §3. Verify WAL archiving

```bash
kubectl -n ats-agent-prod get cluster ats-agent-db \
  -o jsonpath='{.status.conditions[?(@.type=="ContinuousArchiving")].status}'   # True
gcloud storage ls gs://atsiq/cnpg/ats-agent-db/ats-agent-db/wals/ | tail -3
```

## §4. Nightly base backup

It's rendered by the same upgrade. Check the first (immediate) one:

```bash
kubectl -n ats-agent-prod get scheduledbackup,backup
```

## §5. Verify a restore (quarterly)

Point-in-time restore into a NEW cluster in a scratch namespace. Never restore in place:

```yaml
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata: { name: ats-agent-db-restore, namespace: ats-agent-restore-check }
spec:
  instances: 1
  bootstrap:
    recovery:
      source: ats-agent-db
  externalClusters:
    - name: ats-agent-db
      barmanObjectStore:
        destinationPath: "gs://atsiq/cnpg/ats-agent-db"
        googleCredentials:
          secret: { name: ats-agent-db-backup-gcs, key: gcsCredentials }
        wal: { compression: gzip }
```

## Rollback

Set `postgres.backup.enabled: false` and run `helm upgrade`. Archiving stops
and the objects already in the bucket stay.

---

# MinIO object storage (ats-agent-minio): backup plan

**Status: PLAN ONLY.** Ruling 28. The product owner decides together with the DB plan above.

Target (inventory, prod-catch-up.md §0b): Deployment `ats-agent-minio` (`pgsty/minio`), Service `:9000`, and
PVC `ats-agent-minio` (20Gi `standard-rwo`, a single zonal disk). It holds the CV vault, templates and brand
logos; the app reaches it through `S3_*`. **There is no backup today.** Losing the disk loses every stored CV
file. The chart renders it since #113 (`minio.enabled` in values-prod).

## Options

|                       | A. Nightly `mc mirror` to GCS (**recommended**)                         | B. CSI VolumeSnapshot schedule                                           |
| --------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Where the copy lives  | `gs://atsiq/minio/` (off-cluster, same bucket family as the DB)         | GCE disk snapshots, same project                                         |
| Consistency           | Object-level, so each object is whole                                   | Crash-consistent disk image                                              |
| Restore               | `mc mirror` back into any MinIO, or read the files directly             | Recreate the PVC from a snapshot (whole volume only)                     |
| Erasure (plan rule 7) | `--remove` propagates deletes; versioning keeps them 30 days, then gone | A deleted CV survives in every snapshot until it expires                 |
| Extra moving parts    | One CronJob, a GCS HMAC key                                             | VolumeSnapshotClass and a snapshot scheduler (none in the cluster today) |

A wins: the copy is off-cluster and readable without MinIO, and erasure stays exact. B can be added later as
fast whole-volume restore.

## A, in detail (chart-native, off by default)

1. **Bucket (one-time, product owner OK):** object versioning on `gs://atsiq`, plus a lifecycle rule that
   **deletes noncurrent versions after 30 days** under the `minio/` prefix. Retention stays **unlocked**: no
   bucket lock or retention policy, so candidate erasure is possible. After an erasure in MinIO, the next mirror
   removes the object, and its noncurrent version is gone within 30 days. That matches the DB's `30d`.
   ```bash
   gcloud storage buckets update gs://atsiq --versioning
   # lifecycle.json: {"rule":[{"action":{"type":"Delete"},
   #   "condition":{"isLive":false,"daysSinceNoncurrentTime":30,"matchesPrefix":["minio/"]}}]}
   gcloud storage buckets update gs://atsiq --lifecycle-file=lifecycle.json
   ```
2. **Credential (least privilege):** a service account with `roles/storage.objectAdmin` on `gs://atsiq` only,
   plus an **HMAC key** for GCS's S3 interop. Stored as Secret `ats-agent-minio-backup` (`GCS_ACCESS_KEY`,
   `GCS_SECRET_KEY`), created by hand like the other secrets. The MinIO root credentials come from the existing
   `ats-agent-minio` secret.
3. **CronJob** (chart template `templates/minio-backup.yaml`, rendered only when
   `minio.enabled && minio.backup.enabled`; default false). Nightly at 03:30 UTC, after the DB base backup:
   ```sh
   mc alias set src http://ats-agent-minio:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD"
   mc alias set dst https://storage.googleapis.com "$GCS_ACCESS_KEY" "$GCS_SECRET_KEY"
   mc mirror --overwrite --remove src/ dst/atsiq/minio/
   ```
   Image `minio/mc` pinned by digest, `concurrencyPolicy: Forbid`, `backoffLimit: 1`, seccomp `RuntimeDefault`,
   drop `NET_RAW`, no service-account token. Egress is only to MinIO and `storage.googleapis.com`.
4. **Verify (after the first run):** `gcloud storage du -s gs://atsiq/minio/` is about the same as
   `mc du src/`, and an object count check on both sides.
5. **Restore drill (quarterly, with the DB drill in §5):** start a scratch MinIO in `ats-agent-restore-check`,
   `mc mirror dst/atsiq/minio/ scratch/`, open three CVs from it. Never restore over the live PVC.

Rollback: `minio.backup.enabled: false`. The copies in GCS stay and age out under the lifecycle rule.

Before cut-over (Phase 10 runbook): run one **fresh** backup of each store and check it (DB §3/§4, MinIO A.4).
