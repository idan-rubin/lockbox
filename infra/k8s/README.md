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

## Local stack

```bash
docker compose up --build
```

Brings up Postgres, Redis, vault-api (:8080), and hosted-fields (:5173).

## Kubernetes

- `lockbox.yaml` — namespace, both Deployments + Services (base; pin images via overlay).
- `lockbox-secrets.example.yaml` — `lockbox-secrets` Secret template (apply real values out-of-band).

### Per-environment configuration

- **vault-api** `LOCKBOX_IFRAME_ORIGIN` must equal the hosted-fields origin (CORS).
- **hosted-fields** must be served from its **own dedicated origin** with a CSP whose
  `frame-ancestors` allowlists only the embedding apps and `connect-src` allows the vault
  origin — set at the ingress/edge.
- Choose the vault provider with `LOCKBOX_VAULT_PROVIDER` (`provider-backed` in prod).

## PCI note

vault-api, the hosted-fields origin, the vault provider, and any reveal consumer form the
cardholder-data environment. Network-segment them, restrict egress, and audit reveals.
