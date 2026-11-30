# shellcheck shell=bash
# Which commit a pinned oracle image was built from. Sourced by pin-image-digest.sh, which records
# it beside the digest it writes, and rofl-preflight.sh, which refuses to bundle a compose whose
# recorded commit holds other oracle code than HEAD. A digest fixes which image the enclave runs;
# this record ties that image to the code being deployed.
#
# The record is one comment line above each pinned image, before its `# pinned from :<tag>`:
#
#     # image-built-from: <40 lower-case hex>
#
# What the image is built from, as paths at the repository root (Dockerfile.oracle copies the
# compiled contract artifacts, the shared-schema submodule and the oracle with its Brain
# submodule; the artifacts are compiled from contracts/, and .dockerignore decides what of each is
# copied).
ROFL_IMAGE_SOURCE_PATHS=(Dockerfile.oracle .dockerignore oracle packages/shared-schema contracts)

ROFL_BUILT_FROM_PREFIX="# image-built-from:"

# Prints the repository root of the directory holding the given file; fails outside a repository.
rofl_repo_root() {
  git -C "$(dirname "$1")" rev-parse --show-toplevel 2> /dev/null
}

# Prints the status lines of uncommitted changes (staged, unstaged or untracked, submodules
# included) under the image's source paths in the repository at $1; prints nothing when there are
# none. Fails when git does.
rofl_image_source_changes() {
  git -C "$1" status --porcelain --ignore-submodules=none -- "${ROFL_IMAGE_SOURCE_PATHS[@]}"
}

# Prints the commit every `# image-built-from:` line in the compose file names, and exits 0, when
# there is at least one and all are well formed and name the same commit. Otherwise prints why
# (`missing`, `malformed` or `different`) and exits 1.
rofl_built_from_commit() {
  local lines line value sha=""
  if ! lines="$(awk -v p="$ROFL_BUILT_FROM_PREFIX" '
    { line = $0; sub(/\r$/, "", line); gsub(/^[[:space:]]+|[[:space:]]+$/, "", line) }
    index(line, p) == 1 { print line }
  ' "$1")"; then
    echo "missing"
    return 1
  fi
  if [ -z "$lines" ]; then
    echo "missing"
    return 1
  fi
  while IFS= read -r line; do
    value="${line#"$ROFL_BUILT_FROM_PREFIX"}"
    if [[ ! "$value" =~ ^\ [0-9a-f]{40}$ ]]; then
      echo "malformed"
      return 1
    fi
    value="${value# }"
    if [ -n "$sha" ] && [ "$value" != "$sha" ]; then
      echo "different"
      return 1
    fi
    sha="$value"
  done <<< "$lines"
  echo "$sha"
}
