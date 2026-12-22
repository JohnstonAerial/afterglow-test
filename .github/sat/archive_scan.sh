#!/usr/bin/env bash
# Keep a history of the satellite scans (log only; nothing in the app reads this).
#
# The sat-data branch holds only the newest scan (it is force-pushed every 15
# minutes), so a scan cannot be matched to a rating or a webcam row afterwards.
# This adds each scan, gzipped, to a separate sat-archive branch as
#   YYYY-MM-DD/HHMM.json.gz        (the scan's own UTC time)
# and drops days older than KEEP_DAYS. It only moves tree objects and the one
# new file (blobless shallow fetch, no checkout), so each run is a few hundred
# KB however big the archive gets. Once a day (the 00:00 to 00:14 UTC run) the
# branch is squashed to one commit so old blobs can be garbage collected.
#
# Usage: archive_scan.sh SCAN.json REMOTE_URL [BRANCH=sat-archive] [KEEP_DAYS=14]
# Test hook: ARCH_NOW="2026-12-22T00:03:00Z" pretends that is the current time.
set -euo pipefail
SRC=$(readlink -f "$1"); REMOTE=$2; BRANCH=${3:-sat-archive}; KEEP=${4:-14}
NOW=${ARCH_NOW:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}

scan=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["scan"])' "$SRC")   # e.g. 2026-12-22T12:22:35Z
path="${scan:0:10}/${scan:11:2}${scan:14:2}.json.gz"

work=$(mktemp -d); trap 'rm -rf "$work"' EXIT; cd "$work"
git init -q; git config user.name "github-actions[bot]"; git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git remote add origin "$REMOTE"
have=0
if git fetch -q --depth 1 --filter=blob:none origin "$BRANCH" 2>/dev/null; then
  have=1; parent=$(git rev-parse FETCH_HEAD); git read-tree FETCH_HEAD
fi
if [ "$have" = 1 ] && git ls-files --error-unmatch "$path" >/dev/null 2>&1; then echo "already archived: $path"; exit 0; fi

blob=$(gzip -9 -n -c "$SRC" | git hash-object -w --stdin)
git update-index --add --cacheinfo "100644,$blob,$path"

cutoff=$(date -u -d "${NOW} -${KEEP} days" +%F)
pruned=0
while IFS= read -r f; do
  d=${f%%/*}
  if [[ "$d" < "$cutoff" ]]; then git update-index --force-remove -- "$f"; pruned=$((pruned+1)); fi
done < <(git ls-files)

tree=$(git write-tree)
hour=${NOW:11:2}; min=${NOW:14:2}
squash=0; if [ "$have" = 1 ] && [ "$hour" = "00" ] && [ "$((10#$min))" -lt 15 ]; then squash=1; fi
msg="Satellite scan archive: $scan (keep ${KEEP} days)"
if [ "$have" = 1 ] && [ "$squash" = 0 ]; then
  commit=$(git commit-tree "$tree" -p "$parent" -m "$msg"); git push -q origin "$commit:refs/heads/$BRANCH"
else
  commit=$(git commit-tree "$tree" -m "$msg (squashed)"); git push -q -f origin "$commit:refs/heads/$BRANCH"
fi
echo "archived $path (pruned $pruned old files, squash=$squash)"
