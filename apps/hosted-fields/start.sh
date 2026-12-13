#!/bin/sh
# Render the document and policy together on the writable volume before starting nginx.
set -eu
templates=$(dirname "$0")
out=$1
shift
umask 077
mkdir -p "$out/html"

# The renderer rejects missing values and any characters unsafe in the policy,
# the quoted HTML attributes or the sed replacements below.
sh "$templates/nginx-headers.sh" "$templates/nginx-headers.conf" > "$out/headers.conf"
sed -e "s#name=\"lockbox-api\" content=\"\"#name=\"lockbox-api\" content=\"$VITE_VAULT_API_URL\"#" \
    -e "s#name=\"lockbox-origins\" content=\"\"#name=\"lockbox-origins\" content=\"$VITE_ALLOWED_ORIGINS\"#" \
    "$templates/index.html" > "$out/html/index.html"

grep -Fq "name=\"lockbox-api\" content=\"$VITE_VAULT_API_URL\"" "$out/html/index.html"
grep -Fq "name=\"lockbox-origins\" content=\"$VITE_ALLOWED_ORIGINS\"" "$out/html/index.html"
exec "$@"
