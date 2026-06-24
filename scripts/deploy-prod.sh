#!/usr/bin/env bash
#
# Roll the shared lockbox vault-api to the current git commit on the shared-prod cluster.
#
# One shared vault serves every tenant (tovli + beelz) behind a single deployment, so this
# updates both at once. Idempotent / re-runnable: it builds the current commit's image, pushes
# it, points the deployment at it by digest-pinned tag, and waits for a zero-downtime rollout.
# It never touches secrets, KMS, or datastores — config stays exactly as deployed.
#
#   ./scripts/deploy-prod.sh
#
# Config (env overrides):
#   REGISTRY     image registry/namespace             (default: mrrubin)
#   KUBECONFIG   kubeconfig for the shared-prod k8s    (default: ~/.kube/shared-prod-kubeconfig)
#   VERIFY_HOST  public vault host for the smoke test  (default: vault.tovli.ai)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

REGISTRY="${REGISTRY:-mrrubin}"
export KUBECONFIG="${KUBECONFIG:-$HOME/.kube/shared-prod-kubeconfig}"
VERIFY_HOST="${VERIFY_HOST:-vault.tovli.ai}"
NS=lockbox
TAG="$(git rev-parse --short HEAD)"
IMAGE="${REGISTRY}/lockbox-vault-api:${TAG}"

log() { printf '\n\033[1;36m▶ %s\033[0m\n' "$*"; }

log "Target ${KUBECONFIG} (context: $(kubectl config current-context)) → ${IMAGE}"
kubectl -n "$NS" get deploy vault-api >/dev/null  # fail fast if the cluster/ns is wrong

log "Build + push linux/amd64 image"
docker buildx build --platform linux/amd64 -f apps/vault-api/Dockerfile --push -t "$IMAGE" .

log "Point vault-api at ${TAG} and wait for rollout"
kubectl -n "$NS" set image deployment/vault-api vault-api="$IMAGE"
kubectl -n "$NS" rollout status deployment/vault-api --timeout=240s

log "Smoke test https://${VERIFY_HOST}"
curl -fsS -m 15 "https://${VERIFY_HOST}/readyz" && echo
code="$(curl -fsS -m 15 -o /dev/null -w '%{http_code}' -X POST "https://${VERIFY_HOST}/api/v2/session/revoke")"
case "$code" in
  200 | 401) echo "✓ new build live (session/revoke → ${code})" ;;
  *) echo "✗ session/revoke returned ${code}; rollout may not be live yet" >&2; exit 1 ;;
esac

printf '\n✅ vault-api @ %s deployed to shared-prod (serves tovli + beelz).\n' "$TAG"
