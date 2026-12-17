#!/usr/bin/env bash
#
# Regenerates test/content/vectors/ from jinaga-spec at a given commit, and
# records that commit in test/content/jinaga-spec.ref.
#
#   scripts/update-spec-vectors.sh <commit>
#
# <commit> is a full 40-character commit SHA, or a branch or tag name, as
# `git fetch` accepts it. An abbreviated SHA is not a ref, so the fetch
# refuses it; pass the full one.
#
# The ref file is the only stored fact here. The vector files under
# test/content/vectors/ are a pure function of it: this script deletes them
# and copies them again, so never edit one by hand. Run it with the commit
# the ref already names and `git status` stays clean.
#
# Every vendored directory is pinned by that one ref, so the tree never holds
# vectors from two jinaga-spec commits (Constitution, Article 4). Vendoring a
# further directory means adding it to DIRECTORIES and nothing else.
#
# Set SPEC_REPO to read from somewhere other than github.com/jinaga/jinaga-spec,
# such as a local clone.
set -euo pipefail

# The directories of jinaga-spec's `vectors/` this repository vendors.
DIRECTORIES=(content content-hash fact-read)

if [ "$#" -ne 1 ]; then
    echo "usage: $(basename "$0") <commit>" >&2
    exit 2
fi

commit="$1"
repo="${SPEC_REPO:-https://github.com/jinaga/jinaga-spec}"
root="$(git rev-parse --show-toplevel)"
dest="$root/test/content/vectors"
ref="$root/test/content/jinaga-spec.ref"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

git -C "$work" init --quiet
git -C "$work" remote add origin "$repo"
git -C "$work" fetch --quiet --depth 1 origin "$commit"

# The full SHA, derived from what the fetch actually resolved rather than from
# the argument, so the ref is canonical however the commit was spelled.
resolved="$(git -C "$work" rev-parse FETCH_HEAD)"
git -C "$work" checkout --quiet FETCH_HEAD -- "${DIRECTORIES[@]/#/vectors/}"

mkdir -p "$dest"
for directory in "${DIRECTORIES[@]}"; do
    rm -rf "${dest:?}/$directory"
    cp -R "$work/vectors/$directory" "$dest/"
done
printf '%s\n' "$resolved" > "$ref"

for directory in "${DIRECTORIES[@]}"; do
    echo "test/content/vectors/$directory: $(find "$dest/$directory" -name '*.json' | wc -l | tr -d ' ') vectors"
done
echo "test/content/jinaga-spec.ref: $resolved"
