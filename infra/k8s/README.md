# Deploying Lockbox

Lockbox ships two container images. The vault API connects to PostgreSQL, Redis, and
your chosen vault provider. Hosted fields serves card-entry forms on a separate origin.

## Images

Built from the repo root:

```bash
docker build -f apps/vault-api/Dockerfile -t lockbox/vault-api .
docker build -f apps/hosted-fields/Dockerfile \
  --build-arg VITE_VAULT_API_URL=https://api.lockbox.example \
  --build-arg VITE_ALLOWED_ORIGINS=https://app.example \
  -t lockbox/hosted-fields .
```

- `VITE_*` are **build-time** (inlined into the bundle) — build per environment.
- `scripts/deploy.sh` tags images with the commit SHA and pins them by registry digest in
  the kustomize overlay; never `:latest`.
- Base images are **pinned by digest** in the Dockerfiles; Dependabot's `docker`
  ecosystem opens PRs to bump the tag+digest.
- Both images run as **non-root** (vault-api via `USER node`; hosted-fields via the
  `nginxinc/nginx-unprivileged` base, uid 101, listening on **8080**).

## Local stack

From a fresh clone, generate local keys once and keep the resulting `.env` while you
use the same database. The subshell protects an existing `.env` from being overwritten.
If you already have one, keep your existing keys and generate any missing
`LOCKBOX_SESSION_SECRET` or `LOCKBOX_KMS_SECRET` using `openssl rand -hex 32`.

```bash
(
  umask 077
  set -C
  printf 'LOCKBOX_SESSION_SECRET=%s\nLOCKBOX_KMS_SECRET=%s\n' \
    "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .env
)
docker compose up --build
```

The development stack starts PostgreSQL, Redis, the vault API on port 8080, and hosted
fields on port 5173. Git ignores the local `.env`.

## Kubernetes

- The namespace, Deployments, and Services are in [the base manifests](base/workloads.yaml).
- The [local overlay](overlays/local/kustomization.yaml) includes development datastores.
  The [production overlay](overlays/prod/kustomization.yaml) uses externally configured services.
- `scripts/deploy.sh` writes the `lockbox-secrets` Secret. The
  [example Secret](lockbox-secrets.example.yaml) documents its keys.

### Per-environment configuration

- Serve hosted fields on a dedicated HTTPS origin and include it in
  `LOCKBOX_IFRAME_ORIGIN`. Use the actual embedding app origins for `LOCKBOX_FRAME_ANCESTORS`.
- At image build time, set `VITE_VAULT_API_URL` to the vault API and
  `VITE_ALLOWED_ORIGINS` to the comma-separated embedding origins. The hosted-fields
  image uses these values for the browser bundle and nginx Content Security Policy.
- `./scripts/deploy.sh prod` deploys envelope encryption with Vault Transit and nothing
  else. It requires the Transit settings (`LOCKBOX_TRANSIT_ADDR`, `LOCKBOX_TRANSIT_TOKEN`).
  The vault API also supports an external vault (`LOCKBOX_VAULT_PROVIDER=provider-backed`),
  but this deploy path cannot deploy it.

### Network policies

`./scripts/deploy.sh prod` applies these to the `lockbox` namespace, before it applies the
workloads:

- Everything is denied by default, in both directions. DNS lookups to `kube-system` are
  allowed.
- The vault API, hosted fields and cert-manager's HTTP-01 solver accept connections only
  from the ingress controller's namespace (`INGRESS_NAMESPACE`, `kube-system` by default).
- The vault API may connect only to the `CIDR:PORT` entries in `VAULT_EGRESS`: its
  database, Redis and the transit KMS. The deploy refuses to run without that list.

On a cluster that enforces NetworkPolicy the policies take effect the moment they are
applied. k3s enforces it by default. On a cluster that does not enforce it they do nothing,
so check it after the first deploy. From a pod in a namespace other than the ingress
controller's this request must time out:

```bash
kubectl run probe -n default --rm -it --restart=Never --image=busybox -- \
  wget -qO- -T 5 http://vault-api.lockbox.svc.cluster.local:8080/healthz
```

The entries in `VAULT_EGRESS` are address ranges. They match addresses outside the cluster,
not Service addresses, so the list cannot name a database or Redis that runs inside the
cluster. A datastore inside the `lockbox` namespace is denied like everything else there.
[The first deploy](#before-the-first-deploy-over-a-vault-that-already-stores-cards) says what
that means for a vault that already runs.

`LOCKBOX_TRUST_PROXY` lists the addresses whose forwarded headers the vault believes for the
client address. Set it to the ingress controller's own addresses, or the narrowest range
that holds only them, and never to the whole pod network. The vault does not start in
production without it.

## Production deploys

`./scripts/deploy.sh prod` is the production deploy path. It reads `scripts/values.prod.env`
(copy [the example](../../scripts/values.prod.env.example)) and works in this order:

1. It checks the settings and reads the running vault and its secret. Nothing changes before
   these checks pass. It refuses to run with uncommitted changes in the repository, with an
   example value that was left unedited, or when it cannot read the cluster.
2. It builds and pushes both images and pins them by registry digest.
3. It writes the namespace and `lockbox-secrets`. Keys in the secret that the deploy does not
   manage are kept as they are, and the deploy prints their names.
4. It applies the network policies, then the workloads, then the ingress: a Traefik
   `IngressRoute` and a cert-manager `Certificate`.
5. It waits for the rollout. The image digests and a hash of the settings go out in one
   apply, so a deploy is one rollout. A changed value in `lockbox-secrets` changes the hash
   and restarts the vault pods, because pods read the secret only when they start. A deploy
   that retires the previous key is such a change.
6. It runs `verify-keys` in a running vault pod while the vault holds a previous key, when
   `LOCKBOX_DATABASE_MOVED=true`, and when the previous key is being retired.
7. It registers the tenants in `LOCKBOX_SEED` when that is set, then runs a smoke test.

While it runs, the deploy writes the image digests and the settings hash into
`infra/k8s/overlays/prod/kustomization.yaml` and `config-hash.yaml` beside it. It restores
both files afterwards.

If a deploy stops partway, fix the cause and run it again before anything else. The next
section says how to go back instead.

### Before the first deploy over a vault that already stores cards

**Do not deploy this release to production before you have done this section.** The
production overlay wraps cards with Vault Transit and expects Redis over TLS. A vault
deployed from an earlier release wraps them with a local key and may keep its database
inside the cluster. A stored card stays readable only while the vault holds the key that
wrapped it and reads the database that holds it.

The deploy guards both:

- It keeps the key that wrapped the stored cards as the new vault's previous key
  (`LOCKBOX_KMS_PREVIOUS_KEY_ID`, `LOCKBOX_KMS_PREVIOUS_SECRET`). It takes the key from your
  environment when you pass it there, else from the previous key already in
  `lockbox-secrets`, else from `LOCKBOX_KMS_SECRET` in `lockbox-secrets`. A key it takes
  from the secret is copied byte for byte. A previous key only decrypts. New cards are
  wrapped by Transit.
- It keeps that key under its old name as well until you retire it, so that a pod of the
  earlier release that restarts during the change still finds its key.
- It refuses to run when the running vault uses a local key and no copy of that key is
  found, and when `DATABASE_URL` differs from the one the running vault uses. Step 4 and the
  two cases at the end of this section say how to proceed then.
- The new vault checks its keys in every pod before it listens, and does not start when a
  check fails:
  - It wraps and unwraps a throwaway data key with its current key. A Transit address, token
    or key name that does not work fails here, and so does a network rule that keeps the
    vault from Transit.
  - It reads the key id of every stored card, without decrypting the cards. A card that names
    a key the vault does not hold fails here.
  - For each key it holds, it unwraps the data key of up to three cards that the key wrapped.
    When it tried cards and none unwrapped, the key under that name is not the one that
    wrapped them, and the check fails.

  The new pods then do not become ready, the deploy stops, and the pods of the earlier
  release keep serving. A stored reference that does not parse is logged as a warning and
  does not stop the vault. A startup probe allows these checks up to five minutes.

- After the rollout the deploy runs `verify-keys`, which checks every stored card. The deploy
  fails when the report counts a card as `unknown` or `unreadable`.

Steps:

1. Back up the card database and `lockbox-secrets`. Write both backups outside the
   repository, to a place that only you can read. A file added to the repository counts as
   an uncommitted change, and the deploy refuses to run with those. The backup of the secret
   holds the card key, so store it as carefully as the key. Step 8 says when to delete the
   backups.

   ```bash
   (
     umask 077
     kubectl -n lockbox get secret lockbox-secrets -o yaml > ~/lockbox-secrets.backup.yaml
   )
   ```

2. Check the cluster against what this release expects:
   - Datastores. The deploy applies the network policies before the new pods start. On a
     cluster that enforces NetworkPolicy, the running vault loses a database or Redis that
     runs inside the `lockbox` namespace at that moment. `VAULT_EGRESS` cannot name a Service
     inside the cluster, so the policies do not let the new vault reach such a datastore
     either. Move the datastores out of the cluster before the first deploy, or plan the
     first deploy as downtime: step 4 moves the database with the vault stopped. Production
     also requires Redis over TLS.
   - Ingress controller. `INGRESS_NAMESPACE` must be the namespace the ingress controller
     really runs in. The policies admit inbound traffic only from that namespace. An
     installation that used another ingress controller in another namespace loses inbound
     traffic otherwise. The deploy does not remove an `Ingress` object left by an earlier
     manifest.
   - Resource types. The cluster needs the Traefik `IngressRoute` and the cert-manager
     `Certificate` resource types. Without them the deploy stops at "Applying ingress", after
     the new vault has started rolling out. Install them and run the deploy again to finish
     it. This command fails when one of them is missing:

     ```bash
     kubectl get crd ingressroutes.traefik.io certificates.cert-manager.io
     ```

   - Other keys in `lockbox-secrets`. The deploy keeps the keys it does not manage, and the
     vault reads every key of the secret as a setting. Remove by hand what the new vault must
     not see. Leave `LOCKBOX_KMS_SECRET` and `LOCKBOX_KMS_KEY_ID` in place: the deploy takes
     the card key from them and removes them itself in step 7. The first command lists the
     names of the keys without their values. The second removes the key `NAME`.

     ```bash
     kubectl -n lockbox describe secret lockbox-secrets
     kubectl -n lockbox patch secret lockbox-secrets --type=json \
       -p '[{"op":"remove","path":"/data/NAME"}]'
     ```

3. Fill in `scripts/values.prod.env`. The deploy refuses a value that is still the example's
   placeholder. Redis must be reachable over TLS (`rediss://`). A CVV that waits in the old
   Redis is not carried over. CVVs live for an hour at most.

4. Deploy. On a cluster that enforces NetworkPolicy, a card database inside the cluster has
   to move (step 2). When the database stays where it is:

   ```bash
   ./scripts/deploy.sh prod
   ```

   When the database moves, stop the vault first so that the copy is complete. Note how many
   cards the old database holds, copy it to the new `DATABASE_URL` with your database's own
   tools, then confirm the move to the deploy:

   ```bash
   kubectl -n lockbox scale deploy/vault-api --replicas=0
   # Note the card count, then copy the card database to the new DATABASE_URL.
   LOCKBOX_DATABASE_MOVED=true ./scripts/deploy.sh prod
   ```

   The card count is the number of rows in `cards` whose `vault_ref` is not empty:

   ```sql
   select count(*) from cards where vault_ref <> '';
   ```

   A vault of this release reports the same number as `total` when you run `verify-keys`
   before you stop it. An earlier release has no `verify-keys`.

   Compare the count with `total` in the report of step 5. An empty or stale copy also
   verifies cleanly, so the report alone does not show that the copy is complete.

5. Read the report the deploy prints. It is one line of JSON on stdout:

   ```text
   {"command":"verify-keys","total":42,"current":0,"previous":42,"unknown":0,"unreadable":0,"unknownKeyIds":[]}
   ```

   `unknown` counts cards whose reference does not parse or names a key the vault does not
   hold. `unreadable` counts cards that did not decrypt. Both must be `0`, and `verify-keys`
   exits with status 1 otherwise. It writes one line to stderr for each such card, with the
   card id, tenant id, key id and the reason.

   When the reason is a failure of the key service, fix that and run `verify-keys` again. A
   card that still counts as `unreadable` cannot be read with any key the vault holds. Remove
   it and have it collected again. The key cannot be retired before that, because step 7
   refuses while `verify-keys` exits non-zero.

   After ten cards in a row fail, `verify-keys` stops early, exits with status 1 and ends
   its report with `"stopped":true`. That points at the key service or the key, not at single
   cards. Fix that and run the command again before you remove any card.

6. Once `kubectl -n lockbox get pods` lists only the new pods, move the stored cards to the
   new key and check again until `previous` is `0`. Both commands can be repeated. After
   `rewrap-keys` the earlier release cannot read any stored card, so run it only when you no
   longer intend to go back.

   ```bash
   kubectl -n lockbox exec deploy/vault-api -- node dist/admin.js rewrap-keys
   kubectl -n lockbox exec deploy/vault-api -- node dist/admin.js verify-keys
   ```

   `rewrap-keys` prints one line of JSON as well and exits with status 1 when `failed` is
   above `0`:

   ```text
   {"command":"rewrap-keys","total":42,"rewrapped":42,"current":0,"failed":0}
   ```

   It lists each failed card on stderr and stops early in the same way as `verify-keys`.

7. Retire the previous key an hour or more after the rollout of step 4 finished. A CVV waits
   in Redis for at most 60 minutes and is wrapped by the key that was current when it was
   captured, so after that hour no waiting CVV needs the previous key.

   ```bash
   LOCKBOX_RETIRE_PREVIOUS_KEY=true ./scripts/deploy.sh prod
   ```

   The deploy refuses to retire the key:
   - while a rollout is in flight
   - while the running vault still uses the local key
   - when `DATABASE_URL` differs from the one the running vault uses, also with
     `LOCKBOX_DATABASE_MOVED=true`
   - when `verify-keys` on the running vault exits non-zero, or its report does not show
     `"previous":0`

   Otherwise it removes the key from `lockbox-secrets` under all four names
   (`LOCKBOX_KMS_PREVIOUS_SECRET`, `LOCKBOX_KMS_PREVIOUS_KEY_ID`, `LOCKBOX_KMS_SECRET`,
   `LOCKBOX_KMS_KEY_ID`), restarts the vault and runs `verify-keys` again after the rollout.

8. Only when the deploy of step 7 has finished without an error, and its last `verify-keys`
   report shows `unknown` and `unreadable` at `0`: delete the backups of step 1, and the old
   in-cluster database and Redis with their volumes once nothing reads them.

Going back: `kubectl -n lockbox rollout undo deploy/vault-api` returns the vault to the
revision before the last rollout. After more than one deploy of this release,
`kubectl -n lockbox rollout history deploy/vault-api` lists the revisions and
`--to-revision=<n>` chooses the one to return to. Pods that start after that read
`lockbox-secrets` as the deploy wrote it.

This is also the way back when the new pods do not become ready. The deploy then stops, and
the pods of the earlier release keep serving under the new network policies. When they need
what the policies now deny, delete the policies as well. The next deploy applies them again.

```bash
kubectl -n lockbox rollout undo deploy/vault-api
# Only when the earlier pods need what the policies deny:
kubectl -n lockbox delete networkpolicy default-deny allow-dns vault-api-ingress \
  hosted-fields-ingress acme-solver-ingress vault-api-egress
```

Going back without losing access to stored cards is possible only before `rewrap-keys`
(step 6). Until then the key of the earlier release is still in `lockbox-secrets` under its
old name, and the earlier release reads the cards that key wrapped. It cannot read the cards
saved since the switch, because Transit wrapped those. They are unreadable until this
release runs again. Once `rewrap-keys` has run, the earlier release can read no stored card.

Two cases need a decision from you before any deploy:

- The running vault has no `LOCKBOX_KMS_SECRET`. In development mode it then makes up a key
  each time it starts, so no vault can read its cards after a restart, this release
  included. The deploy refuses to run. Restore the key from a backup and pass it as
  `LOCKBOX_KMS_PREVIOUS_SECRET`. When no copy of the key exists, remove the cards that no key
  can read and have them collected again. Once no stored card needs that key, deploy with
  `LOCKBOX_NO_PREVIOUS_KEY=true`, which lifts that refusal. The vault itself refuses to
  start while any stored card names a key it does not hold.
- The key is held somewhere other than `lockbox-secrets`. Pass it to the deploy as
  `LOCKBOX_KMS_PREVIOUS_SECRET`, with `LOCKBOX_KMS_PREVIOUS_KEY_ID` when the vault ran with a
  `LOCKBOX_KMS_KEY_ID` other than `local-dev`.

## PCI note

vault-api, the hosted-fields origin, the vault provider, and any reveal consumer form the
cardholder-data environment. Network-segment them (see NetworkPolicies above), restrict
egress, and audit reveals.
