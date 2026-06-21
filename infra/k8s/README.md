# Deploying lockbox

Lockbox ships two deployable services plus the vault provider. Keep the cardholder-data
environment (vault-api + hosted-fields origin + the vault provider) small and segmented.

## Images

Built from the repo root:

```bash
docker build -f apps/vault-api/Dockerfile -t lockbox/vault-api .
docker build -f apps/hosted-fields/Dockerfile \
  --build-arg VITE_VAULT_API_URL=https://api.lockbox.example \
  --build-arg VITE_ALLOWED_ORIGINS=https://tovli.ai,https://beelz.ai \
  -t lockbox/hosted-fields .
```

- `VITE_*` are **build-time** (inlined into the bundle) — build per environment.
- Tag images with the commit SHA via a kustomize overlay; never `:latest`.
- Base images are **pinned by digest** in the Dockerfiles; Dependabot's `docker`
  ecosystem opens PRs to bump the tag+digest.
- Both images run as **non-root** (vault-api via `USER node`; hosted-fields via the
  `nginxinc/nginx-unprivileged` base, uid 101, listening on **8080**).

## Local stack

```bash
docker compose up --build
```

Brings up Postgres, Redis, vault-api (:8080), and hosted-fields (:5173). The compose
file is development-only; dev secrets are non-secret placeholders overridable via a
local, gitignored `.env`.

## Kubernetes

- `lockbox.yaml` — namespace, both Deployments + Services, and **NetworkPolicies**
  (base; pin images via overlay).
- `lockbox-secrets.example.yaml` — `lockbox-secrets` Secret template (apply real values out-of-band).

### Per-environment configuration

- **vault-api** `LOCKBOX_IFRAME_ORIGIN` must equal the hosted-fields origin (CORS).
- **hosted-fields** must be served from its **own dedicated origin**. A strict CSP —
  whose `frame-ancestors` allowlists only the embedding apps and `connect-src` allows
  the vault origin — **ships inside the image** (`apps/hosted-fields/nginx.conf`) with
  secure production defaults. It must be overridden per environment (e.g. via `envsubst`
  over `nginx.conf`, or a deploy overlay) and **must never** be left pointing at
  `localhost` in production. Do not rely on an edge/ingress to add the CSP — the
  anti-clickjacking `frame-ancestors` must be present even if the edge is absent.
- Choose the vault provider with `LOCKBOX_VAULT_PROVIDER` (`provider-backed` in prod).

### Network segmentation (NetworkPolicy)

`lockbox.yaml` includes default-deny ingress **and** egress for the namespace, then
allows only the flows the CDE needs:

- DNS egress to kube-dns (53/udp+tcp) — required before any other egress resolves.
- **vault-api** ingress only from the ingress controller; egress only to Postgres,
  Redis, the vault provider, and the transit KMS.
- **hosted-fields** ingress only from the ingress controller.

The ingress-controller namespace/pod labels and the external Postgres/Redis/vault/KMS
CIDRs+ports are **placeholders** (those datastores/providers run outside the cluster) —
replace them per environment and never leave `0.0.0.0/0` egress in production. Enforcement
requires a NetworkPolicy-capable CNI (Calico, Cilium, etc.).

## PCI note

vault-api, the hosted-fields origin, the vault provider, and any reveal consumer form the
cardholder-data environment. Network-segment them (see NetworkPolicies above), restrict
egress, and audit reveals.
