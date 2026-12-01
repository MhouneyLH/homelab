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

Local users are managed as code in [`users/`](./users):

- [`config.yml`](./users/config.yml): ConfigMap with the user list (`users.conf`, one
  `<login> <org role>` per line, role is `Viewer`, `Editor` or `Admin`) and the script that applies it.
- [`create-users-job.yml`](./users/create-users-job.yml): ArgoCD `PostSync` Job that runs the script
  after every sync of the `grafana` app.

The script creates missing users and reapplies every listed role, so the list is the source of truth:
a role changed in the UI is reverted on the next sync. It never changes the password of an existing
user, and removing a line does not delete the user.

Editing `users.conf` changes a regular resource, so ArgoCD syncs and reruns the Job on its own.

### Add a user

1. Add a line to `users.conf`.
2. Add a key named after the login to the `grafana-users` secret (below) and commit the sealed result.

### Passwords

Initial passwords come from the `grafana-users` Sealed Secret, one key per login, mounted into the
Job as files. To (re)create it, include every user (zsh):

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
