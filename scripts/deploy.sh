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
#   prod: VAULT_EGRESS                                 "CIDR:PORT ..." the vault may connect to
#   prod: INGRESS_NAMESPACE                            ingress controller namespace (kube-system)
#
# Changing the KMS or the database under stored cards (prod; see infra/k8s/README.md):
#   LOCKBOX_KMS_PREVIOUS_SECRET LOCKBOX_KMS_PREVIOUS_KEY_ID   key that wrapped the stored cards,
#                                         when it is not in the cluster's lockbox-secrets
#   LOCKBOX_NO_PREVIOUS_KEY=true          no copy of that key exists: deploy without it. The new
#                                         vault starts only if no stored card needs the key
#   LOCKBOX_DATABASE_MOVED=true           the card database was copied to the new DATABASE_URL
#   LOCKBOX_RETIRE_PREVIOUS_KEY=true      drop the previous key once no stored card needs it,
#                                         in a deploy that changes nothing else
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
refuse() { echo "refusing to deploy: $*" >&2; exit 1; }

# Docker lists Docker Hub images without the registry host; compare names the same way.
hub_name() { local name="${1#index.docker.io/}"; echo "${name#docker.io/}"; }

# Registry digest of a pushed image, so the cluster runs exactly the image built here.
pushed_ref() {
  local repo="${1%:*}" line
  while IFS= read -r line; do
    if [ "$(hub_name "${line%@*}")" = "$(hub_name "$repo")" ]; then
      echo "${repo}@${line##*@}"
      return 0
    fi
  done < <(docker inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$1")
  echo "no registry digest for $1" >&2
  return 1
}

# The value of the last NAME=value line in $2 that is named $1. Empty when there is none.
lookup() {
  local line value=""
  while IFS= read -r line; do
    if [[ "$line" == "$1="* ]]; then value="${line#*=}"; fi
  done <<< "$2"
  printf '%s' "$value"
}
# Whether the lines in $2 hold the line $1.
has_line() { [[ $'\n'"$2"$'\n' == *$'\n'"$1"$'\n'* ]]; }

# What the cluster holds, looked up in what step 0 read from it. A key of lockbox-secrets comes
# as the base64 text the cluster stores and is carried forward as that text: a shell variable
# drops trailing newlines, so a value that is decoded and encoded again can come out changed.
live_b64() { lookup "$1" "$LIVE_SECRET"; }
live_env() { lookup "$1" "$LIVE_DEPLOY"; }
# The same value decoded, for comparisons only. A value that does not decode stops the deploy.
live_value() {
  local encoded
  encoded="$(live_b64 "$1")"
  [ -n "$encoded" ] || return 0
  printf '%s' "$encoded" | base64 --decode || {
    echo "refusing to deploy: could not decode $1 of lockbox-secrets" >&2
    return 1
  }
}
encode() { printf '%s' "$1" | base64 | tr -d '\n'; }

# A running vault pod that is not shutting down. Right after a rollout, one that is shutting
# down can still be the release before it.
vault_pod() {
  local pods
  pods="$(kubectl get pods -n "$NS" -l app=vault-api --field-selector=status.phase=Running \
    -o go-template='{{range .items}}{{if not .metadata.deletionTimestamp}}{{.metadata.name}}{{"\n"}}{{end}}{{end}}')"
  [ -n "$pods" ] || { echo "no running vault-api pod in namespace $NS" >&2; return 1; }
  echo "${pods%%$'\n'*}"
}

# Addresses and ranges, checked as the vault and the cluster check them, so that a value that
# passes here is not refused after the images are built.
OCTET='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])'
IPV4_ADDRESS="^${OCTET}(\\.${OCTET}){3}\$"
is_ipv4() { [[ "$1" =~ $IPV4_ADDRESS ]]; }
# Counts the groups of hex digits in a colon-separated part of an IPv6 address.
ipv6_groups() {
  local part="$1" group count=0 IFS=:
  [ -n "$part" ] || { echo 0; return 0; }
  case "$part" in :*|*:) return 1 ;; esac
  for group in $part; do
    [[ "$group" =~ ^[0-9A-Fa-f]{1,4}$ ]] || return 1
    count=$((count + 1))
  done
  echo "$count"
}
is_ipv6() {
  local address="$1" last left right
  [[ "$address" =~ ^[0-9A-Fa-f:.]+$ ]] || return 1
  # An IPv4 address may stand in place of the last two groups.
  if [[ "$address" == *.* ]]; then
    last="${address##*:}"
    is_ipv4 "$last" || return 1
    address="${address%"$last"}0:0"
  fi
  case "$address" in
    *::*::*|*:::*) return 1 ;;
    *::*)
      left="$(ipv6_groups "${address%%::*}")" || return 1
      right="$(ipv6_groups "${address#*::}")" || return 1
      [ $((left + right)) -le 7 ]
      ;;
    *) [ "$(ipv6_groups "$address")" = 8 ] ;;
  esac
}
# A CIDR range from /8 down to a single address.
is_range() {
  local address="${1%/*}" prefix="${1##*/}" bits
  [[ "$1" == */* && "$prefix" =~ ^[1-9][0-9]{0,2}$ ]] || return 1
  if is_ipv4 "$address"; then bits=32; elif is_ipv6 "$address"; then bits=128; else return 1; fi
  [ "$prefix" -ge 8 ] && [ "$prefix" -le "$bits" ]
}
# An entry of LOCKBOX_TRUST_PROXY: an address or a range.
is_proxy_address() { is_ipv4 "$1" || is_ipv6 "$1" || is_range "$1"; }

# VAULT_EGRESS ("CIDR:PORT ...") as NetworkPolicy egress rules. Fails on anything else.
egress_rules() {
  local entry cidr port
  set -f # entries are split on spaces, never expanded as file patterns
  for entry in $1; do
    cidr="${entry%:*}"
    port="${entry##*:}"
    [[ "$entry" == *:* && "$port" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$port" -le 65535 ] || return 1
    is_range "$cidr" || return 1
    printf '    - to:\n        - ipBlock:\n            cidr: "%s"\n' "$cidr"
    printf '      ports:\n        - protocol: TCP\n          port: %s\n' "$port"
  done
}

# --- 0. Checks. Everything here only reads; nothing changes before it passes. ---------------
PREVIOUS_SECRET="" # base64, as lockbox-secrets holds it
PREVIOUS_KEY_ID=""
EGRESS_RULES=""
RETIRE=false
EXAMPLE_HOST='(^|[^A-Za-z0-9-])example(\.(com|net|org))?($|[^A-Za-z0-9.-])'
if [ "$ENV" = prod ]; then
  : "${LOCKBOX_TRANSIT_TOKEN:?set LOCKBOX_TRANSIT_TOKEN for prod}" "${LOCKBOX_TRANSIT_ADDR:?set LOCKBOX_TRANSIT_ADDR for prod}"
  : "${LOCKBOX_TRUST_PROXY:?set LOCKBOX_TRUST_PROXY for prod}"
  if [ "${LOCKBOX_RETIRE_PREVIOUS_KEY:-}" = true ]; then RETIRE=true; fi

  # What the example ships is for the operator to replace.
  for name in REGISTRY VAULT_HOST FIELDS_HOST ALLOWED_ORIGINS DATABASE_URL REDIS_URL \
    LOCKBOX_TRUST_PROXY VAULT_EGRESS INGRESS_NAMESPACE LOCKBOX_TRANSIT_ADDR \
    LOCKBOX_TRANSIT_TOKEN LOCKBOX_TRANSIT_KEY_NAME CLUSTER_ISSUER; do
    [[ "${!name:-}" != *REPLACE_ME* ]] || refuse \
      "$name still holds a placeholder of the example (REPLACE_ME). Set your own value in $VALUES"
  done
  for name in VAULT_HOST FIELDS_HOST ALLOWED_ORIGINS; do
    [[ ! "${!name}" =~ $EXAMPLE_HOST ]] || refuse \
      "$name still holds a placeholder of the example (an example.com host). Set your own value in $VALUES"
  done

  # The vault reads the list the same way when it starts: split on commas, spaces around an
  # entry dropped. An entry it would refuse is refused here, before a rollout that cannot end.
  PROXIES="$LOCKBOX_TRUST_PROXY,"
  while [ -n "$PROXIES" ]; do
    entry="${PROXIES%%,*}"
    PROXIES="${PROXIES#*,}"
    entry="${entry#"${entry%%[![:space:]]*}"}"
    entry="${entry%"${entry##*[![:space:]]}"}"
    is_proxy_address "$entry" || refuse \
      "LOCKBOX_TRUST_PROXY must list the ingress controller's addresses or CIDR ranges" \
      "(/8 or narrower), separated by commas, not \"$entry\""
  done

  EGRESS_RULES="$(egress_rules "${VAULT_EGRESS:-}")" || EGRESS_RULES=""
  [ -n "$EGRESS_RULES" ] || refuse \
    'set VAULT_EGRESS to the addresses the vault may connect to, as "CIDR:PORT ..."' \
    '(database, Redis, transit KMS; ranges of /8 or narrower, ports 1 to 65535)'
fi

# What the cluster holds today, read once. --ignore-not-found tells "not there" (nothing is
# printed) from "could not read" (kubectl fails and the deploy stops here), so that a key that
# could not be read never passes for a key that is not there.
log "Reading lockbox-secrets and the vault Deployment"
LIVE_SECRET="$(kubectl get secret lockbox-secrets -n "$NS" --ignore-not-found \
  -o go-template='{{range $k, $v := .data}}{{$k}}={{$v}}{{"\n"}}{{end}}')"
LIVE_DEPLOY="$(kubectl get deploy vault-api -n "$NS" --ignore-not-found \
  -o go-template='deployment={{.metadata.name}}{{"\n"}}{{with index .spec.template.spec.containers 0}}{{range .env}}{{if .value}}{{.name}}={{.value}}{{"\n"}}{{end}}{{end}}{{end}}')"
# These lines go back into the secret, so anything but NAME=base64 stops the deploy.
SECRET_LINE='^[-._A-Za-z0-9]+=([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$'
while IFS= read -r line; do
  [ -z "$line" ] || [[ "$line" =~ $SECRET_LINE ]] || refuse \
    "kubectl did not print the keys of lockbox-secrets as NAME=base64 lines," \
    "so what the cluster holds is not known"
done <<< "$LIVE_SECRET"

if [ "$ENV" = prod ]; then
  LIVE_DATABASE_URL="$(live_value DATABASE_URL)"
  if [ "$RETIRE" = false ] && [ -n "$LIVE_DATABASE_URL" ] && [ "$LIVE_DATABASE_URL" != "$DATABASE_URL" ] \
    && [ "${LOCKBOX_DATABASE_MOVED:-}" != true ]; then
    refuse "DATABASE_URL differs from the database the running vault stores cards in." \
      "Copy the cards across first, then set LOCKBOX_DATABASE_MOVED=true (infra/k8s/README.md)"
  fi

  # Stored cards stay readable only while the vault holds the key that wrapped them. Which key
  # the running vault wraps with is a setting it takes from its own env, else from
  # lockbox-secrets, else from its default.
  LIVE_PROVIDER="$(live_env LOCKBOX_VAULT_PROVIDER)"
  if [ -z "$LIVE_PROVIDER" ]; then LIVE_PROVIDER="$(live_value LOCKBOX_VAULT_PROVIDER)"; fi
  LIVE_KMS="$(live_env LOCKBOX_KMS)"
  if [ -z "$LIVE_KMS" ]; then LIVE_KMS="$(live_value LOCKBOX_KMS)"; fi
  LIVE_LOCAL_KMS=false
  if [ -n "$LIVE_DEPLOY" ] && [ "${LIVE_PROVIDER:-envelope}" = envelope ] && [ "${LIVE_KMS:-local}" = local ]; then
    LIVE_LOCAL_KMS=true
  fi

  if [ "$RETIRE" = true ]; then
    # Removing the key cannot be undone, so it happens only in a deploy that changes nothing
    # else, once every pod runs this release and has checked the cards it will keep serving.
    [ "$LIVE_LOCAL_KMS" = false ] || refuse \
      "the running vault still wraps cards with its local key; deploy without LOCKBOX_RETIRE_PREVIOUS_KEY first"
    [ "$LIVE_DATABASE_URL" = "$DATABASE_URL" ] || refuse \
      "lockbox-secrets does not hold this DATABASE_URL, so the stored cards would be checked in" \
      "another database than the one this deploy sets." \
      "Retire the previous key in a deploy that changes nothing else"
    log "Checking that no rollout of the vault is in flight"
    kubectl -n "$NS" rollout status deploy/vault-api --timeout=60s || refuse \
      "a rollout of the vault has not finished, so a pod of the earlier release may still wrap" \
      "cards with the previous key. Retire the key once the rollout is complete"
    log "Checking that no stored card needs the previous key"
    VAULT_POD="$(vault_pod)" || refuse "the previous key stays until a running vault has checked the stored cards"
    KEY_REPORT="$(kubectl exec -n "$NS" "$VAULT_POD" -- node dist/admin.js verify-keys)" \
      || refuse "verify-keys failed on the running vault, so the previous key stays"
    echo "$KEY_REPORT"
    case "$KEY_REPORT" in
      *'"previous":0,'*) ;;
      *) refuse "stored cards still need the previous key; run rewrap-keys first (infra/k8s/README.md)" ;;
    esac
  else
    # The key that wrapped the stored cards: the one already kept as the previous key, else
    # the one a vault of the earlier release reads under its own name. It is carried whenever
    # the secret holds it, whatever the Deployment says, and the operator's own values win.
    PREVIOUS_SECRET="$(live_b64 LOCKBOX_KMS_PREVIOUS_SECRET)"
    PREVIOUS_KEY_ID="$(live_b64 LOCKBOX_KMS_PREVIOUS_KEY_ID)"
    if [ -z "$PREVIOUS_SECRET" ]; then
      PREVIOUS_SECRET="$(live_b64 LOCKBOX_KMS_SECRET)"
      PREVIOUS_KEY_ID="$(live_b64 LOCKBOX_KMS_KEY_ID)"
    fi
    if [ -n "${LOCKBOX_KMS_PREVIOUS_SECRET:-}" ]; then
      PREVIOUS_SECRET="$(encode "$LOCKBOX_KMS_PREVIOUS_SECRET")"
      PREVIOUS_KEY_ID=""
    fi
    if [ -n "${LOCKBOX_KMS_PREVIOUS_KEY_ID:-}" ]; then
      PREVIOUS_KEY_ID="$(encode "$LOCKBOX_KMS_PREVIOUS_KEY_ID")"
    fi
    if [ -z "$PREVIOUS_KEY_ID" ]; then PREVIOUS_KEY_ID="$(encode local-dev)"; fi
    if [ -z "$PREVIOUS_SECRET" ] && [ "$LIVE_LOCAL_KMS" = true ] \
      && [ "${LOCKBOX_NO_PREVIOUS_KEY:-}" != true ]; then
      refuse "the running vault wraps stored cards with a local key that lockbox-secrets does not hold." \
        "Set LOCKBOX_KMS_PREVIOUS_SECRET (and LOCKBOX_KMS_PREVIOUS_KEY_ID) to that key, or" \
        "LOCKBOX_NO_PREVIOUS_KEY=true when no copy of it exists: the new vault then starts only" \
        "if no stored card needs it (infra/k8s/README.md)"
    fi
  fi
fi

# --- 1. Build + push images (hosted-fields bakes its origin + CSP at build time) ----------
# A failed build stops here, before the cluster is touched.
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

# --- 2. Namespace + lockbox-secrets (all runtime config; reuse crypto across re-runs) ----
log "Namespace + lockbox-secrets"
kubectl create namespace "$NS" --dry-run=client -o yaml | kubectl apply -f -

# The secret goes to kubectl as a manifest on stdin, so that no value is in an argument list.
# Settings that come from the operator's values on every deploy; one no longer set is dropped.
OPERATOR_KEYS="DATABASE_URL REDIS_URL LOCKBOX_IFRAME_ORIGIN LOCKBOX_FRAME_ANCESTORS LOCKBOX_TRUST_PROXY"
OPERATOR_KEYS="$OPERATOR_KEYS LOCKBOX_TRANSIT_ADDR LOCKBOX_TRANSIT_TOKEN LOCKBOX_TRANSIT_KEY_NAME"
# Every copy of the key that wrapped the stored cards before this release.
RETIRED_KEYS="LOCKBOX_KMS_PREVIOUS_SECRET LOCKBOX_KMS_PREVIOUS_KEY_ID LOCKBOX_KMS_SECRET LOCKBOX_KMS_KEY_ID"
SECRET_DATA=""
SECRET_KEYS=" "
NEWLINE=$'\n'
# Adds a key with its base64 value. Keys and values are quoted, so YAML reads both as text.
add_encoded() {
  SECRET_DATA="${SECRET_DATA:+$SECRET_DATA$NEWLINE}  \"$1\": \"$2\""
  SECRET_KEYS="$SECRET_KEYS$1 "
}
# Adds a value the operator gave.
add_value() {
  local encoded
  encoded="$(encode "$2")" || return 1
  add_encoded "$1" "$encoded"
}
# Adds the value the cluster holds, as it holds it, or a new random one when it holds none.
add_kept_or_generated() {
  local encoded generated
  encoded="$(live_b64 "$1")"
  if [ -z "$encoded" ]; then
    generated="$(openssl rand -hex 32)" || return 1
    encoded="$(encode "$generated")" || return 1
  fi
  add_encoded "$1" "$encoded"
}
add_value DATABASE_URL "$DATABASE_URL"
add_value REDIS_URL "$REDIS_URL"
add_value LOCKBOX_IFRAME_ORIGIN "$IFRAME_ORIGIN"
add_value LOCKBOX_FRAME_ANCESTORS "$ALLOWED_ORIGINS"
add_kept_or_generated LOCKBOX_SESSION_SECRET
if [ "$ENV" = local ]; then
  add_kept_or_generated LOCKBOX_KMS_SECRET
  add_value LOCKBOX_KMS_KEY_ID local-dev
else
  add_value LOCKBOX_TRANSIT_ADDR "$LOCKBOX_TRANSIT_ADDR"
  add_value LOCKBOX_TRANSIT_TOKEN "$LOCKBOX_TRANSIT_TOKEN"
  add_value LOCKBOX_TRANSIT_KEY_NAME "${LOCKBOX_TRANSIT_KEY_NAME:-lockbox}"
  if [ -n "$PREVIOUS_SECRET" ]; then
    add_encoded LOCKBOX_KMS_PREVIOUS_SECRET "$PREVIOUS_SECRET"
    add_encoded LOCKBOX_KMS_PREVIOUS_KEY_ID "$PREVIOUS_KEY_ID"
  fi
fi
if [ -n "${LOCKBOX_TRUST_PROXY:-}" ]; then add_value LOCKBOX_TRUST_PROXY "$LOCKBOX_TRUST_PROXY"; fi
# Every other key the cluster holds stays as it is, copied as the base64 it was read as. That
# keeps the key of the earlier release under its own name until it is retired (a pod of that
# release that restarts, or a rollback to it, must still find it), and keys this deploy knows
# nothing about, such as the password of a database inside the cluster.
KEPT=""
while IFS= read -r line; do
  key="${line%%=*}"
  [ -n "$key" ] || continue
  case "$SECRET_KEYS" in *" $key "*) continue ;; esac
  case " $OPERATOR_KEYS " in *" $key "*) continue ;; esac
  case " $RETIRED_KEYS " in
    *" $key "*) [ "$RETIRE" = false ] || continue ;;
    *) KEPT="$KEPT $key" ;;
  esac
  add_encoded "$key" "${line#*=}"
done <<< "$LIVE_SECRET"
[ -z "$KEPT" ] || echo "Keeping the keys of lockbox-secrets that this deploy does not manage:$KEPT"
kubectl apply -f - <<YAML
apiVersion: v1
kind: Secret
metadata: { name: lockbox-secrets, namespace: $NS }
type: Opaque
data:
$SECRET_DATA
YAML
if [ "$RETIRE" = true ]; then
  # apply drops only the keys an earlier apply wrote, so remove what is left of the retired
  # key. A remove of a key that is not there fails: look at what the secret holds now.
  LEFT_KEYS="$(kubectl get secret lockbox-secrets -n "$NS" \
    -o go-template='{{range $k, $v := .data}}{{$k}}{{"\n"}}{{end}}')"
  for key in $RETIRED_KEYS; do
    if has_line "$key" "$LEFT_KEYS"; then
      kubectl -n "$NS" patch secret lockbox-secrets --type=json \
        -p "[{\"op\":\"remove\",\"path\":\"/data/$key\"}]"
    fi
  done
fi

# --- 3. Network policies (prod), the overlay (digest-pinned images), then the ingress ------
if [ "$ENV" = prod ]; then
  log "Applying network policies"
  kubectl apply -f - <<YAML
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: default-deny, namespace: $NS }
spec:
  podSelector: {}
  policyTypes: [ Ingress, Egress ]
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: allow-dns, namespace: $NS }
spec:
  podSelector: {}
  policyTypes: [ Egress ]
  egress:
    - to:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: kube-system
      ports:
        - { protocol: UDP, port: 53 }
        - { protocol: TCP, port: 53 }
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: vault-api-ingress, namespace: $NS }
spec:
  podSelector: { matchLabels: { app: vault-api } }
  policyTypes: [ Ingress ]
  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: ${INGRESS_NAMESPACE:-kube-system}
      ports:
        - { protocol: TCP, port: 8080 }
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: hosted-fields-ingress, namespace: $NS }
spec:
  podSelector: { matchLabels: { app: hosted-fields } }
  policyTypes: [ Ingress ]
  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: ${INGRESS_NAMESPACE:-kube-system}
      ports:
        - { protocol: TCP, port: 8080 }
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: acme-solver-ingress, namespace: $NS }
spec:
  podSelector: { matchLabels: { acme.cert-manager.io/http01-solver: "true" } }
  policyTypes: [ Ingress ]
  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: ${INGRESS_NAMESPACE:-kube-system}
      ports:
        - { protocol: TCP, port: 8089 }
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: vault-api-egress, namespace: $NS }
spec:
  podSelector: { matchLabels: { app: vault-api } }
  policyTypes: [ Egress ]
  egress:
$EGRESS_RULES
YAML
fi

log "Applying $OVERLAY"
# The digest pin and the config hash are deploy-time edits, not repo changes: put both files
# back as they were, also when a step fails, without touching edits that are not committed.
KUSTOMIZATION="${OVERLAY}/kustomization.yaml"
HASH_PATCH="${OVERLAY}/config-hash.yaml"
BACKUP="$(mktemp -d)"
# Until both copies exist there is nothing to put back: a failed copy only removes them.
trap 'rm -rf "$BACKUP"' EXIT
cp "$KUSTOMIZATION" "$BACKUP/kustomization.yaml"
cp "$HASH_PATCH" "$BACKUP/config-hash.yaml"
restore_overlay() {
  cat "$BACKUP/kustomization.yaml" > "$KUSTOMIZATION"
  cat "$BACKUP/config-hash.yaml" > "$HASH_PATCH"
  rm -rf "$BACKUP"
}
trap restore_overlay EXIT
( cd "$OVERLAY" && kustomize edit set image "lockbox/vault-api=${VAULT_REF}" "lockbox/hosted-fields=${FIELDS_REF}" )
# Pods read lockbox-secrets only when they start, so a key that was added, changed or dropped
# has to restart them: the hash covers everything the secret now holds. It goes out with the
# image in one apply, which keeps a deploy to one rollout.
CONFIG_HASH="$(printf '%s\n' "$SECRET_DATA" | openssl dgst -sha256 | awk '{print $NF}' | cut -c1-16)"
cat > "$HASH_PATCH" <<YAML
apiVersion: apps/v1
kind: Deployment
metadata:
  name: vault-api
  namespace: $NS
spec:
  template:
    metadata:
      annotations:
        lockbox/config-hash: "$CONFIG_HASH"
YAML
kubectl apply -k "$OVERLAY"
trap - EXIT
restore_overlay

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
# A vault that cannot use its key, or that finds stored cards under a key it does not hold,
# does not start, so the rollout never ends.
kubectl -n "$NS" rollout status deploy/vault-api --timeout=240s || {
  echo "the new vault did not become ready. Pods of the earlier release keep serving." >&2
  echo "The log of a new pod says why: kubectl -n $NS get pods -l app=vault-api," \
    "then kubectl -n $NS logs <pod>" >&2
  exit 1
}
kubectl -n "$NS" rollout status deploy/hosted-fields --timeout=180s

# --- 4. Stored cards must decrypt after a change of key or database -----------------------
if [ -n "$PREVIOUS_SECRET" ] || [ "$RETIRE" = true ] || [ "${LOCKBOX_DATABASE_MOVED:-}" = true ]; then
  log "Checking that every stored card decrypts"
  VAULT_POD="$(vault_pod)"
  kubectl exec -n "$NS" "$VAULT_POD" -- node dist/admin.js verify-keys || {
    echo "verify-keys failed: the vault that now runs cannot read every stored card." \
      "The report above counts them (infra/k8s/README.md)" >&2
    exit 1
  }
fi

# --- 5. Register tenants (optional; consumers may self-register instead) -------------------
if [ -n "${LOCKBOX_SEED:-}" ]; then
  log "Seeding tenants"
  ./scripts/seed-tenant.sh
fi

# --- 6. Smoke test ----------------------------------------------------------------------
log "Smoke test: /readyz"
# Forward to a pod of this release. Behind the service, kubectl picks any one pod, and that
# can be one of the earlier release that is shutting down.
SMOKE_POD="$(vault_pod)"
kubectl -n "$NS" port-forward "pod/$SMOKE_POD" 18080:8080 >/dev/null 2>&1 &
PF_PID=$!; trap 'kill $PF_PID 2>/dev/null || true' EXIT
for i in $(seq 1 20); do
  curl -fsS --max-time 5 http://localhost:18080/readyz >/dev/null 2>&1 && { echo "  ✓ /readyz OK"; break; }
  [ "$i" = 20 ] && { echo "  ✗ /readyz never ready" >&2; exit 1; }
  sleep 1
done

cat <<DONE

✅ Lockbox vault deployed ($ENV).
   vault-api     → https://${VAULT_HOST}   (in-cluster: vault-api.${NS}.svc.cluster.local:8080)
   hosted-fields → https://${FIELDS_HOST}
DONE
