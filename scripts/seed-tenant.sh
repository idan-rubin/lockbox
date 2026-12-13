#!/usr/bin/env bash
#
# Register one or more tenants in the lockbox vault (idempotent). The vault is consumer-
# agnostic: each embedding app self-registers by calling this with its own tenant id + keys.
#
#   ./scripts/seed-tenant.sh < seed.json
#
# seed.json: [{"tenantId":"<uuid>","publicKey":"pk_...","secretKey":"sk_...","mode":"live"}]
# LOCKBOX_SEED may carry the same JSON instead. The seed is piped to the running vault, so the
# keys appear in no manifest, Job or argument list. tenantId is a UUID. Keys are hashed before
# storage; pass the raw pk_/sk_ values.
#
set -euo pipefail
NS=lockbox

if [ "$#" -gt 0 ] || { [ -z "${LOCKBOX_SEED:-}" ] && [ -t 0 ]; }; then
  echo "usage: $0 < seed.json   (or set LOCKBOX_SEED; the seed is not taken as an argument)" >&2
  exit 1
fi

# A running vault pod that is not shutting down. Right after a rollout, one that is shutting
# down can still be the release before it.
PODS="$(kubectl get pods -n "$NS" -l app=vault-api --field-selector=status.phase=Running \
  -o go-template='{{range .items}}{{if not .metadata.deletionTimestamp}}{{.metadata.name}}{{"\n"}}{{end}}{{end}}')"
[ -n "$PODS" ] || { echo "no running vault-api pod in namespace $NS" >&2; exit 1; }

if [ -n "${LOCKBOX_SEED:-}" ]; then printf '%s' "$LOCKBOX_SEED"; else cat; fi \
  | kubectl exec -i -n "$NS" "${PODS%%$'\n'*}" -- node dist/seed.js
