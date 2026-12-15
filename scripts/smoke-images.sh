#!/usr/bin/env bash
# Run the two local release images with the same filesystem and privilege limits as the pods.
set -euo pipefail

fail() { echo "Image smoke test failed: $*" >&2; exit 1; }
[[ $# == 2 || ( $# == 3 && $3 == --e2e ) ]] ||
  fail "usage: $0 <vault-image> <hosted-fields-image> [--e2e]"

vault='' fields='' missing='' browser_vault='' browser_fields=''
cleanup() {
  local id
  for id in "$vault" "$fields" "$missing" "$browser_vault" "$browser_fields"; do
    if [[ -n "$id" ]]; then docker rm -f "$id" >/dev/null || true; fi
  done
}
trap cleanup EXIT
trap 'exit 1' INT TERM

limits=(--pull=never --read-only --cap-drop=ALL --security-opt=no-new-privileges)
tmp=(--tmpfs /tmp:rw,nosuid,nodev,noexec)

# No origins are compiled into a release image. Check that it refuses to serve defaults.
missing=$(docker create "${limits[@]}" "${tmp[@]}" --network none -- "$2")
docker start "$missing" >/dev/null
for attempt in {1..15}; do
  status=$(docker inspect --format '{{.State.Status}}:{{.State.ExitCode}}' "$missing")
  [[ "$status" == exited:* ]] && break
  sleep 1
done
[[ "$status" == exited:1 ]] || fail "unconfigured hosted fields returned $status"
message=$(docker logs "$missing" 2>&1)
[[ "$message" == *VITE_VAULT_API_URL* || "$message" == *VITE_ALLOWED_ORIGINS* ]] ||
  fail 'hosted fields did not report the missing origins'

# The in-memory dev vault generates ephemeral signing and encryption keys on startup.
api=https://vault.example.org
origins=https://checkout.example.org,https://shop.example.org
vault=$(docker create "${limits[@]}" -p 127.0.0.1::8080 -e NODE_ENV=development -- "$1")
fields=$(docker create "${limits[@]}" "${tmp[@]}" -p 127.0.0.1::8080 \
  -e VITE_VAULT_API_URL="$api" -e VITE_ALLOWED_ORIGINS="$origins" -- "$2")
docker start "$vault" "$fields" >/dev/null

check_endpoint() {
  local id=$1 path=$2 address uid attempt
  address=$(docker port "$id" 8080/tcp)
  [[ "$address" == 127.0.0.1:* ]] || fail 'expected a loopback port'
  for attempt in {1..30}; do
    if response=$(curl -qfsSi --max-time 2 --noproxy '*' "http://$address$path" 2>/dev/null) &&
      [[ "$response" == HTTP/*" 200 "* ]]; then
      uid=$(docker exec "$id" id -u)
      [[ "$uid" =~ ^[1-9][0-9]*$ ]] || fail "$path served by a root container"
      return
    fi
    sleep 1
  done
  fail "no healthy response from $path"
}

check_endpoint "$vault" /readyz
[[ "$response" == *'{"status":"ok"}' ]] || fail 'unexpected vault readiness response'

check_endpoint "$fields" '/lockbox-path-canary?check=lockbox-query-canary'
config=$(docker exec "$fields" nginx -T)
grep -Eq '^[[:space:]]*access_log off;' <<< "$config" || fail 'hosted fields access log enabled'
logs=$(docker logs "$fields" 2>&1)
[[ "$logs" != *lockbox-path-canary* && "$logs" != *lockbox-query-canary* ]] ||
  fail 'hosted fields logged the request target'
headers=${response%%$'\r\n\r\n'*}
html=${response#*$'\r\n\r\n'}
[[ "$headers" == *'Cache-Control: no-store'* ]] || fail 'hosted fields document is cacheable'
[[ "$headers" == *"connect-src 'self' $api;"*"frame-ancestors ${origins//,/ };"* ]] ||
  fail 'unexpected hosted fields content security policy'
[[ "$html" == *"name=\"lockbox-api\" content=\"$api\""* &&
   "$html" == *"name=\"lockbox-origins\" content=\"$origins\""* ]] ||
  fail 'hosted fields browser configuration does not match the policy'

if [[ ${3-} == --e2e ]]; then
  # Match the loopback ports and synthetic tenant in e2e/playwright.config.ts.
  browser_vault=$(docker create "${limits[@]}" -p 127.0.0.1:8390:8080 \
    -e NODE_ENV=development \
    -e LOCKBOX_SEED_TENANT_ID=00000000-0000-4000-8000-000000000001 \
    -e LOCKBOX_SEED_PUBLIC_KEY=pk_e2e -e LOCKBOX_SEED_SECRET_KEY=sk_e2e \
    -e LOCKBOX_IFRAME_ORIGIN=http://localhost:5390 \
    -e LOCKBOX_FRAME_ANCESTORS=http://localhost:3390 -- "$1")
  browser_fields=$(docker create "${limits[@]}" "${tmp[@]}" -p 127.0.0.1:5390:8080 \
    -e VITE_VAULT_API_URL=http://localhost:8390 \
    -e VITE_ALLOWED_ORIGINS=http://localhost:3390 -- "$2")
  docker start "$browser_vault" "$browser_fields" >/dev/null
  check_endpoint "$browser_vault" /readyz
  check_endpoint "$browser_fields" /
  LOCKBOX_E2E_DOCKER=1 pnpm e2e
fi

echo 'Vault and hosted fields image smoke tests passed.'
