# Harbor

[Harbor](https://goharbor.io/) container registry, deployed via the
[official Helm chart](https://github.com/goharbor/harbor-helm) through
[`../../../argocd-apps/harbor.yml`](../../../argocd-apps/harbor.yml) (ArgoCD `Application`,
chart values from this directory's [`values.yml`](./values.yml)).

## Access

No public ingress. Two ways in (registry clients only through the second, see "Which address for what"):

- **LAN:** UI and REST API on the NodePort `http://<worker-node-ip>:30002` (main
  [README](../../../../../README.md)'s "Managing internal communication" table).
- **Company EduSim and me through NetBird:** `https://harbor.edusim.lucas-festung.dynv6.net`,
  served only by [edusim-gateway](../../infrastructure/edusim-gateway/README.md) (TLS, Let's
  Encrypt). Resolves to the gateway's ClusterIP only through NetBird DNS (and on the nodes, below);
  public DNS points at the home IP, where the main traefik answers 404 for it.

Admin login (`admin`, password: see `harbor-admin-password` Secret below - **not** the chart's
documented default `Harbor12345`, that only lasted the first ~15 minutes before this was locked
down, see "What Was Broken" below) is for cluster administration only: creating projects,
creating user accounts, rotating secrets. Not for day-to-day pushing - see "Pushing images"
below for that.

### Which address for what

`externalURL` (`values.yml`) is `https://harbor.edusim.lucas-festung.dynv6.net`. For registry
clients only its scheme counts: an unauthenticated request gets `401` with
`WWW-Authenticate: Bearer realm="https://<Host the client used>/service/token"`, and the client
(Docker, containerd) fetches its token there. On the plain-HTTP NodePort that is
`https://<worker-node-ip>:30002/...`, a TLS request to an HTTP port, so **registry clients must
use the company hostname**; the UI and the REST API do not use the realm and keep working on the
NodePort.

| Client | Address | How it gets there |
| ------ | ------- | ----------------- |
| Company devices | `harbor.edusim.lucas-festung.dynv6.net` | NetBird (routing peer pod, NetBird DNS -> gateway ClusterIP) |
| My machine, `docker login`/`push` | `harbor.edusim.lucas-festung.dynv6.net` | NetBird connected (I am in the company's `team`); without NetBird no push |
| Talos nodes, image pulls (homelab-brain) | `harbor.edusim.lucas-festung.dynv6.net` | host entry -> `10.96.0.100` in [`src/talos/worker_nodes.tf`](../../../../talos/worker_nodes.tf), the nodes reach ClusterIPs via kube-proxy; pull secret for that hostname ([homelab-brain README](../../services/homelab-brain/README.md#pull-secret-also-not-committed)) |
| Browser, `curl` to the API on the LAN | `http://<worker-node-ip>:30002` | NodePort, unchanged |

The UI shows `harbor.edusim...` in its `docker push` hints and links.

### Pushing images from your local machine

With NetBird connected. TLS with a real certificate, so Docker needs no `insecure-registries`
entry any more (an existing `<worker-node-ip>:30002` entry can go):

```bash
docker login harbor.edusim.lucas-festung.dynv6.net   # your personal account, not admin
```

Setup steps, then a normal `docker build`/`push`.

**1. Create the project.** Pushing doesn't auto-create it:

```bash
curl -u admin:<harbor-admin-password> -X POST \
  http://<worker-node-ip>:30002/api/v2.0/projects \
  -H "Content-Type: application/json" \
  -d '{"project_name": "homelab-brain", "public": false}'
```

**2. Get a personal account.** Push with your own Harbor user, not the `admin` account -
`admin` is for cluster administration (creating projects, rotating secrets), not day-to-day
pushing. There's no self-service signup by design - ask whoever administers Harbor (currently:
ask me) to create an account and add it as a project member. Done as `admin` via:

```bash
# Create the user
curl -u admin:<harbor-admin-password> -X POST \
  http://<worker-node-ip>:30002/api/v2.0/users \
  -H "Content-Type: application/json" \
  -d '{"username": "<their-username>", "email": "<their-email>", "password": "<their-password>", "realname": "<their-name>"}'

# Grant push access on the homelab-brain project (role_id 2 = Developer - push/pull,
# no delete; use 3 for Maintainer if they also need to delete images)
curl -u admin:<harbor-admin-password> -X POST \
  http://<worker-node-ip>:30002/api/v2.0/projects/homelab-brain/members \
  -H "Content-Type: application/json" \
  -d '{"role_id": 2, "member_user": {"username": "<their-username>"}}'
```

This is for a human pushing from their own machine. For something automated pulling images
(a Deployment's `imagePullSecrets`, CI, etc.), use a **Robot Account** instead, not a personal
user - scoped to exactly the permission needed (usually pull-only) and independently revocable.
See [`homelab-brain`'s README](../../services/homelab-brain/README.md#pull-secret-also-not-committed)
for the exact commands.

**Naming scheme**: `<registry>/<project>/<repository>:<tag>`. Project = access-control/quota
boundary, one per app (`homelab-brain`, not one Harbor project per image). Repository = image
name inside the project - keep it short since the project already scopes it (`api`, not
`homelab-brain-api`). Tag with the git short SHA for traceability rather than relying only on
`:latest` (mutable, not traceable to a commit) - push both, `:latest` as a floating convenience
pointer alongside the immutable SHA tag:

```bash
cd src/HomelabBrain
SHA=$(git rev-parse --short HEAD)
docker build -f HomelabBrain.Api/Dockerfile \
  -t harbor.edusim.lucas-festung.dynv6.net/homelab-brain/api:$SHA \
  -t harbor.edusim.lucas-festung.dynv6.net/homelab-brain/api:latest \
  .
docker login harbor.edusim.lucas-festung.dynv6.net  # your personal account, not admin
docker push harbor.edusim.lucas-festung.dynv6.net/homelab-brain/api:$SHA
docker push harbor.edusim.lucas-festung.dynv6.net/homelab-brain/api:latest
```

Build context must be `src/HomelabBrain/` (not `HomelabBrain.Api/`) - the Dockerfile `COPY`s
sibling projects it references, which only works if they're inside the build context. See
[`HomelabBrain.Api/Dockerfile`](../../../../HomelabBrain/HomelabBrain.Api/Dockerfile)'s own
top comment for both invocation forms (from repo root vs. from `src/HomelabBrain/`).

## Secrets

Two values the Helm chart needs are real secrets, referenced by name only in `values.yml`
(`existingSecretAdminPassword`, `existingSecretSecretKey`) - the actual values live as
[Sealed Secrets](../../../../../README.md#secrets-management), committed (encrypted) at
[`sealed-secrets/`](./sealed-secrets), applied via the third `sources[]` entry in
[`harbor.yml`](../../../argocd-apps/harbor.yml) (the ArgoCD `Application`, not the
[Sealed Secrets controller](../../infrastructure/sealed-secrets)). To rotate either, or seed a
fresh cluster from scratch:

```bash
kubectl create secret generic harbor-secret-key -n platform \
  --from-literal=secretKey="<16-char random string>" --dry-run=client -o yaml \
  | kubeseal --controller-name=sealed-secrets --controller-namespace=sealed-secrets \
      --format yaml > sealed-secrets/harbor-secret-key-sealed.yml

kubectl create secret generic harbor-admin-password -n platform \
  --from-literal=HARBOR_ADMIN_PASSWORD="<random password>" --dry-run=client -o yaml \
  | kubeseal --controller-name=sealed-secrets --controller-namespace=sealed-secrets \
      --format yaml > sealed-secrets/harbor-admin-password-sealed.yml
```

`secretKey` **must be exactly 16 characters** (chart requirement - it's an AES key). It encrypts
sensitive data at rest (registry replication credentials, robot account secrets, OIDC/LDAP
secrets). Both values are only read by Harbor **once, on first database initialization** -
changing the Secret or `values.yml` afterward has no effect on an already-bootstrapped database:

- **Admin password**: change it live instead, via the UI (Administration -> Users -> root user ->
  Change Password) or `PUT /api/v2.0/users/{id}/password`. No redeploy needed - the Helm value
  only ever seeded the *initial* password.
- **secretKey**: no live rotation API. To change it on a database with real data: note/re-enter
  anything encrypted with it (replication endpoint credentials, robot account secrets, OIDC/LDAP
  secrets) *before* rotating, swap the Secret, restart `harbor-core`, then re-save those so they
  get re-encrypted under the new key. Disruptive to those integrations specifically, not a full
  wipe.

Both `SealedSecret`s sync automatically along with everything else in `harbor.yml` - no separate
manual step, unlike before. One real caveat: they only decrypt against the *same*
[Sealed Secrets](../../infrastructure/sealed-secrets) controller keypair they were encrypted
with. A genuinely fresh cluster (new controller, new keypair) can't decrypt these committed files
at all until the old keypair is restored too - see the key-backup note in the main README's
Secrets Management section. Without a matching key, Harbor's `core`/`jobservice`/`registry` pods
will `CrashLoopBackOff` on missing secret volume mounts, same as before this existed.

### Generated internal secrets (pinned)

The chart also generates internal secrets on every render: the core secret, the CSRF key, the
jobservice secret, the registry HTTP secret, the token signing key/certificate (`genCA`) and the
htpasswd line of the internal registry user (random bcrypt salt). Helm keeps them stable with
`lookup`, which ArgoCD cannot run, so every refresh rendered new values: the Secrets went
OutOfSync and selfHeal replaced `harbor-core`, `harbor-jobservice` and `harbor-registry` about
once a day. They are pinned in three more SealedSecrets, referenced in `values.yml`:

| SealedSecret | Keys | Used by |
| ------------ | ---- | ------- |
| `harbor-internal-secrets` | `secret`, `CSRF_KEY`, `JOBSERVICE_SECRET`, `REGISTRY_HTTP_SECRET` | core, jobservice, registry (service-to-service auth, CSRF tokens, upload state) |
| `harbor-token-service` | `tls.key`, `tls.crt` | core signs registry tokens, registry verifies them (self-signed, RSA 4096, valid until 2036) |
| `harbor-registry-credentials` | `REGISTRY_PASSWD`, `REGISTRY_HTPASSWD` | internal user `harbor_registry_user` (core/jobservice -> registry) |

None of them encrypts data at rest (that is `secretKey`), so rotating one only needs the three
pods to restart together, which ArgoCD does when the SealedSecret changes. Re-seal from the live
Secret without printing it, e.g. for a new token certificate:

```bash
openssl req -x509 -newkey rsa:4096 -nodes -days 3650 -subj "/CN=harbor-token-ca" \
  -keyout k8.pem -out tls.crt && openssl rsa -traditional -in k8.pem -out tls.key
kubectl create secret generic harbor-token-service -n platform \
  --from-file=tls.key --from-file=tls.crt --dry-run=client -o yaml \
  | kubeseal --controller-name=sealed-secrets --controller-namespace=sealed-secrets \
      --format yaml > sealed-secrets/harbor-token-service-sealed.yml
shred -u k8.pem tls.key tls.crt
```

Keep the `argocd.argoproj.io/sync-wave: "-1"` annotation when re-sealing (add it under
`metadata.annotations`): the Secrets must exist before the pods start.

## What Was Broken (first setup)

Three separate issues, found and fixed in this order - useful if a fresh cluster hits the same
thing:

1. **`local-path` StorageClass not set as cluster default.** `values.yml` originally had no
   `persistence.persistentVolumeClaim.*.storageClass`, so `redis`/`trivy`/`database`/`registry`/
   `jobservice` PVCs all had an empty `storageClassName` and sat `Pending` forever
   (`0/2 nodes are available: pod has unbound immediate PersistentVolumeClaims`). Same pattern
   [`mosquitto`](../../services/mosquitto), [`gramps-backup`](../../services/gramps-backup), and
   [`prometheus`](../../monitoring/prometheus) already work around: set `storageClass: local-path`
   explicitly per component.

2. **StatefulSet `volumeClaimTemplates` are immutable.** Setting the storageClass in `values.yml`
   and syncing wasn't enough for `redis`/`trivy`/`database` (all StatefulSets, unlike `registry`/
   `jobservice` which are plain Deployments) - Kubernetes rejects any patch to
   `spec.volumeClaimTemplates` on an existing StatefulSet
   (`Forbidden: updates to statefulset spec for fields other than 'replicas', ...`). ArgoCD just
   retries and fails forever. Fix: delete the StatefulSet *and* its PVC (safe here - `Pending`
   with no bound volume means no data ever existed), let ArgoCD recreate both fresh from the
   corrected chart render.

3. **Default chart placeholders were live.** `externalURL`/`expose.ingress.hosts.core` were still
   `core.harbor.domain` (unreachable), and - the important one - `secretKey`/`harborAdminPassword`
   were still the chart's public documented defaults (`not-a-secure-key` /
   `Harbor12345`). Since a database had already bootstrapped with those defaults during step 2's
   fix cycle, and nothing real was stored yet, the cleanest fix was one more `harbor-database`
   StatefulSet+PVC wipe *after* wiring the real secrets in, so the fresh bootstrap picks them up
   correctly from the start (see "Secrets" above for how to change them without a wipe once real
   data exists).

**Ingress/TLS, tried then reverted.** First pass exposed Harbor publicly:
`expose.ingress.className: traefik` (cluster's ingress controller, not the chart's
nginx-oriented defaults) + `cert-manager.io/cluster-issuer: letsencrypt-prod-issuer` annotation +
`expose.tls.certSource: secret` with `expose.tls.secret.secretName` - same
[cert-manager](https://cert-manager.io/)+[Traefik](https://traefik.io/) HTTP-01 pattern
[`grampsweb`](https://gramps.lucas-festung.dynv6.net) uses in this cluster
(`kubectl get ingress grampsweb -n services -o yaml` to compare). Deliberately reverted to
internal-only `expose.type: nodePort` (see "Access" above) - not ready to expose this publicly
yet. Re-adding the ingress config above is enough to switch back, once that changes.
