# n8n

n8n runs from the [community-charts n8n chart](https://community-charts.github.io/helm-charts)
(ArgoCD Application [n8n](../../../argocd-apps/n8n.yml), values in [values.yml](./values.yml)),
pinned to `hl-worker-01`. Database: SQLite.

## Access

- **Editor:** `https://n8n.edusim.lucas-festung.dynv6.net` through
  [edusim-gateway](../../infrastructure/edusim-gateway/README.md) (NetBird only, Let's Encrypt).
  `N8N_EDITOR_BASE_URL`, `WEBHOOK_URL`, `N8N_HOST`, `N8N_PROTOCOL=https` point there,
  `N8N_PROXY_HOPS=1` trusts the gateway's `X-Forwarded-*`. The session cookie is `Secure`
  (`N8N_SECURE_COOKIE=true`), so the browser login works only on that https URL.
- **LAN NodePort `30712`** (plain HTTP): webhooks and the public API (API key) as before; a browser
  login there does not keep its session any more.

## Data

`/home/node/.n8n` (SQLite database `database.sqlite`, `config`, community nodes, git folder) is on the
PVC `n8n-main-persistence` (`local-path`, 5Gi, on `hl-worker-01`). The PVC carries
`argocd.argoproj.io/sync-options: Delete=false,Prune=false`, so ArgoCD never deletes it.

> [!WARNING]
> Until December 2026 this directory lived on the container overlay: every pod replacement (for
> example the ArgoCD sync after a merge) wiped all workflows, credentials, users and executions.
> That happened on 2026-12-08. If the PVC is ever lost, restore from a backup (below).

Check that the data is on the PVC:

```bash
kubectl -n automation get pvc n8n-main-persistence
kubectl -n automation exec deploy/n8n -- df -h /home/node/.n8n
```

The Deployment uses `strategy: Recreate`, so two n8n processes never open the same SQLite file.

## Encryption key

n8n encrypts every stored credential with `N8N_ENCRYPTION_KEY`. It comes from the Secret
`n8n-encryption-key`, unsealed from [sealed-secrets/n8n-encryption-key-sealed.yml](./sealed-secrets/n8n-encryption-key-sealed.yml)
and wired through `existingEncryptionKeySecret` in [values.yml](./values.yml). The key exists nowhere
in plain text in git.

Before this, the chart generated the key with Helm `lookup`, which ArgoCD cannot run: every sync
rendered a new random key (the app was always OutOfSync).

- Without the key, credentials in a database or backup cannot be decrypted. Keep a copy outside the
  cluster: the sealed-secrets controller key is the only other way to recover it.
- The key also sits in `/home/node/.n8n/config`; n8n refuses to start if it differs from the env var.
  Restore backups only with the same key.
- Rotate only together with an empty database (command in the header of the SealedSecret file).

Back up the key into Bitwarden (needs an unlocked `bw` session in `BW_SESSION`). The key goes from the
cluster straight into `bw` and is never shown on the terminal:

```bash
kubectl -n automation get secret n8n-encryption-key -o jsonpath='{.data.N8N_ENCRYPTION_KEY}' \
  | base64 -d \
  | jq -Rs '{type: 2, secureNote: {type: 0}, name: "homelab n8n N8N_ENCRYPTION_KEY", notes: .}' \
  | bw encode | bw create item > /dev/null && echo "stored in Bitwarden"
```

Compare the stored key with the cluster without printing either (first 12 hex digits of the sha256):

```bash
kubectl -n automation get secret n8n-encryption-key -o jsonpath='{.data.N8N_ENCRYPTION_KEY}' | base64 -d | sha256sum | cut -c1-12
bw get notes "homelab n8n N8N_ENCRYPTION_KEY" | tr -d '\n' | sha256sum | cut -c1-12
```

## Backup

ArgoCD Application [n8n-backup](../../../argocd-apps/n8n-backup.yml), manifests in
[../n8n-backup](../n8n-backup):

- CronJob `n8n-backup`, every day at 2:30 (Europe/Berlin). It mounts the n8n PVC directly (both
  volumes are on `hl-worker-01`), copies the live database with `sqlite3 .backup` (consistent while
  n8n writes), runs `PRAGMA integrity_check` on the copy, and writes
  `/backup/archives/n8n-YYYYMMDD-HHMMSS.tar.gz` to the PVC `n8n-backup`.
- An archive holds `database.sqlite` (the copy) and everything else in `/home/node/.n8n` except the
  live database files and the event logs. It includes `config`, which contains the encryption key:
  treat archives like the key.
- Retention: archives older than 30 days are deleted.
- The backup PVC is on the same disk as n8n. It protects against pod/PVC mistakes and broken
  databases, not against losing `hl-worker-01`. Copy archives off the node for that (below).

Run a backup now:

```bash
kubectl -n automation create job --from=cronjob/n8n-backup n8n-backup-manual-$(date +%s)
kubectl -n automation get jobs | grep n8n-backup
kubectl -n automation logs job/<job-name>
```

List or copy archives with the helper pod (not synced by ArgoCD):

```bash
kubectl apply -f src/k8s/apps/automation/n8n-backup/manual/backup-helper.yml
kubectl -n automation wait --for=condition=Ready pod/n8n-backup-helper
kubectl -n automation exec n8n-backup-helper -- ls -lh /backup/archives
kubectl -n automation cp n8n-backup-helper:/backup/archives/<archive>.tar.gz ./<archive>.tar.gz
```

## Restore

ArgoCD self-heals the Deployment, so scaling n8n to 0 does not stick. Restore the database online
with `sqlite3 .restore` (takes the database lock), then replace the pod so n8n reloads everything.
The backup must come from an instance with the same encryption key.

```bash
# 1) Helper pod: backup PVC at /backup, n8n PVC at /source
kubectl apply -f src/k8s/apps/automation/n8n-backup/manual/backup-helper.yml
kubectl -n automation wait --for=condition=Ready pod/n8n-backup-helper

# 2) Pick and unpack an archive
kubectl -n automation exec n8n-backup-helper -- ls -lh /backup/archives
kubectl -n automation exec n8n-backup-helper -- sh -c \
  'rm -rf /tmp/restore && mkdir /tmp/restore && tar -xzf /backup/archives/<archive>.tar.gz -C /tmp/restore'

# 3) The key in the archive must match the current one (prints only "match" or "MISMATCH")
kubectl -n automation exec n8n-backup-helper -- sh -c \
  'cmp -s /tmp/restore/config /source/config && echo match || echo MISMATCH'

# 4) Restore the database into the live file, and the other files (nodes, git) next to it
kubectl -n automation exec n8n-backup-helper -- sh -c \
  'sqlite3 -cmd ".timeout 60000" /source/database.sqlite ".restore /tmp/restore/database.sqlite" \
   && tar -xzf /backup/archives/<archive>.tar.gz -C /source --exclude=database.sqlite --exclude=./config'

# 5) Restart n8n on the restored data and clean up
kubectl -n automation delete pod -l app.kubernetes.io/name=n8n,app.kubernetes.io/component=main
kubectl -n automation rollout status deploy/n8n
kubectl -n automation delete pod n8n-backup-helper
```

If step 3 says `MISMATCH`, the backup was made with another key: its credentials cannot be decrypted
with the current one. Recover the old key first (Bitwarden) and seal it as `n8n-encryption-key`.

## Secrets as env vars

`main.extraSecretNamesForEnvFrom` in [values.yml](./values.yml):

- `n8n-owner`: applied by hand with [scripts/apply-n8n-secrets.sh](../../../../../scripts/apply-n8n-secrets.sh)
- `n8n-hetzner-alert`: SealedSecret in [sealed-secrets/](./sealed-secrets)
- `n8n-security-feed`: SealedSecret in [sealed-secrets/](./sealed-secrets) (Discord webhook of the EduSim
  security channel and the read-only Harbor robot account; the workflows reach Harbor in-cluster at
  `http://harbor.platform.svc.cluster.local`, and Harbor calls n8n at
  `http://n8n.automation.svc.cluster.local:5678/webhook/harbor-scan`)

- `n8n-security-breaches`: SealedSecret in [sealed-secrets/](./sealed-secrets) (Discord webhook of the EduSim
  breaches channel)
- `n8n-apartment-hunt`: SealedSecret in [sealed-secrets/](./sealed-secrets) (Discord webhooks of the apartment and the favourites channel,
  workflow [Apartment hunt Linz](./apartment-hunt/README.md))

A changed Secret does not restart the pod: `kubectl -n automation rollout restart deploy/n8n`.

## Workflows

Workflow JSON lives in [workflows/](./workflows). n8n does not import it on its own: after a fresh
database, import it again (UI or public API).

`workflows/apartment-hunt-linz.json` is generated by [apartment-hunt/build.mjs](./apartment-hunt/build.mjs): change
[apartment-hunt/config.js](./apartment-hunt/config.js) or the logic, rebuild and run the tests (see
[apartment-hunt/README.md](./apartment-hunt/README.md)), then import it again.
