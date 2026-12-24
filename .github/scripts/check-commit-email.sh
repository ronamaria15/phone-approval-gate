#!/usr/bin/env bash
# Fails if any commit in a range was not made with the owner's email.
# Usage: check-commit-email.sh <git revision range>
set -euo pipefail
allowed="ronamaria15@gmail.com"

commits=$(git log --format='%h %ae %ce' "$1")
bad=0
while read -r sha author committer; do
  [ -n "$sha" ] || continue
  # GitHub records itself as the committer when you merge on the website.
  if [ "$author" != "$allowed" ] || { [ "$committer" != "$allowed" ] && [ "$committer" != "noreply@github.com" ]; }; then
    echo "$sha has author $author and committer $committer; expected $allowed"
    bad=1
  fi
done <<< "$commits"
[ "$bad" = 0 ] && echo "All commits use $allowed"
exit "$bad"
