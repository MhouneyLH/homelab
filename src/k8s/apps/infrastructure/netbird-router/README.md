# netbird-router

NetBird routing peer `homelab-lucas` of the company [EduSim](https://github.com/EduSim-Engineering-GbR):
the only way the company's NetBird mesh reaches this homelab, and it reaches only
[edusim-gateway](../edusim-gateway/README.md) (Harbor and n8n). Deployed via
[`../../../argocd-apps/netbird-router.yml`](../../../argocd-apps/netbird-router.yml).

## What it does

| Piece | What |
| ----- | ---- |
| Client | NetBird client [`netbirdio/netbird`](https://hub.docker.com/r/netbirdio/netbird) as a `Deployment` (`manifests/deployment.yml`), one replica, peer name `homelab-lucas` |
| Why a pod | The company's only NetBird resource here is edusim-gateway's ClusterIP `10.96.0.100`, reachable only from pods and nodes; the Talos nodes cannot run NetBird on the host. NetBird documents this pattern ([routing peers and Kubernetes](https://docs.netbird.io/use-cases/kubernetes/routing-peers-and-kubernetes)) |
| What it routes | Decided in platform-ops (`infra/netbird`), not here: one resource `10.96.0.100/32`, TCP 443, for the company's `team`; masquerade on, so the gateway sees the pod IP. The routing peer itself is reachable by nobody (no policy to `router-homelab-lucas`) |
| Privileged | Namespace `netbird` with Pod Security `privileged` (set by the Application). The client enables IP forwarding in the pod's network namespace, manages iptables/nftables (masquerade, route ACLs) and may need `/dev/net/tun`. NetBird's own manifest uses only the capabilities `NET_ADMIN`, `SYS_ADMIN`, `SYS_RESOURCE`; that would need `net.ipv4.ip_forward` as an allowed unsafe sysctl in the Talos kubelet config instead |
| Hardening | `NB_DISABLE_DNS` (CoreDNS stays the pod's resolver), `NB_DISABLE_CLIENT_ROUTES` (no routes to other company networks in the pod); no Service, nothing listens for the cluster |
| State | PVC `netbird-state` (local-path) at `/var/lib/netbird`: the peer survives restarts. The setup key is one-off and only used for the first registration |
| Setup key | Secret `netbird-setup-key` (key `NB_SETUP_KEY`) as a SealedSecret `manifests/netbird-setup-key-sealed.yml`. **Not committed yet**: the key does not exist until platform-ops creates it. Until then `replicas: 0` |

## Enrolment (once)

1. platform-ops: add `"homelab-lucas" = { group = "router-homelab-lucas" }` to `setup_keys` in
   `infra/netbird/netbird.tfvars`, PR, apply. The key is one-off and expires after 3 days: do
   steps 2-4 within that time.
2. Write the key to a file without printing it (platform-ops `docs/netbird.md`, "Headless
   device (setup key)", address `netbird_setup_key.device["homelab-lucas"]`), e.g.
   `~/nb-homelab-lucas.key`.
3. Seal it (never commit the plain key; see the main README's Secrets Management):

   ```bash
   kubectl create secret generic netbird-setup-key -n netbird \
     --from-file=NB_SETUP_KEY=$HOME/nb-homelab-lucas.key --dry-run=client -o yaml \
     | kubeseal --controller-name=sealed-secrets --controller-namespace=sealed-secrets \
         --format yaml > src/k8s/apps/infrastructure/netbird-router/manifests/netbird-setup-key-sealed.yml
   shred -u ~/nb-homelab-lucas.key
   ```

   The file must not end with a newline inside the key: `tofu show -json | jq -r` writes one;
   strip it first (`printf %s "$(cat ~/nb-homelab-lucas.key)" > ~/nb.tmp && mv ~/nb.tmp ~/nb-homelab-lucas.key`).
4. In the same commit set `replicas: 1` in `manifests/deployment.yml`, PR, merge. ArgoCD syncs,
   the pod registers as `homelab-lucas` in group `router-homelab-lucas`.

Re-seal only when the peer has to register again (state volume lost, peer deleted in NetBird):
new key in platform-ops, steps 2-3 again. The sealed key is useless after its first use or
expiry, so an old sealed file in git leaks nothing usable.

## Verify

```bash
kubectl -n netbird get pods                                         # 1/1 Running
kubectl -n netbird exec deploy/netbird-router -- netbird status -d  # Management/Signal Connected, peers listed
kubectl -n netbird exec deploy/netbird-router -- sysctl net.ipv4.ip_forward   # = 1
```

From a company device (NetBird connected, member of `team`):
`curl -sI https://harbor.edusim.lucas-festung.dynv6.net` and `https://n8n.edusim.lucas-festung.dynv6.net`
answer; anything else of this homelab (other Service IPs, node IPs, the LAN) times out.
NetBird dashboard: Networks -> `homelab-lucas` shows the router online.
