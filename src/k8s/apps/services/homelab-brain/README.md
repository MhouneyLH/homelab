# HomelabBrain (in-cluster deployment)

Deploys [`HomelabBrain.Api`](../../../../HomelabBrain/HomelabBrain.Api) from the private
`homelab-brain` project on the [internal Harbor registry](../../platform/harbor). Managed as a
[Kustomize](https://kustomize.io/) base (not a raw manifest `path:` - see why below), synced by
the ArgoCD `Application` at
[`../../../argocd-apps/homelab-brain.yml`](../../../argocd-apps/homelab-brain.yml).

## Image reference (kept out of git)

`deployment.yml` commits a placeholder: `image: homelab-brain/api:placeholder`. The real
registry host and tag are set directly on the live ArgoCD `Application` object instead - never
committed, same reasoning as
[Harbor's secrets](../../platform/harbor/README.md#secrets):

```bash
kubectl patch application homelab-brain -n argocd --type merge -p \
  '{"spec":{"source":{"kustomize":{"images":["homelab-brain/api=harbor.edusim.lucas-festung.dynv6.net/homelab-brain/api:<tag>"]}}}}'
```

The registry host is Harbor's company hostname, not the NodePort: registry clients cannot use the
plain-HTTP NodePort since Harbor's `externalURL` is https (Harbor README, "Which address for
what"); the nodes resolve the hostname to edusim-gateway (Talos host entry). Re-run this (with a
new `<tag>`) every time you push a new image - ArgoCD's `selfHeal` won't
pick up a new tag on its own, since nothing in git changed.

Why not just template the IP into a committed file with something like `.env`: raw Kubernetes
manifests have no templating step, and ArgoCD's `path:` source applies committed YAML literally -
there's nowhere for a local `.env` to be read from. Kustomize + a live-only Application override
is the GitOps-native equivalent - see the main
[HomelabBrain.Api Dockerfile / Harbor push docs](../../platform/harbor/README.md) for the
image-naming scheme this pairs with.

**Why not a [Sealed Secret](../../../../../README.md#secrets-management) for this, like
`harbor-pull-secret`?** Hard no, not a missing feature - a `SealedSecret` decrypts into a
`Secret`, and a `Secret` can only populate the things Kubernetes explicitly allows sourcing from
one (env vars, volume mounts, `imagePullSecrets` by name). The container `image:` field isn't
one of those - it has to be a literal string in the manifest. There's also no bridging it with
custom tooling: Kustomize resolves the image override client-side in ArgoCD's repo-server,
*before* anything is applied to the cluster, while a `SealedSecret`'s plaintext only exists
*after* the in-cluster controller decrypts it - Kustomize would only ever see encrypted
ciphertext, never the real value.

If manually re-running the `kubectl patch` above every push gets old, the actual answer is
[Argo CD Image Updater](https://argocd-image-updater.readthedocs.io/) - watches a registry
(Harbor supported) for new tags and updates the Application's image parameter automatically.
Separate concern from secrets/encryption though - not currently set up here.

## Pull secret (sealed, committed as `harbor-pull-secret-sealed.yml`)

The `homelab-brain` Harbor project is private, so the cluster needs credentials to pull from it,
referenced by name via `imagePullSecrets` in `deployment.yml`. Uses a Harbor **Robot Account**
(scoped, revocable, purpose-built for exactly this), not a personal user account - and is a
[Sealed Secret](../../../../../README.md#secrets-management) rather than a plain
`kubectl create secret`, so it's committed to git (encrypted) and travels with the rest of this
app's manifests instead of living only as tribal knowledge of "someone ran a command once":

```bash
# Create the robot account (pull-only on this project). "secret" in the response is shown
# once - save it immediately, Harbor never shows it again.
curl -u admin:<harbor-admin-password> -X POST \
  http://<worker-node-ip>:30002/api/v2.0/projects/homelab-brain/robots \
  -H "Content-Type: application/json" \
  -d '{
    "name": "cluster-pull",
    "duration": -1,
    "permissions": [{"kind": "project", "namespace": "homelab-brain", "access": [{"resource": "repository", "action": "pull"}]}]
  }'

# Username comes back as robot$homelab-brain+cluster-pull. Seal it instead of creating it
# directly - see main README's Secrets Management section for the kubeseal one-time setup.
kubectl create secret docker-registry harbor-pull-secret -n services \
  --docker-server=harbor.edusim.lucas-festung.dynv6.net \
  --docker-username='robot$homelab-brain+cluster-pull' \
  --docker-password=<secret-from-response> \
  --dry-run=client -o yaml \
  | kubeseal --controller-name=sealed-secrets --controller-namespace=sealed-secrets \
      --format yaml > harbor-pull-secret-sealed.yml

# Add it to kustomization.yaml's resources, then commit + push like anything else.
```

The `--docker-server` must be the host in the image reference (kubelet picks the pull secret by
registry host). The sealed secret committed before the switch to the company hostname was made
for `<worker-node-ip>:30002`: re-seal it for `harbor.edusim.lucas-festung.dynv6.net` with the
robot's secret. Harbor shows a robot secret only once; if it is lost, refresh it as `admin`
(`GET .../projects/homelab-brain/robots` for the id, then
`PATCH http://<worker-node-ip>:30002/api/v2.0/robots/<id>` with `{"secret": ""}` returns a new one)
and seal that.

## Node-level registry access

Talos nodes pull from `harbor.edusim.lucas-festung.dynv6.net`, which public DNS resolves to the
home IP (main traefik, 404). A machine-config patch maps it to edusim-gateway's ClusterIP
`10.96.0.100` on the nodes (`machine.network.extraHostEntries` in
[`src/talos/worker_nodes.tf`](../../../talos/worker_nodes.tf)); the gateway has a Let's Encrypt
certificate, so no registry trust config is needed. Without it, expect `ImagePullBackOff`
regardless of how correct the Secret/image reference above are.

## Config

`Mqtt:BrokerHost`/`DeviceConfigMqtt:BrokerHost` point at the standalone
[`mosquitto`](../../services/mosquitto) Service already running in this namespace
(`mosquitto.services.svc.cluster.local:1883`) - not secrets, so a plain `ConfigMap`
(`configmap.yml`), not a `Secret`.
