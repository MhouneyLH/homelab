# Grafana

Deployed via the [grafana Helm chart](https://github.com/grafana/helm-charts), through
[`../../../argocd-apps/grafana.yml`](../../../argocd-apps/grafana.yml).

## Admin credentials

`admin.existingSecret: grafana-admin` in [`values.yml`](./values.yml) references a
[Sealed Secret](../../../../../README.md#secrets-management), committed (encrypted) at
[`sealed-secrets/grafana-admin-sealed.yml`](./sealed-secrets/grafana-admin-sealed.yml), applied
via the third `sources[]` entry in `grafana.yml`. Previously a plain `secret.yml` template
(`${GRAFANA_ADMIN_USER}`/`${GRAFANA_ADMIN_PASSWORD}` placeholders, applied by hand with
`envsubst` - never actually wired into ArgoCD) - replaced, since the sealed version syncs
automatically like everything else instead of relying on someone remembering to run a command.

To rotate the admin user/password, or seed a fresh cluster:

```bash
kubectl create secret generic grafana-admin -n monitoring \
  --from-literal=admin-user=<username> \
  --from-literal=admin-password=<password> \
  --dry-run=client -o yaml \
  | kubeseal --controller-name=sealed-secrets --controller-namespace=sealed-secrets \
      --format yaml > sealed-secrets/grafana-admin-sealed.yml
```

Same caveat as [Harbor's secrets](../../platform/harbor/README.md#secrets): only decrypts
against the same [Sealed Secrets](../../infrastructure/sealed-secrets) controller keypair it was
encrypted with - back that key up (see main README).

Because Grafana's database is persisted, the admin password from this secret is only applied when
the database is first created. To change it later, also change it in Grafana, otherwise the secret
and the database differ and the user creation Job below fails to authenticate.

## Users

[`users/create-users-job.yml`](./users/create-users-job.yml) runs after each ArgoCD sync and
creates the users `lucas` and `minnie` with the default org role. It only creates missing users:
changing a password or removing a user in Git has no effect on an existing one.

Their initial passwords come from the `grafana-users` Sealed Secret, one key per username.
Passwords must not contain `"` or `\`. To create it (zsh):

```zsh
read -rs "LUCAS_PW?Password for lucas: "; echo
read -rs "MINNIE_PW?Password for minnie: "; echo

kubectl create secret generic grafana-users -n monitoring \
  --from-file=lucas=<(printf %s "$LUCAS_PW") \
  --from-file=minnie=<(printf %s "$MINNIE_PW") \
  --dry-run=client -o yaml \
  | kubeseal --controller-name=sealed-secrets --controller-namespace=sealed-secrets \
      --format yaml > sealed-secrets/grafana-users-sealed.yml

unset LUCAS_PW MINNIE_PW
```
