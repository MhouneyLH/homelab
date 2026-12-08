data "talos_machine_configuration" "worker" {
  for_each = var.workers

  cluster_name     = local.cluster_name
  machine_type     = "worker"
  cluster_endpoint = local.cluster_endpoint
  machine_secrets  = talos_machine_secrets.controlplane.machine_secrets
}

resource "talos_machine_configuration_apply" "worker" {
  for_each = var.workers

  client_configuration        = talos_machine_secrets.controlplane.client_configuration
  machine_configuration_input = data.talos_machine_configuration.worker[each.key].machine_configuration
  node                        = each.value.ip

  config_patches = [
    yamlencode({
      machine = {
        install = {
          disk = each.value.disk
        }
        # Images from the internal Harbor (src/k8s/apps/platform/harbor) are pulled from
        # harbor.edusim.lucas-festung.dynv6.net: Harbor's token realm is https on the hostname the
        # client used, so the plain-HTTP NodePort (and the former http mirror for it) no longer works
        # for registry clients. Publicly that name resolves to the home IP (main traefik, 404), so
        # the nodes map it to edusim-gateway's ClusterIP, which they reach through kube-proxy's rules
        # in the host network namespace. The Let's Encrypt certificate matches: no registry config.
        network = {
          extraHostEntries = [
            {
              ip      = local.edusim_gateway_ip
              aliases = [local.harbor_hostname]
            }
          ]
        }
      }
    })
  ]
}
