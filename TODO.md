# TODO

## Argo CD Image Updater

Currently, deploying a new HomelabBrain.Api image tag means manually re-running a
`kubectl patch application homelab-brain ...` after every push (see
[`src/k8s/apps/services/homelab-brain/README.md`](./src/k8s/apps/services/homelab-brain/README.md#image-reference-kept-out-of-git)) -
nothing in git changes when a new image is pushed, so ArgoCD's `selfHeal` has nothing to react to.

[Argo CD Image Updater](https://argocd-image-updater.readthedocs.io/) would solve this properly:
watches a registry (Harbor is supported) for new tags matching a pattern and updates the
Application's image parameter automatically - no manual patch needed.

Separate concern from secrets/encryption - not something to force into the
[Sealed Secrets](./README.md#secrets-management) model (see homelab-brain's README for why the
image tag specifically can't be a `SealedSecret`).

Not set up yet - worth doing if the manual step gets old.

## edusim-gateway follow-ups

See [`src/k8s/apps/infrastructure/edusim-gateway/README.md`](./src/k8s/apps/infrastructure/edusim-gateway/README.md).

- NetBird routing peer `homelab-lucas`: deployed with `replicas: 0`
  ([netbird-router](./src/k8s/apps/infrastructure/netbird-router/README.md)); seal the setup key
  after platform-ops created it and set `replicas: 1`. Until then the company cannot reach the gateway.
- Harbor `externalURL` -> `https://harbor.edusim.lucas-festung.dynv6.net`, so `docker login` works
  through the gateway. Needs the LAN pushes and the kubelet pulls (homelab-brain, Talos registry
  config) moved to that hostname first.

## n8n follow-ups

See [`src/k8s/apps/automation/n8n/README.md`](./src/k8s/apps/automation/n8n/README.md).

- Back up `N8N_ENCRYPTION_KEY` into Bitwarden (command in the n8n README). Without it, credentials in
  backups cannot be decrypted if the sealed-secrets controller key is lost.
- n8n backups stay on `hl-worker-01` (same disk as n8n). Copy them off the node (NAS, S3) to survive a
  node or disk loss.
- Consider Postgres instead of SQLite if n8n gets more load (queue mode, several workers).
