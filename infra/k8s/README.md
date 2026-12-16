# Deploying Lockbox

Lockbox ships two container images. The vault API connects to PostgreSQL, Redis, and
your chosen vault provider. Hosted fields serves card-entry forms on a separate origin.

## Images

### Use a release

Use the same [Lockbox release](https://github.com/idan-rubin/lockbox/releases) for both
services. Each release includes Linux AMD64 and ARM64 images, CycloneDX software bills
of materials, checksums, and an `images.txt` file with the two multi-platform registry
digests. The React wallet SDK is versioned separately.

To pull by digest, download `images.txt` from the release and run the following in its
directory. If registry access requires a login, you can use the downloadable archives.

```bash
while read -r image; do docker pull "$image"; done < images.txt
```

To load images offline, download `SHA256SUMS` and both `.tar.gz` files for your platform
into an empty directory. This Linux example uses version 0.3.0 on AMD64. Set
`arch=arm64` for ARM64.

```bash
(
  set -e
  arch=amd64
  for service in vault-api hosted-fields; do
    archive="lockbox-${service}-0.3.0-linux-${arch}.tar.gz"
    awk -v file="$archive" '$2 == file' SHA256SUMS | sha256sum --check -
    docker load --input "$archive"
  done
)
```

Each archive loads as `ghcr.io/idan-rubin/lockbox/<service>:0.3.0-<arch>`.
The registry also provides the version tag `:0.3.0` for both platforms.
Pin the digests in `images.txt` for production. If you run 0.2.0, plan downtime
for the [card metadata migration](#upgrading-card-metadata) and follow the
[upgrade checklist](#before-the-first-deploy-over-a-vault-that-already-stores-cards).

### Switch to the v1 API

**Do not point a 0.2.0 or newer vault at a 0.1.0 database.** The new PostgreSQL schema
requires `reveal_tokens.key_id` and has no in-place upgrade from 0.1.0. Preserve
the old database and its encryption keys. If you need existing data, plan and
verify a separate transfer before switching. For a fresh start, provision an
empty database and issue new tenant keys after initialization.

Replace `/api/v2/` with `/api/v1/` in backend calls, proxies and smoke tests.
Check all six [public routes](../../API.md#public-api). Build your frontend with
wallet SDK 0.2.0. Keep the vault base URL and `/api/iframe/` paths unchanged.

Pause new checkouts and let in-flight requests finish. Follow the steps to
[stop the vault](#when-to-stop-the-vault) before changing databases. Switch
both images and all clients together. Mismatched versions return 404 on public
API calls. Reload open checkout pages, then verify session creation, saved-card
listing and session revocation before resuming traffic. A rollback requires the
matching clients, images, database and keys. Reconcile any writes made after
the switch before returning to the original database.

### Configure hosted fields

The release image requires two environment variables. Set them on the hosted fields
container or in its Kubernetes Deployment. The container needs writable space at
`/tmp` when the root filesystem is read-only. For example, with a local TLS proxy in
front of port 5173, start the form with the following settings.

```bash
docker run --rm --read-only --tmpfs /tmp:rw,nosuid,nodev,noexec \
  --cap-drop=ALL --security-opt=no-new-privileges -p 127.0.0.1:5173:8080 \
  -e VITE_VAULT_API_URL=https://api.lockbox.example \
  -e VITE_ALLOWED_ORIGINS=https://app.example \
  ghcr.io/idan-rubin/lockbox/hosted-fields:0.3.0
```

Use the image reference loaded from the archive if working offline. Set the vault's
`LOCKBOX_IFRAME_ORIGIN` to the public form origin and `LOCKBOX_FRAME_ANCESTORS` to
the checkout origins. Configure the vault's data stores and keys as described under
[Kubernetes](#kubernetes).

### Build from source

From the repository root, you can set default origins at build time. The Compose
stack and `scripts/deploy.sh` use this option. Container environment variables override
these defaults at startup.

```bash
docker build -f apps/vault-api/Dockerfile -t lockbox/vault-api .
docker build -f apps/hosted-fields/Dockerfile \
  --build-arg VITE_VAULT_API_URL=https://api.lockbox.example \
  --build-arg VITE_ALLOWED_ORIGINS=https://app.example \
  -t lockbox/hosted-fields .
```

- Hosted fields refuses to start with missing or invalid origins. Use lowercase
  `https://host[:port]` with no path or wildcard. `VITE_VAULT_API_URL` takes a single
  origin. `VITE_ALLOWED_ORIGINS` takes a comma-separated list without spaces.
- For local development, fields served on `localhost` or `127.0.0.1` also accept
  `http://localhost[:port]` and `http://127.0.0.1[:port]`. On any other hostname,
  including `fields.lockbox.local`, the form ignores those HTTP entries in the list
  and requires an HTTPS vault API and at least one HTTPS embedding app.
- At startup the container uses the same values for the form and the response headers
  (`apps/hosted-fields/nginx-headers.sh`). Every response carries these headers, with the
  vault API origin in `connect-src` and the allowed origins in `frame-ancestors`. The policy
  is one header; it is wrapped here.

  ```text
  Content-Security-Policy: default-src 'none'; script-src 'self';
    style-src 'self' 'unsafe-inline'; connect-src 'self' https://api.lockbox.example;
    frame-ancestors https://app.example; base-uri 'none'; form-action 'none';
    img-src 'self' data:
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  Permissions-Policy: camera=(), microphone=(), geolocation=()
  Strict-Transport-Security: max-age=31536000
  Cross-Origin-Opener-Policy: same-origin
  ```

  The image sends no `X-Frame-Options`: `frame-ancestors` decides which pages may embed the
  form. The document is sent with `Cache-Control: no-store`. Files under `/assets/` also
  carry `Cross-Origin-Resource-Policy: same-origin`.

- `scripts/deploy.sh` tags images with the commit SHA and pins them by registry digest in
  the kustomize overlay; never `:latest`. It builds the production images without the build
  cache, so every production build takes the package updates again.
- Base images are **pinned by digest** in the Dockerfiles, in `docker-compose.yml` and in the
  local overlay's datastores; Dependabot opens PRs to bump the tag+digest.
- Both images take the package updates of their operating system when they are built. The
  vault-api build stops when the package index cannot be read.
- Both images run as **non-root** (vault-api via `USER node`; hosted-fields via the
  `nginxinc/nginx-unprivileged` base, uid 101, listening on **8080**). The vault-api image
  ships without npm, npx, corepack and yarn.
- `.dockerignore` keeps `.env` and `.envrc` files and every `scripts/values.*` file except
  the two example files out of the build context.
- CI (`.github/workflows/ci.yml`) builds both images and scans them. The scan fails the build
  on a high or critical issue that has a fix. The SBOM of each image is produced and uploaded
  also when the scan fails.
- Nothing here signs an image or records its provenance. Add that in your own pipeline when
  your deployment requires it.

### Release a version

Protect `main` and restrict creation of `v*` tags to release administrators.
Block updates and deletion of those tags. Restrict the `container-release`
environment to `v*` tags. Any configured environment rules still apply.

The [container workflow](../../.github/workflows/containers.yml) checks that
`apps/vault-api/package.json` and `apps/hosted-fields/package.json` share a version
and that `releases/X.Y.Z.md` contains the notes for that version.
Pull requests that change the packaging run a rehearsal. Both architectures build
and run the images, test a card round trip in Chromium, scan the images, and export
archives. The rehearsal loads those archives and checks their hashes, architecture,
version and commit without publishing.

To run the container tests locally after the [quickstart](../../README.md#quickstart),
build from the repository root without origin defaults.

```bash
docker build -t lockbox/vault-api:test -f apps/vault-api/Dockerfile .
docker build -t lockbox/hosted-fields:test -f apps/hosted-fields/Dockerfile .
bash scripts/smoke-images.sh lockbox/vault-api:test lockbox/hosted-fields:test --e2e
```

Container publishing is manual. Once the release PR is merged, wait for CI on
the exact `main` commit to pass. Set `TESTED_COMMIT` to its full SHA.
Fetch that commit and push only the new tag.
Neither merging nor pushing the tag publishes anything.

```bash
git fetch origin main
git tag v0.3.0 "$TESTED_COMMIT"
git push origin refs/tags/v0.3.0
```

When ready to publish, a repository administrator starts a fresh run.

```bash
gh workflow run containers.yml --ref v0.3.0
```

The workflow publishes the scanned images to GHCR and attaches the
archives, checksums, registry digests and bills of materials to the GitHub Release.
For the first release, verify both packages' visibility in GitHub Packages and
test anonymous pulls before advertising public registry access. The `wallet-v*`
tags run the separate wallet workflow.

The workflow creates a draft before pushing the images. If publication stops,
inspect the draft and both registry packages. Delete an incomplete draft and
retry only after confirming that no image tags were pushed for that version.
If any tags were pushed, keep the draft for investigation and use a new patch
version for the next release.

Only the first attempt of a run can publish. To retry an unpublished version,
repeat the manual command for the existing tag. The new run checks main CI
and builds and tests fresh artifacts.

Keep one published GitHub Release. After verifying the new downloads, checksums
and registry images, manually delete the previous release and its attached files
from the Releases page. Keep its Git tag and registry images. The workflow
does not delete releases or deploy to a running vault.

### Publish the wallet SDK

Before the first wallet release, protect `main`, restrict creation of `wallet-v*` tags
to release administrators, and block updates and deletion. In GitHub, create the
`wallet-release` environment, restrict it to those tags and add required reviewers.
Use a separate reviewer and enable **Prevent self-review** where possible.

Wait for the push workflow on `main` to pass. Tag that exact commit with
`wallet-vX.Y.Z`, using the version in `packages/wallet/package.json`. Review the build
and approve the deployment. Publishing requires a recorded approval for this run.
If you tagged before CI finished, rerun the original release workflow after CI passes.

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

The compose stack is for local development only. PostgreSQL and Redis are published on the
loopback address (`127.0.0.1`) only. The vault API refuses to start until `.env` sets
`LOCKBOX_SESSION_SECRET` and `LOCKBOX_KMS_SECRET` to at least 32 characters each; the
commands above generate both.

## Kubernetes

- The namespace, Deployments, and Services are in [the base manifests](base/workloads.yaml).
- The [local overlay](overlays/local/kustomization.yaml) includes development datastores.
  Its PostgreSQL and Redis are pinned by digest and run as the unprivileged user of their
  image, with no capabilities and a read-only root filesystem. They are for local use: they
  have no TLS, and their data is in `emptyDir` volumes and is ephemeral.
- The [production overlay](overlays/prod/kustomization.yaml) uses externally configured
  services and deploys no datastore. For production use a managed or replicated PostgreSQL
  with backups that have been restored in a test, and a Redis with TLS and a password.
- `scripts/deploy.sh` writes the `lockbox-secrets` Secret. The
  [example Secret](lockbox-secrets.example.yaml) documents its keys.
- The readiness probe of the vault calls `/readyz`, which answers only `ok` or `degraded`.
  Which dependency failed is in the vault's log line `readiness_degraded`.

### Per-environment configuration

- Serve hosted fields on a dedicated HTTPS origin and include it in
  `LOCKBOX_IFRAME_ORIGIN`. Use the actual embedding app origins for `LOCKBOX_FRAME_ANCESTORS`.
- For the prebuilt hosted fields image, add `VITE_VAULT_API_URL` and `VITE_ALLOWED_ORIGINS`
  to the pod environment as described under [Configure hosted fields](#configure-hosted-fields).
  Restart the pods after changing the origins.
- `./scripts/deploy.sh prod` uses envelope encryption with Vault Transit. It refuses an
  existing `provider-backed` vault because its external references cannot be read as
  envelopes. Migrate those cards and the vault to envelope storage separately before
  using this deploy path.
- The deploy requires `LOCKBOX_TRANSIT_ADDR`, an `https://` address, and one way to sign in
  to the key service, chosen with `LOCKBOX_TRANSIT_AUTH`. Any other value is refused.
  - `token`, the default, needs `LOCKBOX_TRANSIT_TOKEN`. The token is long-lived, so in
    production the vault logs a warning when it starts. The deploy and the vault both refuse
    `LOCKBOX_TRANSIT_K8S_ROLE`, `LOCKBOX_TRANSIT_K8S_MOUNT` and `LOCKBOX_TRANSIT_K8S_JWT_PATH`
    with this sign-in.
  - `kubernetes` needs `LOCKBOX_TRANSIT_K8S_ROLE`. The vault signs in with the pod's service
    account token and works with the short-lived token it gets back.
    `LOCKBOX_TRANSIT_K8S_MOUNT` (default `kubernetes`) is where the key service mounts its
    Kubernetes sign-in. `LOCKBOX_TRANSIT_K8S_JWT_PATH` (default
    `/var/run/secrets/kubernetes.io/serviceaccount/token`) is the token file in the pod. The
    deploy and the vault both refuse `LOCKBOX_TRANSIT_TOKEN` with this sign-in, and a deploy
    that moves to it takes the token out of `lockbox-secrets`.
- With `LOCKBOX_TRANSIT_AUTH=kubernetes` the key service has to be set up for the sign-in, and
  that is the operator's job. Before deploying, bind the role exclusively to service account
  `vault-api` in namespace `lockbox`. Replace any existing binding to `default`. The manifests
  create the dedicated account and disable token mounting for hosted fields. Give the role
  a policy that allows only encrypt and decrypt on the one Transit key
  (`LOCKBOX_TRANSIT_KEY_NAME`, default `lockbox`). Besides
  the sign-in, the vault calls only `transit/encrypt/<key name>` and
  `transit/decrypt/<key name>`.
- `DATABASE_URL` must set `sslmode=verify-full`. The vault then checks the certificate and
  the host name of the database server. `REDIS_URL` must start with `rediss://`, hold the
  password of the Redis server, as `rediss://:PASSWORD@HOST:PORT`, and carry no query string.
  In production the vault does not start with any other address, and the deploy refuses one
  before it changes anything. The deploy also refuses a database address that sets `sslmode`
  twice or names more than one host. Neither shows the address in its message.
- A database, Redis or key service whose certificate comes from a private certificate
  authority must be trusted by the vault pods. The manifests here do not do that for you, and
  in production the vault does not start with `NODE_TLS_REJECT_UNAUTHORIZED=0`. The steps:
  1. Create a ConfigMap with the authority's certificate in the `lockbox` namespace. Before
     the first deploy the namespace does not exist yet: create it first with
     `kubectl create namespace lockbox`.

     ```bash
     kubectl -n lockbox create configmap lockbox-ca --from-file=ca.crt=<path>
     ```

  2. In `infra/k8s/overlays/prod/vault-api-env.yaml`, add the ConfigMap as a volume of the
     pod, mount it read-only into the `vault-api` container, and add `NODE_EXTRA_CA_CERTS`
     with the mounted path to the `env` list. Below its `metadata` the file then reads:

     ```yaml
     spec:
       template:
         spec:
           volumes:
             - name: private-ca
               configMap: { name: lockbox-ca }
           containers:
             - name: vault-api
               env:
                 - { name: LOCKBOX_VAULT_PROVIDER, value: envelope }
                 - { name: LOCKBOX_KMS, value: transit }
                 - { name: NODE_EXTRA_CA_CERTS, value: /etc/lockbox-ca/ca.crt }
               volumeMounts:
                 - { name: private-ca, mountPath: /etc/lockbox-ca, readOnly: true }
     ```

  3. Commit the change. The deploy refuses to run with uncommitted changes.

  For the database alone there is a second way: mount the file in the same way and name it in
  `DATABASE_URL` as `sslrootcert=<path>`, beside `sslmode=verify-full`. On a vault that
  already runs, that changes the address. [Stop the vault](#when-to-stop-the-vault)
  and set `LOCKBOX_DATABASE_MOVED=true` for that deploy.

- The vault gives a database connection 10 seconds to open and a statement 15 seconds to
  finish. It applies its migrations when it starts, on a connection of their own that has no
  statement deadline. Do not put `statement_timeout` into `DATABASE_URL`: a value in the
  address replaces the vault's own, also on the migration connection.
- The deploy passes these limits on to the vault when the values file sets them, and takes
  them out of `lockbox-secrets` again when it no longer does: `LOCKBOX_REVEAL_DAILY_CAP`
  (default 1000), `LOCKBOX_RETENTION_DAYS` (default 90), `LOCKBOX_AUDIT_RETENTION_DAYS`
  (default 400, at least 365), `LOCKBOX_TENANT_TOKENIZATION_ATTEMPTS_PER_MINUTE`
  (default 100), `LOCKBOX_MAX_CARDS_PER_USER` (default 20),
  `LOCKBOX_MAX_CARDS_PER_TENANT` (default 10,000),
  `LOCKBOX_MAX_CARD_ROWS_PER_USER` (default 200) and
  `LOCKBOX_MAX_CARD_ROWS_PER_TENANT` (default 20,000). Each is a whole
  number from 1 up. [SECURITY.md](../../SECURITY.md) says what each one does.
- Set the tokenization limit for peak attempts per minute, including retries and
  invalid card details. Each tenant gets the configured allowance independently.
  The separate 20-per-minute limit on a browser user or the tenant's secret keys
  still applies.
- When omitted, each row limit rises to match its active card limit if that limit
  exceeds the default. The vault and deploy script reject an explicit row limit
  below the corresponding active limit. Allow space for deleted cards during
  retention. For example, for 300 active cards and 50 deletions per user during
  retention, set `LOCKBOX_MAX_CARD_ROWS_PER_USER=350`.
- The startup migrations add `card_reservations` and clear default flags on deleted cards.
  Existing cards count immediately and remain readable and deletable above the new
  limits. Use the same limits on every replica.
  Finish rolling out the vault before relying on the limits across replicas.
- Failed DNS lookups and connection attempts release the slot. A timeout after
  connecting can leave the write uncertain. Check `card_storage_unconfirmed` for
  the affected secret type.
- If the database fails to acknowledge a reservation, the vault logs
  `card_reservation_unconfirmed` with the tenant and card IDs and attempts to free
  the slot. If cleanup fails, it logs `card_cleanup_failed`. Use the
  [reservation commands](#reconciling-card-reservations) after a crash or failed cleanup.
- A shorter retention period deletes data at the next purge, which runs a minute after a pod
  starts. The deploy therefore refuses to lower `LOCKBOX_RETENTION_DAYS` or
  `LOCKBOX_AUDIT_RETENTION_DAYS` below the value `lockbox-secrets` holds, also when the
  values file no longer sets it and the default is lower. `LOCKBOX_RETENTION_REDUCED=true`
  lifts the refusal for that one run. When the secret holds no period and a vault already
  runs, the deploy compares with the vault's default (90 and 400 days); only a first deploy,
  with no vault running, is not compared.

### Reconciling card reservations

Run these commands inside a vault pod. Listing returns only tenant and card IDs and
creation times. A reservation can belong to a save still in progress.

```sh
node dist/admin.js list-card-reservations --tenant "$TENANT_ID"
```

Drain in-flight saves. Check the provider's records for `<tenantId>:<cardId>:pan`,
`<tenantId>:<cardId>:metadata` and `<tenantId>:<cardId>:cvv`. Resolve any outstanding
write or cleanup. Pass the confirmation flag only once all three objects are gone.
The command cannot query the provider by associated data.

```sh
node dist/admin.js release-card-reservation --tenant "$TENANT_ID" \
  --card-id "$CARD_ID" --confirm-provider-clean
```

A release requires a matching reservation older than 15 minutes and no saved card.
Age alone never releases a slot. If audit delivery fails, check the list again.
Retrying delivers pending events even when the reservation has already been removed.

### Network policies

`./scripts/deploy.sh prod` applies these to the `lockbox` namespace, before it applies the
workloads:

- Everything is denied by default, in both directions. DNS lookups to `kube-system` are
  allowed.
- The vault API, hosted fields and cert-manager's HTTP-01 solver accept connections only
  from the ingress controller's namespace (`INGRESS_NAMESPACE`, `kube-system` by default).
- The vault API may connect only to the `CIDR:PORT` entries in `VAULT_EGRESS`: its
  database, Redis and the transit KMS. Entries are separated by spaces. A range is /8 or
  narrower for IPv4 and /32 or narrower for IPv6, and a port is 1 to 65535. The deploy
  refuses to run without that list, and with an entry outside these limits.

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
that holds only them, and never to the whole pod network. Entries are addresses or CIDR
ranges of /8 or narrower, separated by commas; the deploy refuses anything else. The vault
does not start in production without the list.

## Production deploys

`./scripts/deploy.sh prod` is the production deploy path. It reads `scripts/values.prod.env`
(copy [the example](../../scripts/values.prod.env.example)) and works in this order:

1. It checks the settings and reads the running vault and its secret. Nothing changes before
   these checks pass. It refuses to run:
   - with uncommitted changes in the repository
   - with an example value that was left unedited: a `REPLACE_ME` placeholder or an
     `example.com` host
   - without `LOCKBOX_KUBE_CONTEXT`, or when kubectl's current context is not the one it
     names. The deploy compares the two before it reads anything from the cluster.
     `./scripts/deploy.sh local` makes the same comparison when the setting is there. Every
     later call to the cluster names that context, in the deploy and in
     `scripts/seed-tenant.sh`.
   - when `DATABASE_URL` does not set `sslmode=verify-full` or names more than one host, or
     `REDIS_URL` is not `rediss://` with a password and without a query string
   - when `ALLOWED_ORIGINS` holds white space, an origin that does not start with `https://`,
     or one that points at `localhost` or `127.0.0.1`
   - with Transit sign-in settings that
     [Per-environment configuration](#per-environment-configuration) rules out
   - over a `provider-backed` vault, or before you
     [stop the vault](#when-to-stop-the-vault) for a switch from local keys to Transit,
     a database move, a change to `REDIS_URL`, a card metadata or session token format
     change or a session signing key rotation
   - with a `LOCKBOX_TRUST_PROXY` or `VAULT_EGRESS` entry outside the limits under
     [Network policies](#network-policies)
   - when a limit, `LOCKBOX_EXEC_TIMEOUT` or `LOCKBOX_VAULT_STARTUP_SECONDS` is not a positive integer, or
     `LOCKBOX_AUDIT_RETENTION_DAYS` is below 365
   - when it would lower a retention period that `lockbox-secrets` holds and
     `LOCKBOX_RETENTION_REDUCED=true` is not set
   - when `LOCKBOX_SESSION_PREVIOUS_SECRET` is shorter than 32 characters, is a development
     value, or is the session secret the cluster still holds
     ([Rotating the session secret](#rotating-the-session-secret))
   - when it cannot read the cluster, or the cluster holds a secret the vault would not start
     with
     ([When the deploy refuses a secret the cluster holds](#when-the-deploy-refuses-a-secret-the-cluster-holds))
   - when `DATABASE_URL` differs from the one in `lockbox-secrets` and
     `LOCKBOX_DATABASE_MOVED=true` is not set. An address that differs only in `sslmode` is
     the same database and needs no setting.
2. It builds and pushes both images and pins them by registry digest. In production it
   rechecks the Secret and vault deployment settings after the builds. Run only one
   deploy or rotation at a time. These checks do not lock the cluster.
3. It writes the namespace and `lockbox-secrets`. It generates a new `LOCKBOX_SESSION_SECRET`
   when the secret holds none or the Redis address changes. Otherwise it keeps the current
   one. It removes settings dropped from the values file and keeps keys it does not manage.
   It prints the names of both.
4. It applies the network policies, then the workloads, then the ingress: a Traefik
   `IngressRoute` and a cert-manager `Certificate`. Use a Traefik controller and CRD
   that support [route access logging](https://doc.traefik.io/traefik/reference/routing-configuration/kubernetes/crd/http/ingressroute/).
   Before building images or changing the cluster, the script uses `kubectl explain`
   to check for the field in the installed schema. The hosted-fields route sets
   `observability.accessLogs` to `false`. Verify with a
   harmless marker in the path and query that ingress and downstream logs omit both.
5. It waits for the rollout. The image digests and a hash of the settings go out in one
   apply, so a deploy is one rollout. A changed value in `lockbox-secrets` changes the hash
   and restarts the vault pods, because pods read the secret only when they start. A deploy
   that retires the previous key is such a change.
6. It runs `verify-keys` in a running vault pod while the vault holds a previous key, when
   `LOCKBOX_DATABASE_MOVED=true`, and when the previous key is being retired.
7. It registers the tenants in `LOCKBOX_SEED` when that is set, then runs a smoke test:
   `/readyz` of a pod of this release must answer. `LOCKBOX_SEED` is for importing keys that
   already exist; new keys come from `issue-key`
   ([Commands in the vault pod](#commands-in-the-vault-pod)).

A command that the deploy runs in the vault pod (`verify-keys`, the seeding) may take
`LOCKBOX_EXEC_TIMEOUT` seconds, 600 by default. After that the deploy ends the command and
stops. What the command already started in the pod is not undone. The deadline needs the
coreutils `timeout` tool (or `gtimeout`) on the machine that deploys; without it the commands
run with no deadline. Ctrl-C during such a command ends the command and the deploy, except
with a `timeout` tool too old to know `--foreground`, where the command runs to its deadline
first.

While it runs, the deploy writes the image digests and the settings hash into
`infra/k8s/overlays/prod/kustomization.yaml` and `config-hash.yaml` beside it. It restores
both files afterwards.

The vault initializes an empty PostgreSQL database from
`apps/vault-api/drizzle/0000_init.sql` on first start. Later starts reuse the schema and data.
The pre-release database layout has been replaced. For a development reset, provision
an empty database, point `DATABASE_URL` at it, start the vault and issue new tenant keys.
Keep the previous database separate if you need its data. Startup never drops tables
or imports the old schema. Each reveal token now requires an issuing key.

If a deploy stops partway, fix the cause and run it again. A pod that restarts after the
secret changes but before the rollout reads the new settings with the old image.

### When to stop the vault

Plan downtime for these production changes. Routine deploys can roll out with
the vault running.

- **First upgrade from plaintext card metadata.** Stop all old vault pods before the
  schema migration. See [Upgrading card metadata](#upgrading-card-metadata).
- **First upgrade from an earlier session token format.** The deploy checks the
  `lockbox/session-format` annotation on the vault pod template. If it is missing or
  differs from this release's format, stop the vault once before upgrading, even if
  it already uses Transit. A first install has no old Deployment to stop.
- **Session signing key rotation.** Stop the vault before removing the current signer
  from `lockbox-secrets`, or adding or changing `LOCKBOX_SESSION_PREVIOUS_SECRET`.
  New pods can accept the old key, but old pods cannot verify sessions signed with the
  new one. [Rotating the session secret](#rotating-the-session-secret) covers the steps.
- **Database move.** Stop the vault before taking the final copy so that no old pod can
  write to the source after the copy. Keep it stopped until you deploy with
  `LOCKBOX_DATABASE_MOVED=true`. The deploy treats every change to `DATABASE_URL` except
  a change to `sslmode` alone as a move. If only credentials or another connection option
  changed, confirm the database is the same and skip the copy. The stop and confirmation
  still apply.
- **Local KMS to Transit.** Stop the old pods even when the database stays in place. They
  cannot read cards or CVVs that a new pod wraps with Transit.
- **Any change to `REDIS_URL`**, including a password or TLS change. This also applies when
  the old address is missing but the vault has a session secret. Redis holds session
  revocations. To keep revoked sessions from becoming valid again, the deploy generates a
  new signing secret and removes `LOCKBOX_SESSION_PREVIOUS_SECRET` from `lockbox-secrets`.
  All open sessions end. Leave `LOCKBOX_SESSION_PREVIOUS_SECRET` out of both the values
  file and the shell for this deploy.

The deploy checks that you stopped the vault. It never scales it down for you. Before
running these commands, check that `kubectl config current-context` matches
`LOCKBOX_KUBE_CONTEXT` in `scripts/values.prod.env`.

```bash
kubectl -n lockbox scale deploy/vault-api --replicas=0
kubectl -n lockbox wait --for=delete pod -l app=vault-api --timeout=180s
kubectl -n lockbox get pods -l app=vault-api
```

Wait until the last command lists **no pods**, including terminating ones. Complete any
database copy before deploying. Allow time for both image builds. Applying the overlay
restores the replica count.
If the deploy fails before that point, the vault stays at zero replicas until you retry
or restore the previous settings and scale it back up.

### Upgrading card metadata

For the first upgrade from 0.2.0, pause checkouts, drain in-flight requests
and verify a restorable backup of the database and its keys. Once migration
starts, rolling back the image alone cannot restore service on 0.2.0.

Before running any command from this version against an existing database, stop
the old pods as described above. The production deploy checks the
`lockbox/card-metadata-format` annotation on the vault pod template. If it is
missing or differs from the new version, deployment requires zero replicas and
no remaining vault pods before and after the image builds. Migration `0003`
blocks writes to the former plaintext columns. An older binary cannot save cards or read the new metadata.

If you use an external vault, confirm it accepts the `metadata` classification,
encrypts the JSON value and enforces the associated data
`<tenantId>:<cardId>:metadata` on read. Allow one additional vault write per card
with contact details and one read per such card when listing cards. Name reads
share a five-second deadline and run at most 20 at a time per request.

For migrations the external vault must honor the `Idempotency-Key` header
across retries. Lockbox sends the card UUID. The same key must return the same
live reference after a lost reply or a killed process. A confirmed delete must
allow the key to create a new live record. Verify this behavior before upgrading.
The API logs `card_metadata_write_started` and `card_metadata_write_committed`
with the tenant and card IDs. If a start has no matching commit, check the stored
reference and the provider before removing any object.

On first startup the API checks its keys, seals existing names, email and billing
details, clears the old fields and validates the database constraint before listening.
Active cards keep older names and addresses even if they exceed current length
limits or contain line breaks. New submissions still follow the current rules.
The upgrade clears metadata on deleted cards. For active cards it omits fields
that match the [card data checks](../../API.md#hosted-fields-and-card-management).
The original CVV is unavailable for comparison. Each omission logs
`card_metadata_field_omitted` with the tenant ID, card ID and field name.
Field values stay out of the logs.

The API processes up to four cards at once per replica, with one transaction per
card. Each page logs its cumulative count as `card_metadata_migration_progress`.
On shutdown, the API finishes the current batch before exiting. The deploy allows
3,600 seconds until a successful vault rollout records `lockbox/card-metadata-migrated`
on the Deployment. An interrupted upgrade keeps this allowance on retry. Subsequent
rollouts use 300 seconds. Set `LOCKBOX_VAULT_STARTUP_SECONDS` in the deploy values file
to adjust this for your card count and vault latency. The deploy sets the startup
probe, progress deadline and rollout timeout together.

If a row fails, `card_metadata_migration_failed` identifies the tenant and card.
After a failed write to the database, the API locks the card again and checks
its saved reference. If the card already uses the vault record, the API keeps it.
Otherwise it holds the lock until deletion finishes so another replica cannot
claim the record during cleanup. If the provider never returned a reference or you see
`card_metadata_cleanup_unconfirmed`, reconcile the external vault using the IDs
and associated data above. Restart with this version to resume. Committed rows
stay migrated. Keep the old pods stopped and apply your retention policy to
earlier database logs and backups separately.

### Before the first deploy over a vault that already stores cards

This checklist applies to an existing vault on the current database schema. If you have
cards in a 0.1.0 or earlier database without `reveal_tokens.key_id`, stop here. Keep that database
and its encryption keys until you have a separate data transfer plan.

**Do not deploy this release to production before you have done this section.** The
production overlay wraps cards with Vault Transit and expects Redis over TLS with a
password and a database address that sets `sslmode=verify-full`. A vault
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
- It keeps that key under its old name as well until you retire it, so the earlier release
  can still find its key if you roll back.
- It refuses to run when the running vault uses a local key and no copy of that key is
  found, and when `DATABASE_URL` differs from the one the running vault uses. Step 4 and the
  two cases at the end of this section say how to proceed then.
- The new vault checks its keys in every pod before it listens, and does not start when a
  check fails:
  - It wraps and unwraps a throwaway data key with its current key. A Transit address, token
    or key name that does not work fails here, and so does a network rule that keeps the
    vault from Transit. The message in the pod's log ends with `Reason:` and one of three
    things: a fixed text of the key service client, such as `transit sign-in failed (403)`
    with the status the key service answered; an error code, such as `ECONNREFUSED` when
    nothing listens at the address or `ENOENT` when the service account token file is
    missing; or the kind of error, such as `TimeoutError` when no answer came in time.
  - It reads the key id of every stored card, without decrypting the cards. A card that names
    a key the vault does not hold fails here.
  - For each key it holds, it unwraps the data key of up to three cards that the key wrapped.
    When it tried cards and none unwrapped, the key under that name is not the one that
    wrapped them, and the check fails.

  A failed check keeps the new pods from becoming ready. If you stopped the vault for
  this deploy, it stays unavailable until a pod becomes ready. A stored reference that
  does not parse is logged as a warning. The [startup window](#upgrading-card-metadata)
  covers both key checks and migration.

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
     either. Prepare external datastores before the deploy. Step 4 covers copying the
     database while the vault is stopped.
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
     the card key from them and removes them itself in step 7. A `LOCKBOX_KMS_SECRET` that
     is a development value is the exception:
     [the deploy refuses it](#when-the-deploy-refuses-a-secret-the-cluster-holds). The first
     command lists the names of the keys without their values. The second removes the key
     `NAME`.

     ```bash
     kubectl -n lockbox describe secret lockbox-secrets
     kubectl -n lockbox patch secret lockbox-secrets --type=json \
       -p '[{"op":"remove","path":"/data/NAME"}]'
     ```

3. Fill in `scripts/values.prod.env`. The deploy refuses a value that is still the example's
   placeholder. Set `LOCKBOX_KUBE_CONTEXT` to the kubectl context of the production cluster.
   Redis must be reachable over TLS (`rediss://`) with its password in the address, and
   `DATABASE_URL` must end with `?sslmode=verify-full`. A CVV that waits in the old Redis is
   not carried over. CVVs live for an hour at most.

4. [Stop the vault](#when-to-stop-the-vault) before the first upgrade, switching from
   the local KMS to Transit, changing `REDIS_URL` or copying the database. Wait for all
   vault pods to disappear. If the database address stays the same or only gained
   `?sslmode=verify-full`, run the usual deploy.

   ```bash
   ./scripts/deploy.sh prod
   ```

   When the database moves, count the cards in the old database while the vault is stopped.
   Copy the database to the new `DATABASE_URL` with your database's own tools, then confirm
   the move for this deploy.

   ```bash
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

   Both key commands count each card once. A card that still needs the previous
   key for either its number or metadata counts as `previous` until both have moved.
   An unknown key on either reference takes precedence.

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
   - when `DATABASE_URL` differs in any way from the one in `lockbox-secrets`, `sslmode`
     included, also with `LOCKBOX_DATABASE_MOVED=true`
   - when `REDIS_URL` changes in the same deploy
   - when the running pod lacks this release's `verify-keys-for-retirement` command, or
     its database URL, Transit address or Transit key name differs from the target.
     Finish the configuration change in a separate deploy before retiring the key.
   - when that command fails to verify every card or its report does not show
     `"previous":0`

   Otherwise it removes the key from `lockbox-secrets` under all four names
   (`LOCKBOX_KMS_PREVIOUS_SECRET`, `LOCKBOX_KMS_PREVIOUS_KEY_ID`, `LOCKBOX_KMS_SECRET`,
   `LOCKBOX_KMS_KEY_ID`), restarts the vault and runs `verify-keys` again after the rollout.

8. Only when the deploy of step 7 has finished without an error, and its last `verify-keys`
   report shows `unknown` and `unreadable` at `0`: delete the backups of step 1, and the old
   in-cluster database and Redis with their volumes once nothing reads them.

**Going back.** Check which revision was applied before undoing a rollout. If the deploy
stopped before applying the overlay, the previous revision is still in place.
After more than one deploy of this release,
`kubectl -n lockbox rollout history deploy/vault-api` lists the revisions and
`--to-revision=<n>` chooses the one to return to.

The release before this one checks only whether a key is revoked. It knows no expiry, no
tenant status and no address ranges. Before you go back to it, revoke with `revoke-key` every
key that must stay refused: each key that has expired (for example the old key after a
rotation) and each key of a suspended tenant.

Before switching back to an earlier session token format or signer, the old database,
the local KMS or the old Redis, [stop the vault](#when-to-stop-the-vault) again.
Reconcile any writes since the copy before switching databases.
`rollout undo` restores the pod template only. Check the database, Redis and key
settings in `lockbox-secrets` before restarting. Use a fresh session secret and omit the
previous one when rolling back Redis or the session token format. Otherwise an unexpired
session from the earlier release can become valid again.

Check the restored image's Transit sign-in method while replicas are still at zero.

- The release before this one requires `LOCKBOX_TRANSIT_TOKEN` when using Transit.
  Restore a valid token in `lockbox-secrets` before starting that image. Switching to
  Kubernetes sign-in removed the token from the Secret.
- For a revision that supports Kubernetes sign-in, keep `serviceAccountName: vault-api`
  on the restored pod template. If the old template omitted it, set it after
  `rollout undo` and before scaling up. Keep the Transit role bound exclusively to
  the dedicated account.

Restore the replica count once the template and credentials agree.
If the earlier pods need connections the new network policies deny, remove those policies
as well. The next deploy applies them again.

```bash
# Only if the new pod template was applied.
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

### Commands in the vault pod

The vault image holds the operator's commands. Run one in a vault pod:

```bash
kubectl -n lockbox exec deploy/vault-api -- node dist/admin.js <command>
```

- `issue-key --tenant <uuid> [--name <text>] [--mode live|test] [--allow-cidr <cidr>]...`
  creates the tenant row when it is missing, generates the secret key inside the vault,
  stores only its hash and prints the key once. Repeat `--allow-cidr` for each range. The
  vault compares the ranges with the client address it sees, so they mean something only
  when `LOCKBOX_TRUST_PROXY` is right for the proxy in front
  ([Network policies](#network-policies)).
- `rotate-key --key-id <uuid> [--overlap-hours <n>]` issues a replacement with the same
  tenant, mode and address ranges and lets the old key expire after the overlap, 24 hours by
  default. A reveal token's `expires_at` is an upper bound. The token stops working
  earlier if its issuing key expires or is revoked.
- `list-keys --tenant <uuid>` lists the keys of a tenant.
- `revoke-key --key-id <uuid>` revokes a key. A revoked key gets `401 Invalid API key`. The
  command also ends the tenant's reveal tokens that are still open and reports their number
  as `revealTokensEnded` in its line of JSON. A pending request using the revoked key
  cannot create a token after this sweep.
- `set-tenant-status --tenant <uuid> --status active|suspended` suspends a tenant or makes
  it active again. A tenant that is not `active` gets `403 Tenant is not active`, and its
  reveal tokens are refused until it is active again.
- `list-card-reservations` and `release-card-reservation` help
  [reconcile interrupted saves](#reconciling-card-reservations).
- `verify-keys` and `rewrap-keys` check the stored cards and move them to the current key.
  Steps 5 and 6 of
  [the first deploy](#before-the-first-deploy-over-a-vault-that-already-stores-cards) show
  their reports.
- `purge` runs the retention purge once, the same one every vault pod runs each day. It
  leaves a `data_purged` audit row, prints the log line of that row as JSON on stderr and
  its counts as one line of JSON on stdout:

  ```text
  {"command":"purge","tokens":0,"mandates":0,"cards":0,"audit":0}
  ```

Key changes, tenant status changes, reservation listings and reservation releases write
audit rows with the actor `admin-cli`. A revocation, status change or reservation
release saves its pending audit event in the same database transaction. If audit delivery
fails, the change stays in effect and the command exits with an error. Retry the command
to deliver any pending events for that tenant. The scheduled purge also retries pending
events across tenants. Each event keeps its original time and is recorded once. As with any
`revoke-key` rerun, this also ends reveal tokens opened since the first run.

These commands have no sign-in of their own. Whoever may `kubectl exec` into the `lockbox`
namespace may run them, so the cluster's access control and sign-in protect this path. Grant
`exec` in that namespace only to the people who administer tenants.

`./scripts/seed-tenant.sh` stays for importing keys that already exist. It pipes the seed to
a running vault pod, so the keys appear in no manifest and no argument list. The tenant id
must be a UUID and each key at least 32 characters. A key that is already stored for another
tenant, or as the other kind of key, is not stored again: the seed names the tenant on standard
error and ends with exit code 1, and so does a deploy that seeds. New keys should come from
`issue-key`.

### Rotating the session secret

Use this procedure with an unchanged `REDIS_URL`. A
[Redis change](#when-to-stop-the-vault) ends all sessions. Otherwise the vault can verify
open sessions with `LOCKBOX_SESSION_PREVIOUS_SECRET` while it signs new ones with the new
secret.

1. In production, [stop the vault](#when-to-stop-the-vault) and wait until all vault pods
   have exited. Take the current secret as the previous one and remove it from
   `lockbox-secrets`, so that the deploy generates a new one.
   The commands are chained, so the secret is removed only when the read gave a value of at
   least 32 characters. When the last command did not run, nothing was removed: do not go on
   to step 2.

   ```bash
   LOCKBOX_SESSION_PREVIOUS_SECRET="$(kubectl -n lockbox get secret lockbox-secrets \
     -o jsonpath='{.data.LOCKBOX_SESSION_SECRET}' | base64 --decode)" &&
     [ "${#LOCKBOX_SESSION_PREVIOUS_SECRET}" -ge 32 ] &&
     export LOCKBOX_SESSION_PREVIOUS_SECRET &&
     kubectl -n lockbox patch secret lockbox-secrets --type=json \
       -p '[{"op":"remove","path":"/data/LOCKBOX_SESSION_SECRET"}]'
   ```

2. Deploy right away, from the same shell. The deploy restores the replicas with both
   secrets. Keep supplying the previous secret on any further deploy before step 3.

   ```bash
   ./scripts/deploy.sh prod
   ```

3. Once the session lifetime has passed since that rollout (`LOCKBOX_SESSION_TTL_SECONDS`,
   default 900 seconds), deploy again without the previous secret. The deploy takes it out
   of `lockbox-secrets`. The current signer stays the same, so this step can roll out with
   pods running.

   ```bash
   unset LOCKBOX_SESSION_PREVIOUS_SECRET
   ./scripts/deploy.sh prod
   ```

A `LOCKBOX_SESSION_PREVIOUS_SECRET` line in `scripts/values.prod.env` does the same as the
variable in the shell, and wins over it. The deploy refuses a previous secret that is shorter
than 32 characters, that in production is a development value, or that is the session secret
the cluster still holds.

Removing `LOCKBOX_SESSION_SECRET` from the secret without giving it as the previous one ends
every open session at the next deploy. This also requires stopping the production vault.
Browsers get a new session from the host application.

### When the deploy refuses a secret the cluster holds

The deploy checks the secrets it carries forward from `lockbox-secrets` before changing
anything. If the vault would refuse a value, the deploy stops and names the key without
showing the value. A development value is one of the
placeholders that the vault refuses outside development (`DEV_SECRET_LITERALS` in
`apps/vault-api/src/config.ts`).

- `LOCKBOX_SESSION_SECRET` is shorter than 32 characters, or in production is a development
  value. In production, [stop the vault](#when-to-stop-the-vault) first. Remove the key
  from the secret and deploy again. A new one is generated, and open sessions end.
- `LOCKBOX_SESSION_PREVIOUS_SECRET` in your values is the session secret the cluster still
  holds. To rotate, remove `LOCKBOX_SESSION_SECRET` from the secret as well, so that a new
  one is generated ([Rotating the session secret](#rotating-the-session-secret)).
- `./scripts/deploy.sh local`: `LOCKBOX_KMS_SECRET` is shorter than 32 characters. The local
  stack is throwaway: delete the namespace `lockbox` and deploy again.
- Production: `LOCKBOX_VAULT_TOKEN` is a development value. This deploy does not use the
  key. Remove it from the secret.
- Production: `LOCKBOX_KMS_SECRET` is a development value. Cards stored under that key stay
  readable when you give the key to the deploy as `LOCKBOX_KMS_PREVIOUS_SECRET`, with
  `LOCKBOX_KMS_PREVIOUS_KEY_ID` when the vault ran with a `LOCKBOX_KMS_KEY_ID` other than
  `local-dev`, and remove `LOCKBOX_KMS_SECRET` from the secret. The deploy that retires the
  previous key does not make this check, because it removes the key.

This removes the key `NAME` from the secret:

```bash
kubectl -n lockbox patch secret lockbox-secrets --type=json \
  -p '[{"op":"remove","path":"/data/NAME"}]'
```

## PCI note

vault-api, the hosted-fields origin, the vault provider, and any reveal consumer form the
cardholder-data environment. Network-segment them (see NetworkPolicies above), restrict
egress, and audit reveals.
