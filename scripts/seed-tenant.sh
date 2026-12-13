#!/usr/bin/env bash
#
# Register one or more tenants in the lockbox vault (idempotent). The vault is consumer-
# agnostic: each embedding app self-registers by calling this with its own tenant id + keys.
#
#   ./scripts/seed-tenant.sh < seed.json
#
# seed.json: [{"tenantId":"<uuid>","publicKey":"pk_...","secretKey":"sk_...","mode":"live"}]
# LOCKBOX_SEED may carry the same JSON instead. The seed is piped to the running vault, so the
# keys appear in no manifest, Job or argument list. tenantId is a UUID and each key has at
# least 32 characters; an entry that breaks either rule is refused and nothing is stored. Keys
# are hashed before storage; pass the raw pk_/sk_ values. A key that is already stored and
# revoked stays revoked, and the run says so.
#
# LOCKBOX_EXEC_TIMEOUT: seconds the seeding may take (600), where this machine has the
# coreutils timeout tool. Seeding again is safe after a run that was ended.
# LOCKBOX_KUBE_CONTEXT: the kubectl context of the cluster to seed. When set, every kubectl
# call names it; otherwise kubectl uses its current context.
#
set -euo pipefail
NS=lockbox
EXEC_TIMEOUT="${LOCKBOX_EXEC_TIMEOUT:-600}"
[[ "$EXEC_TIMEOUT" =~ ^[1-9][0-9]{0,8}$ ]] || {
  echo "LOCKBOX_EXEC_TIMEOUT must be a whole number of seconds from 1 up, in digits only" >&2
  exit 1
}

if [ "$#" -gt 0 ] || { [ -z "${LOCKBOX_SEED:-}" ] && [ -t 0 ]; }; then
  echo "usage: $0 < seed.json   (or set LOCKBOX_SEED; the seed is not taken as an argument)" >&2
  exit 1
fi

KUBECTL=(kubectl)
if [ -n "${LOCKBOX_KUBE_CONTEXT:-}" ]; then KUBECTL=(kubectl --context "$LOCKBOX_KUBE_CONTEXT"); fi

# A running vault pod that is not shutting down. Right after a rollout, one that is shutting
# down can still be the release before it.
PODS="$("${KUBECTL[@]}" get pods -n "$NS" -l app=vault-api --field-selector=status.phase=Running \
  -o go-template='{{range .items}}{{if not .metadata.deletionTimestamp}}{{.metadata.name}}{{"\n"}}{{end}}{{end}}')"
[ -n "$PODS" ] || { echo "no running vault-api pod in namespace $NS" >&2; exit 1; }

# kubectl exec has no deadline of its own, and a seeding that does not return would hold the
# caller open. The tool is gtimeout where coreutils is installed next to another userland;
# without it the seeding runs as before. The probe reads nothing of the seed.
#
# The coreutils tool runs a command in a process group of its own, where Ctrl-C at the terminal
# does not reach it. --foreground keeps the seeding in the group of this script, so that an
# interrupt ends both. A timeout tool that does not know the option is used without it.
TIMEOUT_TOOL=""
TIMEOUT_FOREGROUND=""
for tool in timeout gtimeout; do
  if "$tool" --foreground -k 10 "$EXEC_TIMEOUT" true </dev/null >/dev/null 2>&1; then
    TIMEOUT_TOOL="$tool"
    TIMEOUT_FOREGROUND=--foreground
    break
  fi
  if "$tool" -k 10 "$EXEC_TIMEOUT" true </dev/null >/dev/null 2>&1; then
    TIMEOUT_TOOL="$tool"
    break
  fi
done
seed_exec() {
  local status=0 started="$SECONDS"
  if [ -z "$TIMEOUT_TOOL" ]; then
    "${KUBECTL[@]}" exec "$@"
    return
  fi
  "$TIMEOUT_TOOL" ${TIMEOUT_FOREGROUND:+--foreground} -k 10 "$EXEC_TIMEOUT" "${KUBECTL[@]}" exec "$@" \
    || status=$?
  # 124: ended at the deadline. 137: it had to be killed after that. The seeding can end with
  # either status by itself, so the time it took has to match as well.
  if { [ "$status" = 124 ] || [ "$status" = 137 ]; } && [ $((SECONDS - started + 1)) -ge "$EXEC_TIMEOUT" ]; then
    echo "the seeding did not finish within $EXEC_TIMEOUT seconds (LOCKBOX_EXEC_TIMEOUT)" >&2
  fi
  return "$status"
}

if [ -n "${LOCKBOX_SEED:-}" ]; then printf '%s' "$LOCKBOX_SEED"; else cat; fi \
  | seed_exec -i -n "$NS" "${PODS%%$'\n'*}" -- node dist/seed.js
