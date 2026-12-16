#!/bin/bash
# Prints the commit an oracle image is about to be built from: HEAD of the repository in the
# current directory, as 40 lower-case hex and nothing else on stdout. The image:build scripts and
# release-mainnet.sh pass it to `docker build` as ORACLE_COMMIT, and the oracle names its Sentry
# release after it (oracle/src/sentryInit.js).
#
#   ORACLE_COMMIT=$(bash scripts/rofl-image-commit.sh) && docker build ... --build-arg ORACLE_COMMIT=$ORACLE_COMMIT ...
#
# It refuses, printing nothing on stdout and the reason on stderr, while anything the image is
# built from (ROFL_IMAGE_SOURCE_PATHS in rofl-image-source.sh, the rule pin-image-digest.sh holds
# to) has uncommitted changes: the image would carry code HEAD does not hold, and its release
# would name the wrong code. Changes elsewhere (a compose file, rofl.yaml, docs) are not refused.
set -euo pipefail

. "$(dirname "$0")/rofl-image-source.sh"

if ! repo_root="$(git rev-parse --show-toplevel 2> /dev/null)" || [ -z "$repo_root" ]; then
  echo "❌ Image commit: '$(pwd)' is not in a git repository, so the commit the image is built from" >&2
  echo "   cannot be named. Nothing was built." >&2
  exit 1
fi
if ! source_changes="$(rofl_image_source_changes "$repo_root")"; then
  echo "❌ Image commit: could not read the git status of what the image is built from. Nothing was built." >&2
  exit 1
fi
if [ -n "$source_changes" ]; then
  echo "❌ Image commit: there are uncommitted changes in what the image is built from" >&2
  echo "   (${ROFL_IMAGE_SOURCE_PATHS[*]}):" >&2
  printf '%s\n' "$source_changes" | sed 's/^/     /' >&2
  echo "   The image names the commit it is built from as its Sentry release, so commit or remove" >&2
  echo "   them, then build again. Nothing was built." >&2
  exit 1
fi
if ! head_commit="$(git -C "$repo_root" rev-parse HEAD 2> /dev/null)" || [[ ! "$head_commit" =~ ^[0-9a-f]{40}$ ]]; then
  echo "❌ Image commit: could not read the commit at HEAD. Nothing was built." >&2
  exit 1
fi

printf '%s\n' "$head_commit"
