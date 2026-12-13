#!/bin/sh
# Prints nginx-headers.conf with the two per-environment values of its Content-Security-Policy
# filled in from the build arguments of the image:
#   VITE_VAULT_API_URL    one origin, the vault API the fields post to    -> connect-src
#   VITE_ALLOWED_ORIGINS  the origins allowed to embed the fields,
#                         one comma between two, no white space           -> frame-ancestors
#
# Both values land inside a quoted nginx header value. A quote, a semicolon or a line break
# there would end the directive or the header, and what follows would be served as policy.
# So every entry has to be a plain origin, and the build stops on anything else:
#   https://host[:port]
#   http://localhost[:port] or http://127.0.0.1[:port], for a build that runs on this machine
#
# usage: nginx-headers.sh <nginx-headers.conf> > <rendered file>
set -eu
LC_ALL=C
export LC_ALL

POLICY_LINE='^[[:space:]]*add_header Content-Security-Policy '
VAULT_MARK="connect-src 'self' https://api.lockbox.example; "
ANCESTORS_MARK='frame-ancestors https://app.example; '
PLAIN_ORIGIN='https://host[:port] in lower case, or http://localhost[:port] and http://127.0.0.1[:port] for a local build, with no path, wildcard, quote or other character'

fail() {
  printf 'nginx-headers.sh: %s\n' "$*" >&2
  exit 1
}

is_origin() {
  case "$1" in
    https://*) rest="${1#https://}" ;;
    http://localhost | http://localhost:* | http://127.0.0.1 | http://127.0.0.1:*)
      rest="${1#http://}"
      ;;
    *) return 1 ;;
  esac
  case "$rest" in
    *:*)
      host="${rest%%:*}"
      port="${rest#*:}"
      case "$port" in
        '' | 0* | *[!0-9]* | ??????*) return 1 ;;
      esac
      [ "$port" -le 65535 ] || return 1
      ;;
    *) host="$rest" ;;
  esac
  # Letters, digits, dots and hyphens only, and no label that is empty or that starts or ends
  # with a hyphen. An address in brackets is not taken.
  case "$host" in
    '' | *[!a-z0-9.-]* | .* | *. | *..* | -* | *- | *.-* | *-.*) return 1 ;;
  esac
}

[ "$#" -eq 1 ] || fail 'usage: nginx-headers.sh <nginx-headers.conf>'
template="$1"
[ -f "$template" ] || fail "no such file: $template"

[ -n "${VITE_VAULT_API_URL-}" ] ||
  fail 'VITE_VAULT_API_URL is not set. Pass the vault API origin as a build argument.'
[ -n "${VITE_ALLOWED_ORIGINS-}" ] ||
  fail 'VITE_ALLOWED_ORIGINS is not set. Pass the embedding origins as a build argument.'

is_origin "$VITE_VAULT_API_URL" ||
  fail "VITE_VAULT_API_URL must be one plain origin: $PLAIN_ORIGIN."

# Split on commas only, as the fields and the vault split the same value. White space is not a
# separator for them, so it is not one here: the list that goes into the policy is the list
# the fields compare an embedding page with.
case "$VITE_ALLOWED_ORIGINS" in
  *[[:space:]]*)
    fail 'VITE_ALLOWED_ORIGINS holds white space. Put one comma between two origins and nothing else.'
    ;;
esac
ancestors=''
count=0
left="$VITE_ALLOWED_ORIGINS,"
while [ -n "$left" ]; do
  origin="${left%%,*}"
  left="${left#*,}"
  count=$((count + 1))
  [ -n "$origin" ] ||
    fail 'VITE_ALLOWED_ORIGINS holds an empty entry. Put one comma between two origins.'
  is_origin "$origin" ||
    fail "VITE_ALLOWED_ORIGINS: entry $count is not a plain origin: $PLAIN_ORIGIN."
  ancestors="${ancestors:+$ancestors }$origin"
done

# Exactly one line sets the policy, and it holds both values this build fills in.
policy_lines="$(grep -c "$POLICY_LINE" "$template" || true)"
[ "$policy_lines" = 1 ] ||
  fail "$template must set Content-Security-Policy on exactly one line"
policy="$(grep "$POLICY_LINE" "$template")"
case "$policy" in
  *"$VAULT_MARK"*"$ANCESTORS_MARK"*) ;;
  *) fail "the Content-Security-Policy line of $template does not hold the two values this build fills in" ;;
esac

# The checks above leave nothing in either value that sed reads as more than text.
sed -e "/$POLICY_LINE/{" \
  -e "s#$VAULT_MARK#connect-src 'self' $VITE_VAULT_API_URL; #" \
  -e "s#$ANCESTORS_MARK#frame-ancestors $ancestors; #" \
  -e "}" "$template"
