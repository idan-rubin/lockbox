#!/usr/bin/env bash
#
# Deploy the lockbox vault (vault-api + hosted-fields) to a Kubernetes cluster.
#
# Consumer-AGNOSTIC: the platform knows nothing about which apps embed it. Every environment-
# and consumer-specific value is supplied by the operator via scripts/values.<env>.env (or the
# environment). Idempotent.
#
#   ./scripts/deploy.sh local
#   ./scripts/deploy.sh prod
#
# Operator-supplied config (see scripts/values.<env>.env.example):
#   REGISTRY                image registry/namespace (e.g. mrrubin)
#   VAULT_HOST FIELDS_HOST  public hostnames for vault-api / hosted-fields
#   ALLOWED_ORIGINS         comma-separated embedding-app origins (CSP frame-ancestors + CORS)
#   DATABASE_URL REDIS_URL  the vault's own datastores
#   LOCKBOX_SEED            JSON array of tenants to register (optional; consumers can self-register)
#   prod: LOCKBOX_TRANSIT_ADDR LOCKBOX_TRANSIT_TOKEN   Vault transit KMS for the KEK
#   prod: LOCKBOX_TRUST_PROXY                          ingress controller address range
#
set -euo pipefail

ENV="${1:-}"
case "$ENV" in
  local|prod) ;;
  *) echo "usage: $0 <local|prod>" >&2; exit 1 ;;
esac

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

VALUES="scripts/values.${ENV}.env"
if [ -f "$VALUES" ]; then set -a; . "$VALUES"; set +a; fi

# Required operator config (no consumer/host defaults baked into the platform).
: "${REGISTRY:?set REGISTRY}" "${VAULT_HOST:?set VAULT_HOST}" "${FIELDS_HOST:?set FIELDS_HOST}"
: "${ALLOWED_ORIGINS:?set ALLOWED_ORIGINS}" "${DATABASE_URL:?set DATABASE_URL}" "${REDIS_URL:?set REDIS_URL}"

# Production runs a committed revision only, so the deployed image can be traced to its source.
if [ "$ENV" = prod ] && [ -n "$(git status --porcelain)" ]; then
  echo "refusing to deploy prod with uncommitted changes" >&2; exit 1
fi

NS=lockbox
OVERLAY="infra/k8s/overlays/${ENV}"
TAG="$(git rev-parse --short HEAD)"
VAULT_IMG="${REGISTRY}/lockbox-vault-api:${TAG}"
FIELDS_IMG="${REGISTRY}/lockbox-hosted-fields:${TAG}"
if [ "$ENV" = local ]; then PLATFORM=linux/arm64; else PLATFORM=linux/amd64; fi

# VAULT_HOST / FIELDS_HOST may be space-separated lists: one shared vault, many per-product
# hostnames. Derive the Traefik match rules, cert SANs, the comma-joined iframe origins, and a
# primary host (the canonical vault the hosted-fields bundle posts to; CORS allows every origin).
join_or()        { local r=""; for h in $1;    do r="${r:+$r || }Host(\`$h\`)"; done; echo "$r"; }
join_csv_https() { local r=""; for h in $1;    do r="${r:+$r,}https://$h";       done; echo "$r"; }
join_dns()       { local r=""; for h in $1 $2; do r="${r:+$r, }\"$h\"";          done; echo "$r"; }
PRIMARY_VAULT_HOST="$(set -- $VAULT_HOST; echo "$1")"
VAULT_MATCH="$(join_or "$VAULT_HOST")"
FIELDS_MATCH="$(join_or "$FIELDS_HOST")"
CERT_DNS="$(join_dns "$VAULT_HOST" "$FIELDS_HOST")"
IFRAME_ORIGIN="$(join_csv_https "$FIELDS_HOST")"

log() { printf '\n\033[1;36m▶ %s\033[0m\n' "$*"; }

# Registry digest of a pushed image, so the cluster runs exactly the image built here.
pushed_ref() {
  local repo="${1%:*}"
  docker inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$1" \
    | grep -m1 "^${repo}@sha256:" || { echo "no registry digest for $1" >&2; return 1; }
}

# --- 1. Namespace + lockbox-secrets (all runtime config; reuse crypto across re-runs) ----
log "Namespace + lockbox-secrets"
kubectl create namespace "$NS" --dry-run=client -o yaml | kubectl apply -f -
read_or_gen() { kubectl get secret -n "$NS" lockbox-secrets -o jsonpath="{.data.$1}" 2>/dev/null | base64 -d 2>/dev/null || openssl rand -hex 32; }
SECRET_ARGS=(
  --from-literal=DATABASE_URL="$DATABASE_URL"
  --from-literal=REDIS_URL="$REDIS_URL"
  --from-literal=LOCKBOX_IFRAME_ORIGIN="$IFRAME_ORIGIN"
  --from-literal=LOCKBOX_FRAME_ANCESTORS="$ALLOWED_ORIGINS"
  --from-literal=LOCKBOX_SESSION_SECRET="$(read_or_gen LOCKBOX_SESSION_SECRET)"
)
if [ "$ENV" = local ]; then
  SECRET_ARGS+=(--from-literal=LOCKBOX_KMS_SECRET="$(read_or_gen LOCKBOX_KMS_SECRET)" --from-literal=LOCKBOX_KMS_KEY_ID=local-dev)
else
  : "${LOCKBOX_TRANSIT_TOKEN:?set LOCKBOX_TRANSIT_TOKEN for prod}" "${LOCKBOX_TRANSIT_ADDR:?set LOCKBOX_TRANSIT_ADDR for prod}"
  : "${LOCKBOX_TRUST_PROXY:?set LOCKBOX_TRUST_PROXY for prod}"
  SECRET_ARGS+=(
    --from-literal=LOCKBOX_TRANSIT_ADDR="$LOCKBOX_TRANSIT_ADDR"
    --from-literal=LOCKBOX_TRANSIT_TOKEN="$LOCKBOX_TRANSIT_TOKEN"
    --from-literal=LOCKBOX_TRANSIT_KEY_NAME="${LOCKBOX_TRANSIT_KEY_NAME:-lockbox}"
  )
fi
if [ -n "${LOCKBOX_TRUST_PROXY:-}" ]; then
  SECRET_ARGS+=(--from-literal=LOCKBOX_TRUST_PROXY="$LOCKBOX_TRUST_PROXY")
fi
kubectl create secret generic lockbox-secrets -n "$NS" "${SECRET_ARGS[@]}" --dry-run=client -o yaml | kubectl apply -f -

# --- 2. Build + push images (hosted-fields bakes its origin + CSP at build time) ----------
log "Building + pushing $VAULT_IMG"
docker build --platform "$PLATFORM" -f apps/vault-api/Dockerfile -t "$VAULT_IMG" .
docker push "$VAULT_IMG"
VAULT_REF="$(pushed_ref "$VAULT_IMG")"
log "Building + pushing $FIELDS_IMG"
docker build --platform "$PLATFORM" -f apps/hosted-fields/Dockerfile \
  --build-arg VITE_VAULT_API_URL="https://${PRIMARY_VAULT_HOST}" \
  --build-arg VITE_ALLOWED_ORIGINS="$ALLOWED_ORIGINS" \
  -t "$FIELDS_IMG" .
docker push "$FIELDS_IMG"
FIELDS_REF="$(pushed_ref "$FIELDS_IMG")"

# --- 3. Apply the overlay (digest-pinned images), then the env-derived ingress ------------
log "Applying $OVERLAY"
trap 'git checkout -- "${OVERLAY}/kustomization.yaml" 2>/dev/null || true' EXIT
( cd "$OVERLAY" && kustomize edit set image "lockbox/vault-api=${VAULT_REF}" "lockbox/hosted-fields=${FIELDS_REF}" )
kubectl apply -k "$OVERLAY"
# Restore the committed overlay (the digest pin is a transient deploy-time edit, not a repo change).
git checkout -- "${OVERLAY}/kustomization.yaml" 2>/dev/null || true

log "Applying ingress for $VAULT_HOST / $FIELDS_HOST"
if [ "$ENV" = prod ]; then
  kubectl apply -f - <<YAML
apiVersion: cert-manager.io/v1
kind: Certificate
metadata: { name: lockbox-tls, namespace: $NS }
spec:
  secretName: lockbox-tls
  issuerRef: { name: ${CLUSTER_ISSUER:-letsencrypt-prod}, kind: ClusterIssuer }
  dnsNames: [ $CERT_DNS ]
YAML
  TLS_BLOCK="tls: { secretName: lockbox-tls }"
else
  TLS_BLOCK="tls: {}"
fi
kubectl apply -f - <<YAML
apiVersion: traefik.io/v1alpha1
kind: IngressRoute
metadata: { name: lockbox-https, namespace: $NS }
spec:
  entryPoints: [ websecure ]
  routes:
    - match: $VAULT_MATCH
      kind: Rule
      services: [ { name: vault-api, port: 8080 } ]
    - match: $FIELDS_MATCH
      kind: Rule
      services: [ { name: hosted-fields, port: 80 } ]
  $TLS_BLOCK
YAML

log "Waiting for rollout"
kubectl -n "$NS" rollout status deploy/vault-api --timeout=240s
kubectl -n "$NS" rollout status deploy/hosted-fields --timeout=180s

# --- 4. Register tenants (optional; consumers may self-register instead) -------------------
if [ -n "${LOCKBOX_SEED:-}" ]; then
  log "Seeding tenants"
  ./scripts/seed-tenant.sh "$VAULT_REF" "$LOCKBOX_SEED"
fi

# --- 5. Smoke test ----------------------------------------------------------------------
log "Smoke test: /readyz"
kubectl -n "$NS" port-forward svc/vault-api 18080:8080 >/dev/null 2>&1 &
PF_PID=$!; trap 'kill $PF_PID 2>/dev/null || true' EXIT
for i in $(seq 1 20); do
  curl -fsS http://localhost:18080/readyz >/dev/null 2>&1 && { echo "  ✓ /readyz OK"; break; }
  [ "$i" = 20 ] && { echo "  ✗ /readyz never ready" >&2; exit 1; }
  sleep 1
done

cat <<DONE

✅ Lockbox vault deployed ($ENV).
   vault-api     → https://${VAULT_HOST}   (in-cluster: vault-api.${NS}.svc.cluster.local:8080)
   hosted-fields → https://${FIELDS_HOST}
DONE
