#!/usr/bin/env bash
# Consume only this workflow run's tested images. PR runs stop after verification.
set -euo pipefail

fail() { echo "$*" >&2; exit 1; }
: "${GITHUB_RUN_ID:?}" "${GITHUB_REPOSITORY:?}" "${GITHUB_SHA:?}" "${VERSION:?}" "${IMAGE_ROOT:?}"
[[ "$IMAGE_ROOT" == "ghcr.io/$GITHUB_REPOSITORY" ]] || fail "Unexpected registry path."
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "Invalid version."
tag="v$VERSION"
services=(vault-api hosted-fields)
arches=(amd64 arm64)
export GH_REPO="$GITHUB_REPOSITORY"

if [[ "${1-}" != --verify ]]; then
  [[ $# == 0 && "$GITHUB_EVENT_NAME" == workflow_dispatch && "$GITHUB_REF" == "refs/tags/$tag" ]] ||
    fail "Only a manual run for tag $tag may publish."
  [[ "$GITHUB_RUN_ATTEMPT" == 1 ]] || fail "Start a new manual run for the same tag."
fi

mkdir release
cd release
for arch in "${arches[@]}"; do
  gh run download "$GITHUB_RUN_ID" --name "containers-$arch" --dir .
  sha256sum --check "SHA256SUMS-$arch"
  for service in "${services[@]}"; do
    file="lockbox-$service-$VERSION-linux-$arch"
    jq -e '.bomFormat == "CycloneDX"' "$file.cdx.json" >/dev/null
    docker load --input "$file.tar.gz"
    docker image inspect "$IMAGE_ROOT/$service:$VERSION-$arch" |
      jq -e --arg arch "$arch" --arg sha "$GITHUB_SHA" --arg version "$VERSION" '
        .[0] | .Os == "linux" and .Architecture == $arch and
        .Config.Labels["org.opencontainers.image.revision"] == $sha and
        .Config.Labels["org.opencontainers.image.version"] == $version' >/dev/null
  done
done
cat SHA256SUMS-amd64 SHA256SUMS-arm64 > SHA256SUMS
cp "../releases/$VERSION.md" notes.md

if [[ "${1-}" == --verify ]]; then exit 0; fi
# A fresh run must not replace a published version or follow a tag moved during the build.
check_tag() {
  [[ "$(gh api "repos/$GH_REPO/commits/$tag" --jq .sha)" == "$GITHUB_SHA" ]] ||
    fail "Tag $tag no longer points to the tested commit."
}
check_tag
existing=$(gh api --paginate "repos/$GH_REPO/releases" --jq '.[].tag_name')
if grep -Fxq "$tag" <<< "$existing"; then
  fail "A release or draft already exists for $tag."
fi

# Reserve the version before the first registry write. An interrupted push leaves
# a draft that blocks retries from replacing the images with a fresh build.
gh release create "$tag" --verify-tag --draft --title "Lockbox $tag" \
  --notes "Waiting for both registry images and their digests." *.tar.gz *.cdx.json

echo "$GH_TOKEN" | docker login ghcr.io --username "$GITHUB_ACTOR" --password-stdin
trap 'docker logout ghcr.io >/dev/null' EXIT

for service in "${services[@]}"; do
  image="$IMAGE_ROOT/$service"
  for arch in "${arches[@]}"; do
    docker push "$image:$VERSION-$arch"
  done
  docker buildx imagetools create --metadata-file "$service.json" --tag "$image:$VERSION" \
    "$image:$VERSION-amd64" "$image:$VERSION-arm64"
  digest=$(jq -er '."containerimage.descriptor".digest' "$service.json")
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "Missing registry digest for $service."
  docker buildx imagetools inspect --raw "$image@$digest" |
    jq -e '[.manifests[].platform | select(.os == "linux") | .architecture] | sort == ["amd64", "arm64"]' >/dev/null
  echo "$image@$digest" >> images.txt
done

cat >> notes.md <<EOF

### Downloads

Run the self-hosted vault API and hosted card form on Linux AMD64 or ARM64.
Download the two archives for your platform, verify them against \`SHA256SUMS\`,
and load each with \`docker load -i <archive>\`. Each image includes a separate
CycloneDX software bill of materials.

[Deployment guide](https://github.com/$GH_REPO/blob/$tag/infra/k8s/README.md#images) · [Upgrade checklist](https://github.com/$GH_REPO/blob/$tag/infra/k8s/README.md#before-the-first-deploy-over-a-vault-that-already-stores-cards)

### Registry images

Pin these multi-platform digests when deploying from GitHub Container Registry.

\`\`\`text
$(cat images.txt)
\`\`\`

The React wallet SDK follows its own release cycle.
EOF
sha256sum images.txt >> SHA256SUMS
gh release upload "$tag" images.txt SHA256SUMS
check_tag
gh release edit "$tag" --notes-file notes.md --draft=false
