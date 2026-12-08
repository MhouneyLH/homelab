# edusim-gateway

Gateway for the company [EduSim](https://github.com/EduSim-Engineering-GbR): the only way the
company's NetBird mesh reaches this homelab, and it serves **only** Harbor and n8n. Deployed via
[`../../../argocd-apps/edusim-gateway.yml`](../../../argocd-apps/edusim-gateway.yml).

## Why a separate gateway

The NetBird routing peer `homelab-lucas` forwards company traffic (TCP 443 only) to exactly the
addresses set in platform-ops' `homelab_lucas_services`. If that address were the main Traefik,
the company could reach every app behind it (Gramps, ...) just by sending another `Host`/SNI. So
company traffic gets its own address with its own proxy that knows nothing but the two company
hosts.

## How it works

| Piece | What |
| ----- | ---- |
| Proxy | Second release of the [Traefik chart](https://github.com/traefik/traefik-helm-chart) (same version as the main [traefik](../traefik)), namespace `edusim-gateway`, values in [`values.yml`](./values.yml) |
| Own IP | `Service` `edusim-gateway-traefik`, `type: ClusterIP`, fixed `clusterIP: 10.96.0.100`, port **443 only**. A virtual IP from the Service range (lower "static" band), not a LAN IP: reachable only from inside the cluster, i.e. through the routing peer pod. Not exposed on the LAN, not port-forwarded on the router |
| Only company hosts | Own `IngressClass` `edusim-gateway` (not default). The gateway reads only Ingresses of that class, only in `platform` and `automation`, and has the CRD provider (IngressRoute) and dashboard off. Any other `Host`/SNI on 10.96.0.100 gets Traefik's default certificate and a 404 |
| Main Traefik stays out | The main traefik now only reads class `traefik` (`providers.kubernetesIngress.ingressClass`); before, it served every IngressClass with Traefik's controller, which would have included `edusim-gateway` |
| Routes | [`routes/`](./routes): one Ingress per app, in the app's namespace |
| TLS | cert-manager, `letsencrypt-prod-issuer`, Secrets `harbor-edusim-tls` / `n8n-edusim-tls`. The HTTP-01 challenge is answered by the **main** traefik (the issuer's solver uses `ingressClassName: traefik`), so the names must resolve publicly to the home IP with port 80 forwarded (same as Gramps). Only the challenge path is ever served there |

Company hostnames (port 443):

| App | Hostname | Backend |
| --- | -------- | ------- |
| Harbor | `harbor.edusim.lucas-festung.dynv6.net` | `platform/harbor:80` (chart's nginx proxy) |
| n8n | `n8n.edusim.lucas-festung.dynv6.net` | `automation/n8n:5678` |

### n8n metrics for the production Prometheus

`https://n8n.edusim.lucas-festung.dynv6.net/metrics` (any spelling: n8n matches it
case-insensitively) is a route of its own: router `n8n-metrics@file` from the file provider in
[`values.yml`](./values.yml), basic auth user `prometheus`, bcrypt hash in the SealedSecret
[`sealed-secrets/n8n-metrics-basic-auth-sealed.yml`](./sealed-secrets/n8n-metrics-basic-auth-sealed.yml)
(rotation steps in that file). The plaintext password is only the GitHub secret
`N8N_METRICS_BASIC_AUTH_PASSWORD` in the `production` environment of
EduSim-Engineering-GbR/feuersim-backend. NetBird lets `servers-prod` reach this gateway on TCP 443
(platform-ops). No IP allowlist: the routing peer masquerades, so every company request comes from
the routing peer pod's IP. The main traefik serves no n8n route, so `/metrics` is not public.

### Private access (me, on the LAN)

Unchanged: Harbor `http://<worker-node-ip>:30002`, n8n `<node-ip>:30712` (NodePorts, see the
main README's "Managing internal communication"). Neither app is on the main traefik, so they are
served by the NodePorts (private, LAN) and by this gateway (company, TLS), nothing else. Through
NetBird I reach the gateway like the team does (admins are in `team`).

If n8n is also published on the main traefik later (`n8n.lucas-festung.dynv6.net`, see the open
n8n ingress PR), that is a separate, public route; the company hostname above stays on this
gateway only.

## NetBird routing peer

The routing peer `homelab-lucas` (group `router-homelab-lucas`, setup key `homelab-lucas` from
platform-ops) **runs inside the cluster**, as a pod: 10.96.0.100 is only routable from pods and
nodes, and the nodes run Talos (no NetBird on the host). It is the privileged NetBird client
Deployment in [`../netbird-router`](../netbird-router/README.md), with the setup key as a
SealedSecret (enrolment steps there).

A routing peer elsewhere in the LAN (VM, Pi) would **not** reach 10.96.0.100.

## What platform-ops needs

- `homelab_lucas_services = { harbor = "10.96.0.100", n8n = "10.96.0.100" }` (both hosts are on
  the same gateway IP; the gateway tells them apart by SNI/Host). If NetBird does not accept two
  resources with the same address, one resource for the IP is enough.
- Team clients must resolve the two hostnames above to `10.96.0.100`: a NetBird custom DNS zone
  `edusim.lucas-festung.dynv6.net` with two A records, distributed to `team`. Public DNS keeps
  pointing at the home IP (needed for the HTTP-01 challenge; without the NetBird record a client
  just gets a 404 from the main traefik).

## Verify (after merge)

```bash
kubectl -n edusim-gateway get svc edusim-gateway-traefik          # CLUSTER-IP 10.96.0.100, 443/TCP
kubectl get ingressclass                                          # traefik (default), edusim-gateway
kubectl get certificate -n platform harbor-edusim-tls             # READY True
kubectl get certificate -n automation n8n-edusim-tls              # READY True
# only the two company hosts answer on the gateway
kubectl -n edusim-gateway port-forward svc/edusim-gateway-traefik 8443:443 &
curl -sI --resolve harbor.edusim.lucas-festung.dynv6.net:8443:127.0.0.1 https://harbor.edusim.lucas-festung.dynv6.net:8443   # 200
curl -sI --resolve n8n.edusim.lucas-festung.dynv6.net:8443:127.0.0.1 https://n8n.edusim.lucas-festung.dynv6.net:8443         # 200
curl -skI --resolve gramps.lucas-festung.dynv6.net:8443:127.0.0.1 https://gramps.lucas-festung.dynv6.net:8443                # 404
# the main traefik does not serve the company hosts
curl -skI -H 'Host: harbor.edusim.lucas-festung.dynv6.net' https://<controlplane-node-ip>:30444   # 404
```

## `docker login` through the gateway

Harbor builds the registry's token realm from the scheme of `externalURL` and the `Host` the
client sent. `externalURL` is `https://harbor.edusim.lucas-festung.dynv6.net`, so a request through
this gateway gets the realm `https://harbor.edusim.lucas-festung.dynv6.net/service/token`, also on
this gateway, and `docker login` / `push` / `pull` work for company devices (with `http`, the realm
was port 80, which the gateway does not serve). The plain-HTTP NodePort can no longer serve
registry clients, so my pushes go through NetBird too and the Talos nodes pull through this
gateway: see [Harbor's README](../../platform/harbor/README.md#which-address-for-what).
