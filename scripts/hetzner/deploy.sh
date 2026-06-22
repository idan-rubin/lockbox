#!/usr/bin/env bash
#
# Reproducible prod deploy of the lockbox vault to the Hetzner k3s cluster. Idempotent.
# AMD64 images pushed to mrrubin Docker Hub; envelope provider with the KEK in the Vault
# transit engine; cert-manager TLS via Traefik on vault/fields.tovli.ai.
#
# PREREQUISITES (external — supply before running):
#   - DNS: vault.tovli.ai and fields.tovli.ai A records → the Hetzner floating IP (95.216.178.250).
#     cert-manager ACME fails without them.
#   - KUBECONFIG=~/.kube/hetzner-tovli-kubeconfig (default below).
#   - docker login for the mrrubin Docker Hub namespace.
#   - Vault transit engine reachable in-cluster; export LOCKBOX_TRANSIT_TOKEN (required) and
#     optionally LOCKBOX_TRANSIT_ADDR (default http://vault.beelz.svc.cluster.local:8200).
#
#   LOCKBOX_TRANSIT_TOKEN=... ./scripts/hetzner/deploy.sh
#
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"

export KUBECONFIG="${KUBECONFIG:-$HOME/.kube/hetzner-tovli-kubeconfig}"
NS=lockbox
DATA_NS=tovli
OVERLAY=infra/k8s/overlays/hetzner
TAG="$(git rev-parse --short HEAD)"
REGISTRY="${DOCKER_REGISTRY:-mrrubin}"
VAULT_IMG="${REGISTRY}/lockbox-vault-api:${TAG}"
FIELDS_IMG="${REGISTRY}/lockbox-hosted-fields:${TAG}"

VAULT_HOST=vault.tovli.ai
FIELDS_HOST=fields.tovli.ai
ALLOWED_ORIGINS="https://tovli.ai,https://www.tovli.ai,https://beelz.ai,https://www.beelz.ai"
TRANSIT_ADDR="${LOCKBOX_TRANSIT_ADDR:-https://vault.beelz.svc.cluster.local:8200}"
# tenant_id is a UUID column; opaque (the vault maps key -> tenant). Stable across envs.
TOVLI_TENANT=11111111-1111-1111-1111-111111111111
BEELZ_TENANT=22222222-2222-2222-2222-222222222222

log() { printf '\n\033[1;36m▶ %s\033[0m\n' "$*"; }

[ -n "${LOCKBOX_TRANSIT_TOKEN:-}" ] || { echo "LOCKBOX_TRANSIT_TOKEN is required (Vault transit token for the KEK)." >&2; exit 1; }

# --- 1. Discover Postgres creds; ensure the vault database -------------------------------
log "Discovering Postgres credentials"
PG_URL="$(for s in lockbox-secrets nekuda-secrets; do
  kubectl get secret -n "$DATA_NS" "$s" -o jsonpath='{.data.postgres-url}' 2>/dev/null | base64 -d 2>/dev/null && break || true
done)"
[ -n "$PG_URL" ] || { echo "Could not read postgres-url from $DATA_NS secrets" >&2; exit 1; }
PG_CORE="$(printf '%s' "$PG_URL" | sed -E 's#^[a-z+]+://##; s#/[^/]*$##')"
VAULT_DB_URL="postgresql://${PG_CORE}/lockbox_vault"
REDIS_URL="redis://redis.${DATA_NS}.svc.cluster.local:6379"

log "Ensuring database lockbox_vault exists"
PGPOD="$(kubectl get pods -n "$DATA_NS" -l app=postgres -o jsonpath='{.items[0].metadata.name}')"
kubectl exec -i -n "$DATA_NS" "$PGPOD" -- psql -U tovli -d tovli <<'SQL'
SELECT 'CREATE DATABASE lockbox_vault' WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'lockbox_vault')
\gexec
SQL

# --- 2. Namespace + lockbox-secrets (reuse crypto material across re-runs) ---------------
log "Creating namespace + lockbox-secrets"
kubectl create namespace "$NS" --dry-run=client -o yaml | kubectl apply -f -
read_or_gen() { kubectl get secret -n "$NS" lockbox-secrets -o jsonpath="{.data.$1}" 2>/dev/null | base64 -d 2>/dev/null || openssl rand -hex 32; }
SESSION_SECRET="$(read_or_gen LOCKBOX_SESSION_SECRET)"
kubectl create secret generic lockbox-secrets -n "$NS" \
  --from-literal=DATABASE_URL="$VAULT_DB_URL" \
  --from-literal=REDIS_URL="$REDIS_URL" \
  --from-literal=LOCKBOX_SESSION_SECRET="$SESSION_SECRET" \
  --from-literal=LOCKBOX_TRANSIT_ADDR="$TRANSIT_ADDR" \
  --from-literal=LOCKBOX_TRANSIT_TOKEN="$LOCKBOX_TRANSIT_TOKEN" \
  --from-literal=LOCKBOX_TRANSIT_KEY_NAME=lockbox \
  --dry-run=client -o yaml | kubectl apply -f -

# --- 3. Build + push AMD64 images -------------------------------------------------------
log "Building + pushing $VAULT_IMG"
docker build --platform linux/amd64 -f apps/vault-api/Dockerfile -t "$VAULT_IMG" .
docker push "$VAULT_IMG"
log "Building + pushing $FIELDS_IMG"
docker build --platform linux/amd64 -f apps/hosted-fields/Dockerfile \
  --build-arg VITE_VAULT_API_URL="https://${VAULT_HOST}" \
  --build-arg VITE_ALLOWED_ORIGINS="$ALLOWED_ORIGINS" \
  -t "$FIELDS_IMG" .
docker push "$FIELDS_IMG"

# --- 4. Apply the overlay with SHA-pinned images ----------------------------------------
log "Applying $OVERLAY"
( cd "$OVERLAY" && kustomize edit set image "lockbox/vault-api=${VAULT_IMG}" "lockbox/hosted-fields=${FIELDS_IMG}" )
kubectl apply -k "$OVERLAY"
( cd "$OVERLAY" && kustomize edit set image "lockbox/vault-api=mrrubin/lockbox-vault-api:prod" "lockbox/hosted-fields=mrrubin/lockbox-hosted-fields:prod" )

log "Waiting for rollout"
kubectl -n "$NS" rollout status deploy/vault-api --timeout=240s
kubectl -n "$NS" rollout status deploy/hosted-fields --timeout=180s

# --- 5. Seed tenant keys. Reuse keys already provisioned in the product secrets so the
#        vault and products stay in lockstep; generate strong keys only on first run. -----
log "Resolving tenant keys"
prod_key() { # $1=secret-key-name  -> existing value in tovli/lockbox-secrets, else a fresh key with prefix $2
  kubectl get secret -n "$DATA_NS" lockbox-secrets -o jsonpath="{.data.$1}" 2>/dev/null | base64 -d 2>/dev/null \
    || echo "$2_live_$(openssl rand -hex 16)"
}
TOVLI_PK="$(prod_key lockbox-api-key pk)"
TOVLI_SK="$(prod_key lockbox-api-secret sk)"
BEELZ_PK="${BEELZ_PK:-pk_live_$(openssl rand -hex 16)}"
BEELZ_SK="${BEELZ_SK:-sk_live_$(openssl rand -hex 16)}"
SEED_JSON="[{\"tenantId\":\"${TOVLI_TENANT}\",\"publicKey\":\"${TOVLI_PK}\",\"secretKey\":\"${TOVLI_SK}\",\"mode\":\"live\"},{\"tenantId\":\"${BEELZ_TENANT}\",\"publicKey\":\"${BEELZ_PK}\",\"secretKey\":\"${BEELZ_SK}\",\"mode\":\"live\"}]"
kubectl delete job lockbox-seed -n "$NS" --ignore-not-found
kubectl apply -f - <<YAML
apiVersion: batch/v1
kind: Job
metadata:
  name: lockbox-seed
  namespace: $NS
spec:
  backoffLimit: 2
  ttlSecondsAfterFinished: 120
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: seed
          image: $VAULT_IMG
          imagePullPolicy: IfNotPresent
          command: ["node", "dist/seed.js"]
          envFrom:
            - secretRef:
                name: lockbox-secrets
          env:
            - { name: NODE_ENV, value: production }
            - { name: LOCKBOX_SEED, value: '$SEED_JSON' }
YAML
kubectl -n "$NS" wait --for=condition=complete job/lockbox-seed --timeout=120s
kubectl -n "$NS" logs job/lockbox-seed

cat <<DONE

✅ Lockbox vault deployed to Hetzner.
   vault-api     → https://${VAULT_HOST}
   hosted-fields → https://${FIELDS_HOST}   (TLS via cert-manager; needs the DNS A records)

Wire the products' lockbox-secrets to these keys (tovli shown; beelz uses beelz_* below):
   tovli  lockbox-api-key=${TOVLI_PK}  lockbox-api-secret=${TOVLI_SK}
   beelz  public=${BEELZ_PK}  secret=${BEELZ_SK}
DONE
