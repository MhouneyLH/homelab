locals {
  cluster_name = "hl-cluster"

  # edusim-gateway's fixed ClusterIP (src/k8s/apps/infrastructure/edusim-gateway) and the Harbor
  # hostname it serves; the nodes pull Harbor images through it (worker_nodes.tf).
  edusim_gateway_ip = "10.96.0.100"
  harbor_hostname   = "harbor.edusim.lucas-festung.dynv6.net"
}