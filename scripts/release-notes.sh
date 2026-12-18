#!/bin/sh
# Prints the body of the CHANGELOG.md section "## <version> (YYYY-MM-DD)".
# Fails if there is no such section or it is empty. Used by the release workflow.
set -eu

version="${1:?usage: scripts/release-notes.sh <version>}"
changelog="${2:-CHANGELOG.md}"

notes="$(awk -v version="$version" '
  /^## / { in_section = ($2 == version && $3 ~ /^\([0-9][0-9-]*[0-9]\)$/ && NF == 3); next }
  in_section { print }
' "$changelog")"

if [ -z "$(printf '%s' "$notes" | tr -d '[:space:]')" ]; then
  echo "$changelog has no section '## $version (YYYY-MM-DD)' with content" >&2
  exit 1
fi

printf '%s\n' "$notes"
