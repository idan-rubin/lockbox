#!/usr/bin/env bash
#
# Register one or more tenants in the lockbox vault (idempotent). The vault is consumer-
# agnostic: each embedding app self-registers by calling this with its own tenant id + keys.
#
#   ./scripts/seed-tenant.sh '[{"tenantId":"<uuid>","publicKey":"pk_...","secretKey":"sk_...","mode":"live"}]'
#   ./scripts/seed-tenant.sh <vault-image> '<seed-json>'   # explicit image (used by deploy.sh)
#
# tenantId is a UUID. Keys are hashed before storage; pass the raw pk_/sk_ values.
#
set -euo pipefail
NS=lockbox

if [ "$#" -ge 2 ]; then IMG="$1"; SEED="$2"; else
  SEED="${1:?seed JSON required}"
  IMG="$(kubectl get deploy vault-api -n "$NS" -o jsonpath='{.spec.template.spec.containers[0].image}')"
fi
# Match the running vault's NODE_ENV so loadConfig applies the same guards.
NODE_ENV_VAL="$(kubectl get deploy vault-api -n "$NS" -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="NODE_ENV")].value}' 2>/dev/null || true)"
NODE_ENV_VAL="${NODE_ENV_VAL:-production}"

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
          image: $IMG
          imagePullPolicy: IfNotPresent
          command: ["node", "dist/seed.js"]
          envFrom:
            - secretRef:
                name: lockbox-secrets
          env:
            - { name: NODE_ENV, value: "$NODE_ENV_VAL" }
            - { name: LOCKBOX_SEED, value: '$SEED' }
YAML
kubectl -n "$NS" wait --for=condition=complete job/lockbox-seed --timeout=120s
kubectl -n "$NS" logs job/lockbox-seed
