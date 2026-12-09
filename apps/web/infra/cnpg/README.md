# Production database protection (ats-agent-db): apply runbook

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
- Chart change merged (after the sync carries the chart into this repo). It
  adds the `backup:` block from `10-cluster-backup.yaml` to
  `templates/postgres-cnpg.yaml` and `20-scheduled-backup.yaml.tmpl` (a Helm template, hence the extension) as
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
helm -n ats-agent-prod diff upgrade ats-agent <chart> -f values-prod.yaml   # review: only spec.backup + ScheduledBackup
helm -n ats-agent-prod upgrade ats-agent <chart> -f values-prod.yaml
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
