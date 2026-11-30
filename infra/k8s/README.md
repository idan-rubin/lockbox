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
- Tag images with the commit SHA via a kustomize overlay; never `:latest`.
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
- Supply environment-specific credentials out of band using the
  [Secret template](lockbox-secrets.example.yaml).

### Per-environment configuration

- Serve hosted fields on a dedicated HTTPS origin and include it in
  `LOCKBOX_IFRAME_ORIGIN`. Use the actual embedding app origins for `LOCKBOX_FRAME_ANCESTORS`.
- At image build time, set `VITE_VAULT_API_URL` to the vault API and
  `VITE_ALLOWED_ORIGINS` to the comma-separated embedding origins. The hosted-fields
  image uses these values for the browser bundle and nginx Content Security Policy.
- The production overlay uses envelope encryption with Vault Transit. An external vault
  is an alternative supported by `LOCKBOX_VAULT_PROVIDER=provider-backed`.

### Network segmentation (NetworkPolicy)

The default overlays omit the [reference NetworkPolicy](networkpolicy-cde.yaml).
It starts with default-deny ingress and egress, then permits selected traffic for
DNS, the ingress controller, the vault API's datastores, and its provider or KMS.
Adapt the selectors, CIDRs, and ports to your cluster. Apply the policies with a
NetworkPolicy-capable CNI and verify allowed and denied connections in that environment.

## PCI note

vault-api, the hosted-fields origin, the vault provider, and any reveal consumer form the
cardholder-data environment. Network-segment them (see NetworkPolicies above), restrict
egress, and audit reveals.
