#!/usr/bin/env bash
#
# Reproducible local deploy of the lockbox vault (vault-api + hosted-fields) to
# docker-desktop k8s. Idempotent: safe to re-run. ARM images, envelope provider,
# in-cluster Postgres/Redis (reused from the tovli namespace), Traefik on *.tovli.local.
#
#   ./scripts/local-k8s/deploy.sh
#
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"

NS=lockbox
DATA_NS=tovli                       # vault reuses the tovli-namespace Postgres + Redis locally
OVERLAY=infra/k8s/overlays/local
TAG="$(git rev-parse --short HEAD)"
REGISTRY="${DOCKER_REGISTRY:-mrrubin}"
VAULT_IMG="${REGISTRY}/lockbox-vault-api:${TAG}"
FIELDS_IMG="${REGISTRY}/lockbox-hosted-fields:${TAG}"

VAULT_HOST=vault.tovli.local
FIELDS_HOST=fields.tovli.local
ALLOWED_ORIGINS="https://tovli.local,https://beelz.local"

# Fixed local-dev tenant keys (throwaway; never used outside local). Real keys are
# generated in the hetzner deploy. Format mirrors pk_/sk_ test keys. tenant_id is a UUID
# column; the value is opaque (the vault maps key -> tenant), so fixed UUIDs are fine.
TOVLI_TENANT=11111111-1111-1111-1111-111111111111
BEELZ_TENANT=22222222-2222-2222-2222-222222222222
TOVLI_PK=pk_test_tovli_localdev
TOVLI_SK=sk_test_tovli_localdev
BEELZ_PK=pk_test_beelz_localdev
BEELZ_SK=sk_test_beelz_localdev

log() { printf '\n\033[1;36m▶ %s\033[0m\n' "$*"; }

# --- 1. Discover the in-cluster Postgres password (reuse tovli's instance) ---------------
log "Discovering Postgres credentials from the cluster"
PG_URL="$(for s in lockbox-secrets nekuda-secrets; do
  kubectl get secret -n "$DATA_NS" "$s" -o jsonpath='{.data.postgres-url}' 2>/dev/null | base64 -d 2>/dev/null && break || true
done)"
[ -n "$PG_URL" ] || { echo "Could not read postgres-url from $DATA_NS secrets" >&2; exit 1; }
# Strip the SQLAlchemy +asyncpg dialect and capture user:pw@host:port (drizzle/postgres.js wants plain postgresql://).
PG_CORE="$(printf '%s' "$PG_URL" | sed -E 's#^[a-z+]+://##; s#/[^/]*$##')"   # user:pw@host:port
VAULT_DB_URL="postgresql://${PG_CORE}/lockbox_vault"
REDIS_URL="redis://redis.${DATA_NS}.svc.cluster.local:6379"

# --- 2. Ensure the vault's database exists (migrations create tables, not the DB) --------
log "Ensuring database lockbox_vault exists"
PGPOD="$(kubectl get pods -n "$DATA_NS" -l app=postgres -o jsonpath='{.items[0].metadata.name}')"
kubectl exec -i -n "$DATA_NS" "$PGPOD" -- psql -U tovli -d tovli <<'SQL'
SELECT 'CREATE DATABASE lockbox_vault' WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'lockbox_vault')
\gexec
SQL

# --- 3. Create namespace + lockbox-secrets (reuse crypto material across re-runs) --------
log "Creating namespace + lockbox-secrets"
kubectl create namespace "$NS" --dry-run=client -o yaml | kubectl apply -f -
read_or_gen() { kubectl get secret -n "$NS" lockbox-secrets -o jsonpath="{.data.$1}" 2>/dev/null | base64 -d 2>/dev/null || openssl rand -hex 32; }
SESSION_SECRET="$(read_or_gen LOCKBOX_SESSION_SECRET)"
KMS_SECRET="$(read_or_gen LOCKBOX_KMS_SECRET)"
kubectl create secret generic lockbox-secrets -n "$NS" \
  --from-literal=DATABASE_URL="$VAULT_DB_URL" \
  --from-literal=REDIS_URL="$REDIS_URL" \
  --from-literal=LOCKBOX_SESSION_SECRET="$SESSION_SECRET" \
  --from-literal=LOCKBOX_KMS_SECRET="$KMS_SECRET" \
  --from-literal=LOCKBOX_KMS_KEY_ID=local-dev \
  --dry-run=client -o yaml | kubectl apply -f -

# --- 4. Build + push ARM images (docker-desktop k8s pulls from the registry; the local
#        docker build store is not visible to its containerd). hosted-fields bakes its
#        origin allowlist + CSP at build time. --------------------------------------------
log "Building + pushing $VAULT_IMG"
docker build --platform linux/arm64 -f apps/vault-api/Dockerfile -t "$VAULT_IMG" .
docker push "$VAULT_IMG"
log "Building + pushing $FIELDS_IMG"
docker build --platform linux/arm64 -f apps/hosted-fields/Dockerfile \
  --build-arg VITE_VAULT_API_URL="https://${VAULT_HOST}" \
  --build-arg VITE_ALLOWED_ORIGINS="$ALLOWED_ORIGINS" \
  -t "$FIELDS_IMG" .
docker push "$FIELDS_IMG"

# --- 5. Apply the overlay with SHA-pinned images (reset the overlay afterward) -----------
log "Applying $OVERLAY"
( cd "$OVERLAY" && kustomize edit set image "lockbox/vault-api=${VAULT_IMG}" "lockbox/hosted-fields=${FIELDS_IMG}" )
kubectl apply -k "$OVERLAY"
( cd "$OVERLAY" && kustomize edit set image "lockbox/vault-api=mrrubin/lockbox-vault-api:local" "lockbox/hosted-fields=mrrubin/lockbox-hosted-fields:local" )

log "Waiting for rollout"
kubectl -n "$NS" rollout status deploy/vault-api --timeout=180s
kubectl -n "$NS" rollout status deploy/hosted-fields --timeout=120s

# --- 6. Seed tenant keys (one-shot idempotent Job) --------------------------------------
log "Seeding tenant keys (tovli, beelz)"
SEED_JSON="[{\"tenantId\":\"${TOVLI_TENANT}\",\"publicKey\":\"${TOVLI_PK}\",\"secretKey\":\"${TOVLI_SK}\",\"mode\":\"test\"},{\"tenantId\":\"${BEELZ_TENANT}\",\"publicKey\":\"${BEELZ_PK}\",\"secretKey\":\"${BEELZ_SK}\",\"mode\":\"test\"}]"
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
            - { name: NODE_ENV, value: development }
            - { name: LOCKBOX_SEED, value: '$SEED_JSON' }
YAML
kubectl -n "$NS" wait --for=condition=complete job/lockbox-seed --timeout=120s
kubectl -n "$NS" logs job/lockbox-seed

# --- 7. Smoke test /readyz --------------------------------------------------------------
log "Smoke test: /readyz"
kubectl -n "$NS" port-forward svc/vault-api 18080:8080 >/dev/null 2>&1 &
PF_PID=$!
trap 'kill $PF_PID 2>/dev/null || true' EXIT
for i in $(seq 1 20); do
  if curl -fsS http://localhost:18080/readyz >/dev/null 2>&1; then
    echo "  ✓ vault-api /readyz OK"; break
  fi
  [ "$i" = 20 ] && { echo "  ✗ /readyz never became ready" >&2; exit 1; }
  sleep 1
done

cat <<DONE

✅ Lockbox vault deployed locally.
   vault-api   → https://${VAULT_HOST}   (in-cluster: vault-api.${NS}.svc.cluster.local:8080)
   hosted-fields → https://${FIELDS_HOST}
   tenants seeded: tovli, beelz

Add to /etc/hosts (if not present): 127.0.0.1 ${VAULT_HOST} ${FIELDS_HOST}
Wire products to LOCKBOX_BASE_URL=http://vault-api.${NS}.svc.cluster.local:8080
DONE
