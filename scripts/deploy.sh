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
#   ALLOWED_ORIGINS         embedding-app origins, separated by commas with no white space
#                           (CSP frame-ancestors + CORS). prod: https, and not localhost
#   DATABASE_URL REDIS_URL  the vault's own datastores
#   LOCKBOX_SEED            JSON array of tenants to register (optional; consumers can self-register)
#   LOCKBOX_KUBE_CONTEXT    the kubectl context to deploy to (prod: required). The deploy stops
#                           when kubectl points at another one
#   LOCKBOX_VAULT_STARTUP_SECONDS  seconds for startup checks and metadata migration
#   LOCKBOX_EXEC_TIMEOUT    seconds a command in the vault pod may take (600)
#   prod: DATABASE_URL must set sslmode=verify-full and name one host; REDIS_URL must be
#         rediss:// with a password and no query parameters
#   prod: LOCKBOX_TRANSIT_ADDR LOCKBOX_TRANSIT_TOKEN   Vault transit KMS for the KEK (https)
#   prod: LOCKBOX_TRANSIT_AUTH=kubernetes LOCKBOX_TRANSIT_K8S_ROLE   sign in to it as the vault's
#         service account instead of with a token (optional: LOCKBOX_TRANSIT_K8S_MOUNT,
#         LOCKBOX_TRANSIT_K8S_JWT_PATH)
#   prod: LOCKBOX_TRUST_PROXY                          ingress controller address range
#   prod: VAULT_EGRESS                                 "CIDR:PORT ..." the vault may connect to
#   prod: INGRESS_NAMESPACE                            ingress controller namespace (kube-system)
#
# Passed on to the vault when set (its own defaults apply otherwise):
#   LOCKBOX_REVEAL_DAILY_CAP LOCKBOX_RETENTION_DAYS LOCKBOX_AUDIT_RETENTION_DAYS (365 or more)
#   LOCKBOX_TENANT_TOKENIZATION_ATTEMPTS_PER_MINUTE
#   LOCKBOX_MAX_CARDS_PER_USER LOCKBOX_MAX_CARDS_PER_TENANT
#   LOCKBOX_MAX_CARD_ROWS_PER_USER LOCKBOX_MAX_CARD_ROWS_PER_TENANT
#   LOCKBOX_SESSION_PREVIOUS_SECRET   the session secret before a rotation (infra/k8s/README.md)
# One that is no longer set is removed from the cluster's lockbox-secrets, and the deploy names it.
#   LOCKBOX_RETENTION_REDUCED=true   for one run: lower a retention period the cluster holds
#                                    (also by no longer setting it). The deploy stops otherwise;
#                                    this is never written to the cluster
#
# In prod stop the vault before changing the card metadata format, session format or signing key, switching
# from local KMS to Transit, moving the database or changing REDIS_URL.
# A new Redis address ends all sessions, since the old server holds their revocations.
# Changing the KMS or the database under stored cards (prod; see infra/k8s/README.md):
#   LOCKBOX_KMS_PREVIOUS_SECRET LOCKBOX_KMS_PREVIOUS_KEY_ID   key that wrapped the stored cards,
#                                         when it is not in the cluster's lockbox-secrets
#   LOCKBOX_NO_PREVIOUS_KEY=true          no copy of that key exists: deploy without it. The new
#                                         vault starts only if no stored card needs the key
#   LOCKBOX_DATABASE_MOVED=true           the card database was copied to the new DATABASE_URL,
#                                         for that one deploy. An address that differs only in
#                                         sslmode is the same database and needs no setting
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

# kubectl as this deploy calls it: with the context the operator named, when one is named, so
# that every call reaches that cluster, also when the current context of kubectl changes while
# the images are built.
KUBECTL=(kubectl)
if [ -n "${LOCKBOX_KUBE_CONTEXT:-}" ]; then KUBECTL=(kubectl --context "$LOCKBOX_KUBE_CONTEXT"); fi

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
# Whether lockbox-secrets holds the key $1.
live_has() { [[ $'\n'"$LIVE_SECRET" == *$'\n'"$1="* ]]; }
# Sets LIVE_EXACT to the value of a key with every byte it holds. $(...) drops newlines at the
# end, and the vault counts them, so a mark after the value keeps them and is cut off again.
live_exact() {
  local encoded decoded
  LIVE_EXACT=""
  encoded="$(live_b64 "$1")"
  [ -n "$encoded" ] || return 0
  decoded="$(printf '%s' "$encoded" | base64 --decode && printf x)" || {
    echo "refusing to deploy: could not decode $1 of lockbox-secrets" >&2
    return 1
  }
  LIVE_EXACT="${decoded%x}"
}

# The length of a secret in characters, whatever the locale of this shell: the bytes that
# continue a UTF-8 character are not counted.
char_count() (
  LC_ALL=C
  value="${1//[$'\x80'-$'\xbf']/}"
  printf '%s' "${#value}"
)
MIN_SECRET_LENGTH=32
# The values the vault knows as development secrets (DEV_SECRET_LITERALS in its config.ts) and
# refuses to start with outside development.
is_dev_value() {
  case "$1" in
    change-me|dev-only-do-not-use-in-prod|dev-session-secret-change-me) return 0 ;;
    dev-session-secret-change-me-please|local-dev-secret-change-me) return 0 ;;
    local-dev-session-secret-change-me|local-dev) return 0 ;;
  esac
  return 1
}
# A whole number from 1 up, written as the vault reads it.
is_count() { [[ "$1" =~ ^[1-9][0-9]{0,8}$ ]]; }

# Whether a database address sets sslmode=verify-full in its query, and sets sslmode once.
verifies_server() (
  [[ "$1" == *\?* ]] || exit 1
  query="${1#*\?}"
  query="${query%%#*}"
  found=1
  IFS='&'
  set -f
  for pair in $query; do
    case "$pair" in
      sslmode=verify-full) [ "$found" = 1 ] || exit 1; found=0 ;;
      sslmode|sslmode=*) exit 1 ;;
    esac
  done
  exit "$found"
)
# Whether a database address names one host: no list of hosts where the host stands, and none
# in a host parameter of the query. The vault connects to one server and checks its name.
names_one_host() (
  authority="${1#*://}"
  authority="${authority%%[/?#]*}"
  [[ "${authority##*@}" != *,* ]] || exit 1
  [[ "$1" == *\?* ]] || exit 0
  query="${1#*\?}"
  query="${query%%#*}"
  IFS='&'
  set -f
  for pair in $query; do
    case "$pair" in
      host=*,*|hostaddr=*,*) exit 1 ;;
    esac
  done
  exit 0
)
# A database address without the sslmode parameters of its query. What is left names the
# database: two addresses that differ only in sslmode reach the same one.
without_sslmode() {
  local address="$1" fragment="" rest pair kept=""
  if [[ "$address" == *\#* ]]; then
    fragment="#${address#*\#}"
    address="${address%%\#*}"
  fi
  if [[ "$address" == *\?* ]]; then
    rest="${address#*\?}&"
    address="${address%%\?*}"
    while [ -n "$rest" ]; do
      pair="${rest%%&*}"
      rest="${rest#*&}"
      case "$pair" in
        sslmode|sslmode=*) ;;
        *) kept="$kept&$pair" ;;
      esac
    done
    kept="${kept#&}"
  fi
  printf '%s%s%s' "$address" "${kept:+?$kept}" "$fragment"
}
# Whether an origin is one the production vault starts with: https, and not this machine.
is_public_https_origin() {
  local host
  [[ "$1" == https://?* ]] || return 1
  host="${1#https://}"
  host="${host%%[/?#]*}"
  host="${host##*@}"
  case "$host" in
    \[*) ;;
    *) host="${host%%:*}" ;;
  esac
  [ -n "$host" ] || return 1
  host="$(printf '%s' "$host" | tr '[:upper:]' '[:lower:]')"
  case "$host" in
    localhost|127.0.0.1) return 1 ;;
  esac
  return 0
}
# Whether a Redis address holds a password: rediss://:PASSWORD@host or rediss://USER:PASSWORD@host.
has_password() {
  local authority="${1#*://}" userinfo
  authority="${authority%%[/?#]*}"
  [[ "$authority" == *@* ]] || return 1
  userinfo="${authority%@*}"
  [[ "$userinfo" == *:?* ]]
}

# Commands in the vault pod get a deadline where this machine has the coreutils timeout tool
# (gtimeout where coreutils is installed next to another userland): kubectl exec has none of its
# own, and a command that does not return would hold the deploy open. Without the tool they run
# as before. What the command already started in the pod is not undone by ending it here.
#
# The coreutils tool runs a command in a process group of its own, where Ctrl-C at the terminal
# does not reach it: the deploy would wait for the command and then carry on. --foreground keeps
# the command in the group of the deploy, so that an interrupt ends both. A timeout tool that
# does not know the option is used without it.
EXEC_TIMEOUT="${LOCKBOX_EXEC_TIMEOUT:-600}"
TIMEOUT_TOOL=""
TIMEOUT_FOREGROUND=""
TIMEOUT_TOOL_KNOWN=false
find_timeout_tool() {
  local tool
  [ "$TIMEOUT_TOOL_KNOWN" = false ] || return 0
  TIMEOUT_TOOL_KNOWN=true
  for tool in timeout gtimeout; do
    if "$tool" --foreground -k 10 "$EXEC_TIMEOUT" true </dev/null >/dev/null 2>&1; then
      TIMEOUT_TOOL="$tool"
      TIMEOUT_FOREGROUND=--foreground
      return 0
    fi
    if "$tool" -k 10 "$EXEC_TIMEOUT" true </dev/null >/dev/null 2>&1; then
      TIMEOUT_TOOL="$tool"
      return 0
    fi
  done
}
# kubectl exec with that deadline. Call find_timeout_tool first where this runs in $(...).
pod_exec() {
  local status=0 started="$SECONDS"
  find_timeout_tool
  if [ -z "$TIMEOUT_TOOL" ]; then
    "${KUBECTL[@]}" exec "$@"
    return
  fi
  "$TIMEOUT_TOOL" ${TIMEOUT_FOREGROUND:+--foreground} -k 10 "$EXEC_TIMEOUT" "${KUBECTL[@]}" exec "$@" \
    || status=$?
  # 124: ended at the deadline. 137: it had to be killed after that. A command in the pod can
  # end with either status by itself, so the time it took has to match as well.
  if { [ "$status" = 124 ] || [ "$status" = 137 ]; } && [ $((SECONDS - started + 1)) -ge "$EXEC_TIMEOUT" ]; then
    echo "the command in the vault pod did not finish within $EXEC_TIMEOUT seconds (LOCKBOX_EXEC_TIMEOUT)" >&2
  fi
  return "$status"
}

# A running vault pod that is not shutting down. Right after a rollout, one that is shutting
# down can still be the release before it.
vault_pod() {
  local pods
  pods="$("${KUBECTL[@]}" get pods -n "$NS" -l app=vault-api --field-selector=status.phase=Running \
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
# A CIDR range from /8 down to a single address. $2, when given, is the widest IPv6 range taken.
is_range() {
  local address="${1%/*}" prefix="${1##*/}" widest=8 bits
  [[ "$1" == */* && "$prefix" =~ ^[1-9][0-9]{0,2}$ ]] || return 1
  if is_ipv4 "$address"; then
    bits=32
  elif is_ipv6 "$address"; then
    bits=128
    widest="${2:-8}"
  else
    return 1
  fi
  [ "$prefix" -ge "$widest" ] && [ "$prefix" -le "$bits" ]
}
# An entry of LOCKBOX_TRUST_PROXY: an address or a range.
is_proxy_address() { is_ipv4 "$1" || is_ipv6 "$1" || is_range "$1"; }

# VAULT_EGRESS ("CIDR:PORT ...") as NetworkPolicy egress rules. Fails on anything else. An IPv6
# /8 is a far larger share of the addresses in use than an IPv4 /8, so IPv6 ranges stop at /32,
# the size of one provider's allocation.
egress_rules() {
  local entry cidr port
  set -f # entries are split on spaces, never expanded as file patterns
  for entry in $1; do
    cidr="${entry%:*}"
    port="${entry##*:}"
    [[ "$entry" == *:* && "$port" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$port" -le 65535 ] || return 1
    is_range "$cidr" 32 || return 1
    printf '    - to:\n        - ipBlock:\n            cidr: "%s"\n' "$cidr"
    printf '      ports:\n        - protocol: TCP\n          port: %s\n' "$port"
  done
}

# --- 0. Checks. Everything here only reads; nothing changes before it passes. ---------------
PREVIOUS_SECRET="" # base64, as lockbox-secrets holds it
PREVIOUS_KEY_ID=""
EGRESS_RULES=""
RETIRE=false
RESET_SESSIONS=false
DRAIN_REASON=""
# Bump this pod-template marker when the old and new vaults cannot verify each other's tokens.
SESSION_FORMAT=kid-v1
CARD_METADATA_FORMAT=vault-v1
EXAMPLE_HOST='(^|[^A-Za-z0-9-])example(\.(com|net|org))?($|[^A-Za-z0-9.-])'
# How the vault signs in to the transit KMS: with a token it is given, or as its own service
# account.
TRANSIT_AUTH="${LOCKBOX_TRANSIT_AUTH:-token}"
# The image build takes the list with one comma between origins and no white space
# (nginx-headers.sh). A list with white space is refused here, before anything is built.
[[ "$ALLOWED_ORIGINS" != *[[:space:]]* ]] || refuse \
  "ALLOWED_ORIGINS must be a list separated by commas, with no white space in it, as" \
  "https://app.example.com,https://www.app.example.com"
if [ "$ENV" = prod ]; then
  : "${LOCKBOX_TRANSIT_ADDR:?set LOCKBOX_TRANSIT_ADDR for prod}"
  : "${LOCKBOX_TRUST_PROXY:?set LOCKBOX_TRUST_PROXY for prod}"
  : "${LOCKBOX_KUBE_CONTEXT:?set LOCKBOX_KUBE_CONTEXT for prod to the kubectl context of the production cluster}"
  if [ "${LOCKBOX_RETIRE_PREVIOUS_KEY:-}" = true ]; then RETIRE=true; fi

  # What the example ships is for the operator to replace.
  for name in REGISTRY VAULT_HOST FIELDS_HOST ALLOWED_ORIGINS DATABASE_URL REDIS_URL \
    LOCKBOX_KUBE_CONTEXT LOCKBOX_TRUST_PROXY VAULT_EGRESS INGRESS_NAMESPACE LOCKBOX_TRANSIT_ADDR \
    LOCKBOX_TRANSIT_TOKEN LOCKBOX_TRANSIT_KEY_NAME LOCKBOX_TRANSIT_K8S_ROLE \
    LOCKBOX_SESSION_PREVIOUS_SECRET CLUSTER_ISSUER; do
    [[ "${!name:-}" != *REPLACE_ME* ]] || refuse \
      "$name still holds a placeholder of the example (REPLACE_ME). Set your own value in $VALUES"
  done
  for name in VAULT_HOST FIELDS_HOST ALLOWED_ORIGINS; do
    [[ ! "${!name}" =~ $EXAMPLE_HOST ]] || refuse \
      "$name still holds a placeholder of the example (an example.com host). Set your own value in $VALUES"
  done

  # The vault refuses to start on a datastore address that does not check who answers, so such
  # an address stops the deploy here. The addresses hold passwords: no part of them is shown.
  verifies_server "$DATABASE_URL" || refuse \
    "DATABASE_URL must set sslmode=verify-full, and set sslmode once, so that the vault checks" \
    "the certificate and the name of the database server. End the address with ?sslmode=verify-full"
  names_one_host "$DATABASE_URL" || refuse \
    "DATABASE_URL must name one host: this deploy compares one database server with the one" \
    "the cluster holds, and a list of hosts is not supported"
  [[ "$REDIS_URL" == rediss://* ]] || refuse "REDIS_URL must use TLS for prod: an address that starts with rediss://"
  has_password "$REDIS_URL" || refuse \
    "REDIS_URL must hold the password of the Redis server, as rediss://:PASSWORD@HOST:PORT"
  [[ "$REDIS_URL" != *\?* ]] || refuse \
    "REDIS_URL must not carry query parameters for prod (a ? and what follows it): the vault" \
    "does not start with them"

  # The production vault takes https origins only, and none of this machine. It reads the list
  # the same way: split on commas, empty entries dropped.
  ORIGINS="$ALLOWED_ORIGINS,"
  while [ -n "$ORIGINS" ]; do
    entry="${ORIGINS%%,*}"
    ORIGINS="${ORIGINS#*,}"
    [ -z "$entry" ] || is_public_https_origin "$entry" || refuse \
      "ALLOWED_ORIGINS must list origins that start with https:// and are not localhost or" \
      "127.0.0.1, not \"$entry\": the production vault does not start with another"
  done

  [[ "$LOCKBOX_TRANSIT_ADDR" == https://* ]] || refuse \
    "LOCKBOX_TRANSIT_ADDR must start with https://: the vault does not start with an address" \
    "of the transit KMS that is not TLS"

  case "$TRANSIT_AUTH" in
    token)
      [ -n "${LOCKBOX_TRANSIT_TOKEN:-}" ] || refuse \
        "set LOCKBOX_TRANSIT_TOKEN for prod, or LOCKBOX_TRANSIT_AUTH=kubernetes and" \
        "LOCKBOX_TRANSIT_K8S_ROLE to sign in to the transit KMS as the vault's service account"
      ! is_dev_value "$LOCKBOX_TRANSIT_TOKEN" || refuse \
        "LOCKBOX_TRANSIT_TOKEN holds a development value, and the vault does not start with it." \
        "Set the token of the transit KMS in $VALUES"
      for name in LOCKBOX_TRANSIT_K8S_ROLE LOCKBOX_TRANSIT_K8S_MOUNT LOCKBOX_TRANSIT_K8S_JWT_PATH; do
        [ -z "${!name:-}" ] || refuse \
          "$name is used only with LOCKBOX_TRANSIT_AUTH=kubernetes. Set that as well, or leave $name out"
      done
      ;;
    kubernetes)
      [ -n "${LOCKBOX_TRANSIT_K8S_ROLE:-}" ] || refuse \
        "set LOCKBOX_TRANSIT_K8S_ROLE to the role of the transit KMS that the vault's service" \
        "account signs in to (LOCKBOX_TRANSIT_AUTH=kubernetes)"
      # The vault refuses a token next to this sign-in, so that none is left behind unnoticed.
      [ -z "${LOCKBOX_TRANSIT_TOKEN:-}" ] || refuse \
        "LOCKBOX_TRANSIT_TOKEN is set, and LOCKBOX_TRANSIT_AUTH=kubernetes signs in without a" \
        "token. Leave LOCKBOX_TRANSIT_TOKEN out of $VALUES"
      [[ "${LOCKBOX_TRANSIT_K8S_MOUNT:-kubernetes}" =~ ^[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*$ ]] || refuse \
        "LOCKBOX_TRANSIT_K8S_MOUNT must be the path the Kubernetes sign-in is mounted at in the" \
        "transit KMS: letters, digits, - and _, in parts separated by /"
      [[ "${LOCKBOX_TRANSIT_K8S_JWT_PATH:-/}" == /* ]] || refuse \
        "LOCKBOX_TRANSIT_K8S_JWT_PATH must be the full path of the service account token in the vault pod"
      ;;
    *) refuse "LOCKBOX_TRANSIT_AUTH must be token or kubernetes" ;;
  esac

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
    '(database, Redis, transit KMS; ranges of /8 or narrower for IPv4 and /32 or narrower for' \
    'IPv6, ports 1 to 65535)'
fi

# Settings the vault takes as they are given. One it would refuse stops the deploy here, before
# a rollout that cannot end.
for name in LOCKBOX_REVEAL_DAILY_CAP LOCKBOX_RETENTION_DAYS LOCKBOX_AUDIT_RETENTION_DAYS \
  LOCKBOX_TENANT_TOKENIZATION_ATTEMPTS_PER_MINUTE \
  LOCKBOX_MAX_CARDS_PER_USER LOCKBOX_MAX_CARDS_PER_TENANT \
  LOCKBOX_MAX_CARD_ROWS_PER_USER LOCKBOX_MAX_CARD_ROWS_PER_TENANT \
  LOCKBOX_EXEC_TIMEOUT LOCKBOX_VAULT_STARTUP_SECONDS; do
  [ -z "${!name:-}" ] || is_count "${!name}" || refuse "$name must be a whole number from 1 up, in digits only"
done
[ -z "${LOCKBOX_MAX_CARD_ROWS_PER_USER:-}" ] || [ "$LOCKBOX_MAX_CARD_ROWS_PER_USER" -ge "${LOCKBOX_MAX_CARDS_PER_USER:-20}" ] || refuse \
  "LOCKBOX_MAX_CARD_ROWS_PER_USER must be at least LOCKBOX_MAX_CARDS_PER_USER"
[ -z "${LOCKBOX_MAX_CARD_ROWS_PER_TENANT:-}" ] || [ "$LOCKBOX_MAX_CARD_ROWS_PER_TENANT" -ge "${LOCKBOX_MAX_CARDS_PER_TENANT:-10000}" ] || refuse \
  "LOCKBOX_MAX_CARD_ROWS_PER_TENANT must be at least LOCKBOX_MAX_CARDS_PER_TENANT"
[ -z "${LOCKBOX_AUDIT_RETENTION_DAYS:-}" ] || [ "$LOCKBOX_AUDIT_RETENTION_DAYS" -ge 365 ] || refuse \
  "LOCKBOX_AUDIT_RETENTION_DAYS must be 365 or more"
if [ -n "${LOCKBOX_SESSION_PREVIOUS_SECRET:-}" ]; then
  [ "$(char_count "$LOCKBOX_SESSION_PREVIOUS_SECRET")" -ge "$MIN_SECRET_LENGTH" ] || refuse \
    "LOCKBOX_SESSION_PREVIOUS_SECRET must be at least $MIN_SECRET_LENGTH characters, as every session secret is"
  [ "$ENV" != prod ] || ! is_dev_value "$LOCKBOX_SESSION_PREVIOUS_SECRET" || refuse \
    "LOCKBOX_SESSION_PREVIOUS_SECRET holds a development value. Leave it out: sessions signed with it end"
fi

# The cluster kubectl is about to change. Nothing is read from it or written to it before the
# context it points at is the one the operator named. This one call asks kubectl where it
# points, so it names no context; every later call names the operator's.
if [ -n "${LOCKBOX_KUBE_CONTEXT:-}" ]; then
  CURRENT_CONTEXT="$(kubectl config current-context)" || refuse \
    "kubectl has no current context, so the cluster it would change is not known. Select the" \
    "context that LOCKBOX_KUBE_CONTEXT names (kubectl config use-context) and deploy again"
  [ "$CURRENT_CONTEXT" = "$LOCKBOX_KUBE_CONTEXT" ] || refuse \
    "kubectl points at the context \"$CURRENT_CONTEXT\", and LOCKBOX_KUBE_CONTEXT names" \
    "\"$LOCKBOX_KUBE_CONTEXT\". Switch the context (kubectl config use-context), or correct" \
    "LOCKBOX_KUBE_CONTEXT in $VALUES"
fi

# --ignore-not-found prints nothing for an absent resource. A read error must stop
# the deploy so an unreadable key can never pass for a missing one.
log "Reading lockbox-secrets and the vault Deployment"
read_secret() {
  "${KUBECTL[@]}" get secret lockbox-secrets -n "$NS" --ignore-not-found \
    -o go-template='{{range $k, $v := .data}}{{$k}}={{$v}}{{"\n"}}{{end}}'
}
LIVE_SECRET="$(read_secret)"
read_deployment() {
  "${KUBECTL[@]}" get deploy vault-api -n "$NS" --ignore-not-found \
    -o go-template='deployment={{.metadata.name}}{{"\n"}}replicas={{.spec.replicas}}{{"\n"}}{{with .metadata.annotations}}metadataMigrated={{index . "lockbox/card-metadata-migrated"}}{{"\n"}}{{end}}{{with .spec.template.metadata.annotations}}sessionFormat={{index . "lockbox/session-format"}}{{"\n"}}cardMetadataFormat={{index . "lockbox/card-metadata-format"}}{{"\n"}}{{end}}{{with index .spec.template.spec.containers 0}}{{range .env}}{{if .value}}{{.name}}={{.value}}{{"\n"}}{{end}}{{end}}{{end}}'
}
LIVE_DEPLOY="$(read_deployment)"

"${KUBECTL[@]}" explain ingressroutes.spec.routes.observability.accessLogs --api-version=traefik.io/v1alpha1 >/dev/null || refuse \
  "cannot verify IngressRoute observability.accessLogs. Check cluster access and upgrade the Traefik CRDs before deploying"

# The operator scales down. Check desired replicas as well as every pod, including those
# still terminating. Recheck after the image builds in case the old vault came back.
require_stopped_vault() {
  local pods
  if [ -n "$LIVE_DEPLOY" ] && [ "$(live_env replicas)" != 0 ]; then
    refuse "stop the vault before $DRAIN_REASON." \
      "Scale deploy/vault-api to zero and wait for all vault pods to exit (infra/k8s/README.md)"
  fi
  pods="$("${KUBECTL[@]}" get pods -n "$NS" -l app=vault-api -o name)" \
    || refuse "could not check that the old vault pods are gone"
  [ -z "$pods" ] || refuse "wait for all old vault pods to exit before this cutover (infra/k8s/README.md)"
}

# These lines go back into the secret, so anything but NAME=base64 stops the deploy.
SECRET_LINE='^[-._A-Za-z0-9]+=([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$'
while IFS= read -r line; do
  [ -z "$line" ] || [[ "$line" =~ $SECRET_LINE ]] || refuse \
    "kubectl did not print the keys of lockbox-secrets as NAME=base64 lines," \
    "so what the cluster holds is not known"
done <<< "$LIVE_SECRET"

# A secret the cluster already holds is carried forward as it is. One the vault would refuse to
# start with stops the deploy here, named but never shown, before a rollout that cannot end.
live_exact LOCKBOX_SESSION_SECRET
if [ -n "$LIVE_EXACT" ]; then
  [ "$(char_count "$LIVE_EXACT")" -ge "$MIN_SECRET_LENGTH" ] || refuse \
    "LOCKBOX_SESSION_SECRET of lockbox-secrets is shorter than $MIN_SECRET_LENGTH characters, and" \
    "the vault does not start with it. Remove the key from the secret and deploy again: a new" \
    "one is generated, and open sessions end (infra/k8s/README.md)"
  [ "$ENV" != prod ] || ! is_dev_value "$LIVE_EXACT" || refuse \
    "LOCKBOX_SESSION_SECRET of lockbox-secrets holds a development value, and the vault does not" \
    "start with it. Remove the key from the secret and deploy again: a new one is generated, and" \
    "open sessions end (infra/k8s/README.md)"
  [ "${LOCKBOX_SESSION_PREVIOUS_SECRET:-}" != "$LIVE_EXACT" ] || refuse \
    "LOCKBOX_SESSION_PREVIOUS_SECRET is the session secret the cluster still holds. To rotate," \
    "remove LOCKBOX_SESSION_SECRET from lockbox-secrets as well, so that a new one is generated" \
    "(infra/k8s/README.md)"
fi
if [ "$ENV" = local ]; then
  live_exact LOCKBOX_KMS_SECRET
  [ -z "$LIVE_EXACT" ] || [ "$(char_count "$LIVE_EXACT")" -ge "$MIN_SECRET_LENGTH" ] || refuse \
    "LOCKBOX_KMS_SECRET of lockbox-secrets is shorter than $MIN_SECRET_LENGTH characters, and" \
    "the local vault does not start with it. The local stack is throwaway: delete the namespace" \
    "$NS and deploy again (infra/k8s/README.md)"
else
  live_exact LOCKBOX_VAULT_TOKEN
  ! is_dev_value "$LIVE_EXACT" || refuse \
    "LOCKBOX_VAULT_TOKEN of lockbox-secrets holds a development value, and the vault does not" \
    "start with it. This deploy does not use the key: remove it from the secret (infra/k8s/README.md)"
  if [ "$RETIRE" = false ]; then
    live_exact LOCKBOX_KMS_SECRET
    ! is_dev_value "$LIVE_EXACT" || refuse \
      "LOCKBOX_KMS_SECRET of lockbox-secrets holds a development value, and the vault does not" \
      "start with it. Cards stored under that key stay readable when it is given as" \
      "LOCKBOX_KMS_PREVIOUS_SECRET (with LOCKBOX_KMS_PREVIOUS_KEY_ID) and LOCKBOX_KMS_SECRET is" \
      "removed from the secret (infra/k8s/README.md)"
  fi
fi

# The vault deletes what is older than its retention periods soon after it starts, so a deploy
# that would lower a period the cluster holds stops here, unless the operator says for this run
# that the shorter period is meant. A period this deploy does not set goes back to the vault's
# default (config.ts), and so does one the secret does not hold while a vault runs. A period
# that cannot be read is not taken for one that is not set.
if [ "${LOCKBOX_RETENTION_REDUCED:-}" != true ]; then
  for entry in LOCKBOX_RETENTION_DAYS:90 LOCKBOX_AUDIT_RETENTION_DAYS:400; do
    name="${entry%%:*}"
    if live_has "$name"; then
      LIVE_DAYS="$(live_value "$name")"
      LIVE_DAYS_FROM="which lockbox-secrets holds"
    elif [ -n "$LIVE_DEPLOY" ]; then
      LIVE_DAYS="${entry##*:}"
      LIVE_DAYS_FROM="the vault's default, which the running vault uses"
    else
      continue
    fi
    is_count "$LIVE_DAYS" || refuse \
      "$name of lockbox-secrets is not a whole number of days, so this deploy cannot tell" \
      "whether it lowers the period. Correct the key in the secret, or set" \
      "LOCKBOX_RETENTION_REDUCED=true for this run to deploy all the same"
    NEW_DAYS="${!name:-}"
    NEW_DAYS_FROM="as this deploy sets it"
    if [ -z "$NEW_DAYS" ]; then
      NEW_DAYS="${entry##*:}"
      NEW_DAYS_FROM="the vault's default: this deploy does not set it"
    fi
    [ "$NEW_DAYS" -ge "$LIVE_DAYS" ] || refuse \
      "$name would go down from $LIVE_DAYS days ($LIVE_DAYS_FROM) to $NEW_DAYS" \
      "($NEW_DAYS_FROM). The vault deletes what is older than the period soon after it starts." \
      "Set $name=$LIVE_DAYS in $VALUES to keep the period, or LOCKBOX_RETENTION_REDUCED=true for" \
      "this run when the shorter one is meant"
  done
fi

if [ "$ENV" = prod ]; then
  # The previous signer lets new pods read old tokens. Old pods still cannot read new tokens.
  # Removing a previous signer after its tokens expire leaves the current signer unchanged.
  if [ -n "$LIVE_DEPLOY" ]; then
    if [ "$(live_env cardMetadataFormat)" != "$CARD_METADATA_FORMAT" ]; then
      DRAIN_REASON="migrating card metadata"
    elif [ "$(live_env sessionFormat)" != "$SESSION_FORMAT" ]; then
      DRAIN_REASON="changing the session token format"
    elif [ -z "$(live_b64 LOCKBOX_SESSION_SECRET)" ]; then
      DRAIN_REASON="generating a new LOCKBOX_SESSION_SECRET"
    elif [ -n "${LOCKBOX_SESSION_PREVIOUS_SECRET:-}" ]; then
      live_exact LOCKBOX_SESSION_PREVIOUS_SECRET
      if [ "$LIVE_EXACT" != "$LOCKBOX_SESSION_PREVIOUS_SECRET" ]; then
        DRAIN_REASON="changing LOCKBOX_SESSION_PREVIOUS_SECRET"
      fi
    fi
  fi

  LIVE_DATABASE_URL="$(live_value DATABASE_URL)"
  # sslmode says how the server is checked, not which database it is: an address that gains
  # or changes it is still the database the cards are in.
  if [ "$RETIRE" = false ] && [ -n "$LIVE_DATABASE_URL" ] \
    && [ "$(without_sslmode "$LIVE_DATABASE_URL")" != "$(without_sslmode "$DATABASE_URL")" ]; then
    [ "${LOCKBOX_DATABASE_MOVED:-}" = true ] || refuse \
      "DATABASE_URL differs from the database the running vault stores cards in." \
      "Stop the vault and copy the cards across first, then set LOCKBOX_DATABASE_MOVED=true for that one deploy" \
      "(infra/k8s/README.md). An address that differs only in sslmode is the same database and" \
      "needs no setting"
    # A copy is already stale if an old pod writes to its source during a rolling update.
    DRAIN_REASON="moving the database (DATABASE_URL)"
  fi

  # Stored cards stay readable only while the vault holds the key that wrapped them. Which key
  # the running vault wraps with is a setting it takes from its own env, else from
  # lockbox-secrets, else from its default.
  LIVE_PROVIDER="$(live_env LOCKBOX_VAULT_PROVIDER)"
  if [ -z "$LIVE_PROVIDER" ]; then LIVE_PROVIDER="$(live_value LOCKBOX_VAULT_PROVIDER)"; fi
  [ "${LIVE_PROVIDER:-envelope}" = envelope ] || refuse \
    "the existing vault does not use envelope storage. Migrate provider-backed references" \
    "separately before deploying Transit (infra/k8s/README.md)"
  LIVE_KMS="$(live_env LOCKBOX_KMS)"
  if [ -z "$LIVE_KMS" ]; then LIVE_KMS="$(live_value LOCKBOX_KMS)"; fi
  LIVE_LOCAL_KMS=false
  if [ -n "$LIVE_DEPLOY" ] && [ "${LIVE_KMS:-local}" = local ]; then
    LIVE_LOCAL_KMS=true
    DRAIN_REASON="switching from local KMS to Transit"
  fi

  # The denylist lives in Redis. An empty replacement would accept revoked sessions signed
  # with either old secret. Treat even a password/TLS change as a possible change of server.
  live_exact REDIS_URL
  if [ "$LIVE_EXACT" != "$REDIS_URL" ] && \
    { live_has REDIS_URL || live_has LOCKBOX_SESSION_SECRET || live_has LOCKBOX_SESSION_PREVIOUS_SECRET; }; then
    [ "$RETIRE" = false ] || refuse "change REDIS_URL separately from retiring a card key"
    [ -z "${LOCKBOX_SESSION_PREVIOUS_SECRET:-}" ] || refuse \
      "unset LOCKBOX_SESSION_PREVIOUS_SECRET when changing REDIS_URL. All sessions must end"
    RESET_SESSIONS=true
    DRAIN_REASON="changing REDIS_URL"
  fi

  if [ "$RETIRE" = true ]; then
    # Removing the key cannot be undone, so it happens only in a deploy that changes nothing
    # else, once every pod runs this release and has checked the cards it will keep serving.
    [ "$LIVE_LOCAL_KMS" = false ] || refuse \
      "the running vault still wraps cards with its local key; deploy without LOCKBOX_RETIRE_PREVIOUS_KEY first"
    [ -z "$DRAIN_REASON" ] || refuse "finish $DRAIN_REASON separately from retiring a card key"
    [ "$LIVE_DATABASE_URL" = "$DATABASE_URL" ] || refuse \
      "lockbox-secrets does not hold this DATABASE_URL, so the stored cards would be checked in" \
      "another database than the one this deploy sets." \
      "Retire the previous key in a deploy that changes nothing else"
    log "Checking that no rollout of the vault is in flight"
    "${KUBECTL[@]}" -n "$NS" rollout status deploy/vault-api --timeout=60s || refuse \
      "a rollout of the vault has not finished, so a pod of the earlier release may still wrap" \
      "cards with the previous key. Retire the key once the rollout is complete"
    log "Checking that no stored card needs the previous key"
    VAULT_POD="$(vault_pod)" || refuse "the previous key stays until a running vault has checked the stored cards"
    find_timeout_tool
    # An interrupted deploy can leave the Secret ahead of the running pod. The very process
    # checking the cards must match this target. Keep credentials out of arguments and logs.
    TARGET_HASH="$(printf '%s\0%s\0%s' "$DATABASE_URL" "$LOCKBOX_TRANSIT_ADDR" "${LOCKBOX_TRANSIT_KEY_NAME:-lockbox}" \
      | openssl dgst -sha256 | awk '{print $NF}')"
    KEY_REPORT="$(pod_exec -i -n "$NS" "$VAULT_POD" -- node dist/admin.js verify-keys-for-retirement <<< "$TARGET_HASH")" \
      || refuse "verify-keys failed on the running vault, so the previous key stays." \
        "Deploy the target database, Transit settings and current release first"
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

if [ -n "$DRAIN_REASON" ]; then require_stopped_vault; fi

# Give the first startup time to seal older rows. Keep the rollout deadline beyond
# the startup probe and leave time for scheduling and readiness.
STARTUP_SECONDS="${LOCKBOX_VAULT_STARTUP_SECONDS:-300}"
if [ "$(live_env metadataMigrated)" != "$CARD_METADATA_FORMAT" ] \
  || [ "$(live_env cardMetadataFormat)" != "$CARD_METADATA_FORMAT" ] \
  || [ "${LOCKBOX_DATABASE_MOVED:-}" = true ]; then
  STARTUP_SECONDS="${LOCKBOX_VAULT_STARTUP_SECONDS:-3600}"
fi
PROBE_PERIOD=5
STARTUP_FAILURES=$(( (STARTUP_SECONDS + PROBE_PERIOD - 1) / PROBE_PERIOD + 1 ))
PROGRESS_SECONDS=$(( STARTUP_FAILURES * PROBE_PERIOD + 60 ))
ROLLOUT_SECONDS=$(( PROGRESS_SECONDS + 60 ))

# --- 1. Build + push images (hosted-fields bakes its origin + CSP at build time) ----------
# A failed build stops here, before the cluster is touched.
# A production image is built from nothing: a cached layer that installed operating system
# updates would be reused as it is until the base image changes. Local builds keep the cache.
NO_CACHE=""
if [ "$ENV" = prod ]; then NO_CACHE=--no-cache; fi
log "Building + pushing $VAULT_IMG"
docker build ${NO_CACHE:+--no-cache} --platform "$PLATFORM" -f apps/vault-api/Dockerfile -t "$VAULT_IMG" .
docker push "$VAULT_IMG"
VAULT_REF="$(pushed_ref "$VAULT_IMG")"
log "Building + pushing $FIELDS_IMG"
docker build ${NO_CACHE:+--no-cache} --platform "$PLATFORM" -f apps/hosted-fields/Dockerfile \
  --build-arg VITE_VAULT_API_URL="https://${PRIMARY_VAULT_HOST}" \
  --build-arg VITE_ALLOWED_ORIGINS="$ALLOWED_ORIGINS" \
  -t "$FIELDS_IMG" .
docker push "$FIELDS_IMG"
FIELDS_REF="$(pushed_ref "$FIELDS_IMG")"

if [ "$ENV" = prod ]; then
  # Image builds can take minutes. A rotation or another deploy can invalidate the
  # earlier cutover checks, even when this started as an ordinary rolling update.
  SECRET_AFTER_BUILD="$(read_secret)"
  [ "$SECRET_AFTER_BUILD" = "$LIVE_SECRET" ] || refuse "lockbox-secrets changed during the build. Check it and retry"
  DEPLOY_AFTER_BUILD="$(read_deployment)"
  [ "$DEPLOY_AFTER_BUILD" = "$LIVE_DEPLOY" ] || refuse "the vault Deployment changed during the build. Check it and retry"
  if [ -n "$DRAIN_REASON" ]; then require_stopped_vault; fi
fi

# --- 2. Namespace + lockbox-secrets (all runtime config; reuse crypto across re-runs) ----
log "Namespace + lockbox-secrets"
"${KUBECTL[@]}" create namespace "$NS" --dry-run=client -o yaml | "${KUBECTL[@]}" apply -f -

# The secret goes to kubectl as a manifest on stdin, so that no value is in an argument list.
# Settings that come from the operator's values on every deploy; one no longer set is dropped.
OPERATOR_KEYS="DATABASE_URL REDIS_URL LOCKBOX_IFRAME_ORIGIN LOCKBOX_FRAME_ANCESTORS LOCKBOX_TRUST_PROXY"
OPERATOR_KEYS="$OPERATOR_KEYS LOCKBOX_TRANSIT_ADDR LOCKBOX_TRANSIT_TOKEN LOCKBOX_TRANSIT_KEY_NAME"
OPERATOR_KEYS="$OPERATOR_KEYS LOCKBOX_TRANSIT_AUTH LOCKBOX_TRANSIT_K8S_ROLE LOCKBOX_TRANSIT_K8S_MOUNT"
OPERATOR_KEYS="$OPERATOR_KEYS LOCKBOX_TRANSIT_K8S_JWT_PATH"
# Passed on as they are given, in either environment.
PASSED_ON="LOCKBOX_SESSION_PREVIOUS_SECRET LOCKBOX_REVEAL_DAILY_CAP LOCKBOX_RETENTION_DAYS"
PASSED_ON="$PASSED_ON LOCKBOX_AUDIT_RETENTION_DAYS LOCKBOX_TENANT_TOKENIZATION_ATTEMPTS_PER_MINUTE"
PASSED_ON="$PASSED_ON LOCKBOX_MAX_CARDS_PER_USER LOCKBOX_MAX_CARDS_PER_TENANT"
PASSED_ON="$PASSED_ON LOCKBOX_MAX_CARD_ROWS_PER_USER LOCKBOX_MAX_CARD_ROWS_PER_TENANT"
OPERATOR_KEYS="$OPERATOR_KEYS $PASSED_ON"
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
if [ "$RESET_SESSIONS" = true ]; then
  log "Redis address changed. Ending existing sessions"
  NEW_SESSION_SECRET="$(openssl rand -hex 32)"
  add_value LOCKBOX_SESSION_SECRET "$NEW_SESSION_SECRET"
else
  add_kept_or_generated LOCKBOX_SESSION_SECRET
fi
if [ "$ENV" = local ]; then
  add_kept_or_generated LOCKBOX_KMS_SECRET
  add_value LOCKBOX_KMS_KEY_ID local-dev
else
  add_value LOCKBOX_TRANSIT_ADDR "$LOCKBOX_TRANSIT_ADDR"
  # The service account sign-in sends no token, and the vault refuses one next to it.
  if [ "$TRANSIT_AUTH" = token ]; then add_value LOCKBOX_TRANSIT_TOKEN "$LOCKBOX_TRANSIT_TOKEN"; fi
  add_value LOCKBOX_TRANSIT_KEY_NAME "${LOCKBOX_TRANSIT_KEY_NAME:-lockbox}"
  for name in LOCKBOX_TRANSIT_AUTH LOCKBOX_TRANSIT_K8S_ROLE LOCKBOX_TRANSIT_K8S_MOUNT \
    LOCKBOX_TRANSIT_K8S_JWT_PATH; do
    if [ -n "${!name:-}" ]; then add_value "$name" "${!name}"; fi
  done
  if [ -n "$PREVIOUS_SECRET" ]; then
    add_encoded LOCKBOX_KMS_PREVIOUS_SECRET "$PREVIOUS_SECRET"
    add_encoded LOCKBOX_KMS_PREVIOUS_KEY_ID "$PREVIOUS_KEY_ID"
  fi
fi
if [ -n "${LOCKBOX_TRUST_PROXY:-}" ]; then add_value LOCKBOX_TRUST_PROXY "$LOCKBOX_TRUST_PROXY"; fi
for name in $PASSED_ON; do
  if [ -n "${!name:-}" ]; then add_value "$name" "${!name}"; fi
done
# Every other key the cluster holds stays as it is, copied as the base64 it was read as. That
# keeps the key of the earlier release under its own name until it is retired (a pod of that
# release that restarts, or a rollback to it, must still find it), and keys this deploy knows
# nothing about, such as the password of a database inside the cluster.
KEPT=""
# The keys this deploy manages that the cluster holds and that go: a setting that is no longer
# set, or a retired key. They are named, never shown, so that none goes without a word.
REMOVED=""
while IFS= read -r line; do
  key="${line%%=*}"
  [ -n "$key" ] || continue
  case "$SECRET_KEYS" in *" $key "*) continue ;; esac
  case " $OPERATOR_KEYS " in *" $key "*) REMOVED="$REMOVED $key"; continue ;; esac
  case " $RETIRED_KEYS " in
    *" $key "*) [ "$RETIRE" = false ] || { REMOVED="$REMOVED $key"; continue; } ;;
    *) KEPT="$KEPT $key" ;;
  esac
  add_encoded "$key" "${line#*=}"
done <<< "$LIVE_SECRET"
[ -z "$KEPT" ] || echo "Keeping the keys of lockbox-secrets that this deploy does not manage:$KEPT"
[ -z "$REMOVED" ] || echo "Removing the keys of lockbox-secrets that this deploy no longer sets:$REMOVED"
"${KUBECTL[@]}" apply -f - <<YAML
apiVersion: v1
kind: Secret
metadata: { name: lockbox-secrets, namespace: $NS }
type: Opaque
data:
$SECRET_DATA
YAML
# apply drops only the keys an earlier apply wrote. What is left of a retired key, or of a
# setting that is no longer set and that something other than a deploy put there (a token, once
# the vault signs in as its service account), is removed by name.
STALE_KEYS=""
if [ "$RETIRE" = true ]; then STALE_KEYS="$RETIRED_KEYS"; fi
for key in $OPERATOR_KEYS; do
  case "$SECRET_KEYS" in *" $key "*) continue ;; esac
  if live_has "$key"; then STALE_KEYS="$STALE_KEYS $key"; fi
done
if [ -n "$STALE_KEYS" ]; then
  # A remove of a key that is not there fails: look at what the secret holds now.
  LEFT_KEYS="$("${KUBECTL[@]}" get secret lockbox-secrets -n "$NS" \
    -o go-template='{{range $k, $v := .data}}{{$k}}{{"\n"}}{{end}}')"
  for key in $STALE_KEYS; do
    if has_line "$key" "$LEFT_KEYS"; then
      "${KUBECTL[@]}" -n "$NS" patch secret lockbox-secrets --type=json \
        -p "[{\"op\":\"remove\",\"path\":\"/data/$key\"}]"
    fi
  done
fi

# --- 3. Network policies (prod), the overlay (digest-pinned images), then the ingress ------
if [ "$ENV" = prod ]; then
  log "Applying network policies"
  "${KUBECTL[@]}" apply -f - <<YAML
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
  progressDeadlineSeconds: $PROGRESS_SECONDS
  template:
    metadata:
      annotations:
        lockbox/config-hash: "$CONFIG_HASH"
        lockbox/session-format: "$SESSION_FORMAT"
        lockbox/card-metadata-format: "$CARD_METADATA_FORMAT"
    spec:
      containers:
        - name: vault-api
          startupProbe:
            periodSeconds: $PROBE_PERIOD
            failureThreshold: $STARTUP_FAILURES
YAML
"${KUBECTL[@]}" apply -k "$OVERLAY"
trap - EXIT
restore_overlay

log "Applying ingress for $VAULT_HOST / $FIELDS_HOST"
if [ "$ENV" = prod ]; then
  "${KUBECTL[@]}" apply -f - <<YAML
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
"${KUBECTL[@]}" apply -f - <<YAML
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
      observability: { accessLogs: false }
      services: [ { name: hosted-fields, port: 80 } ]
  $TLS_BLOCK
YAML

log "Waiting for rollout"
# A vault that cannot use its key, or that finds stored cards under a key it does not hold,
# does not start, so the rollout never ends.
"${KUBECTL[@]}" -n "$NS" rollout status deploy/vault-api --timeout="${ROLLOUT_SECONDS}s" || {
  echo "the new vault did not become ready. Check the available replicas before sending traffic." >&2
  echo "The log of a new pod says why: kubectl -n $NS get pods -l app=vault-api," \
    "then kubectl -n $NS logs <pod>" >&2
  exit 1
}
# Only ready pods have completed the migration. Keep the completion marker off
# the pod template so recording it does not start another rollout.
if [ "$(live_env metadataMigrated)" != "$CARD_METADATA_FORMAT" ]; then
  "${KUBECTL[@]}" -n "$NS" annotate deployment/vault-api "lockbox/card-metadata-migrated=$CARD_METADATA_FORMAT" --overwrite
fi
"${KUBECTL[@]}" -n "$NS" rollout status deploy/hosted-fields --timeout=180s

# --- 4. Stored cards must decrypt after a change of key or database -----------------------
if [ -n "$PREVIOUS_SECRET" ] || [ "$RETIRE" = true ] || [ "${LOCKBOX_DATABASE_MOVED:-}" = true ]; then
  log "Checking that every stored card decrypts"
  VAULT_POD="$(vault_pod)"
  pod_exec -n "$NS" "$VAULT_POD" -- node dist/admin.js verify-keys || {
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
"${KUBECTL[@]}" -n "$NS" port-forward "pod/$SMOKE_POD" 18080:8080 >/dev/null 2>&1 &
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
