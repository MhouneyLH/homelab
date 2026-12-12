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
| Setup key | Secret `netbird-setup-key` (key `NB_SETUP_KEY`) as a SealedSecret `manifests/netbird-setup-key-sealed.yml`, made by platform-ops' workflow **NetBird setup key** (one-off key `homelab-lucas`; nobody saw the plaintext) |

## Enrolment (once)

Done on 2026-12-12. The plaintext key never leaves GitHub Actions of platform-ops:

1. platform-ops: `"homelab-lucas" = { group = "router-homelab-lucas" }` in `setup_keys` of
   `infra/netbird/netbird.tfvars`, PR, merge (CI applies). The key is one-off and expires after 3
   days: do steps 2-3 within that time.
2. Run the workflow there (it seals offline against this cluster's public sealed-secrets
   certificate, committed in platform-ops as `certs/homelab-lucas-sealed-secrets.pem`):

   ```bash
   gh workflow run netbird-setup-key.yml -R EduSim-Engineering-GbR/platform-ops -f key=homelab-lucas -f target=sealed-secret
   RUN=$(gh run list -R EduSim-Engineering-GbR/platform-ops -w netbird-setup-key.yml -L 1 --json databaseId --jq '.[0].databaseId')
   gh run watch $RUN -R EduSim-Engineering-GbR/platform-ops --exit-status
   gh run download $RUN -R EduSim-Engineering-GbR/platform-ops -n netbird-setup-key -D /tmp/nb
   cp /tmp/nb/netbird-setup-key-sealed.yml src/k8s/apps/infrastructure/netbird-router/manifests/
   kubeseal --controller-name=sealed-secrets --controller-namespace=sealed-secrets --validate \
     < src/k8s/apps/infrastructure/netbird-router/manifests/netbird-setup-key-sealed.yml
   ```

3. Commit it with `replicas: 1` in `manifests/deployment.yml`, PR, merge. ArgoCD syncs, the pod
   registers as `homelab-lucas` in group `router-homelab-lucas`.

Re-seal only when the peer has to register again (state volume lost, peer deleted in NetBird):
new key in platform-ops (new name, e.g. `homelab-lucas-2`), steps 2-3 again. The sealed key is
useless after its first use or expiry, so an old sealed file in git leaks nothing usable.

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
