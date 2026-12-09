#!/usr/bin/env bash
# Build the Capture companion download (atsiq-capture.zip) from apps/extension.
# The zip is gitignored by design; the app serves it from apps/web/public.
#
#   scripts/build-extension-zip.sh [OUT]   default OUT: apps/web/public/atsiq-capture.zip
#
# Used by scripts/deploy.sh (into the packed build context) and by hand.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/apps/extension"
OUT="${1:-$ROOT/apps/web/public/atsiq-capture.zip}"
FILES=(manifest.json background.js popup.js popup.html portal-fill.js)
for f in "${FILES[@]}"; do
  [ -f "$SRC/$f" ] || { echo "build-extension-zip: missing $SRC/$f" >&2; exit 1; }
done
case "$OUT" in /*) ;; *) OUT="$PWD/$OUT" ;; esac
mkdir -p "$(dirname "$OUT")"
rm -f "$OUT"
(cd "$SRC" && zip -qX "$OUT" "${FILES[@]}")
echo "built $OUT from apps/extension (${#FILES[@]} files)"
