#!/usr/bin/env bash
# Build the Capture companion download (atsiq-capture.zip) from apps/extension.
# The zip is gitignored by design; the app serves it from apps/web/public.
#
#   scripts/build-extension-zip.sh [OUT]   default OUT: apps/web/public/atsiq-capture.zip
#
# Used by scripts/deploy.sh (into the packed build context) and by hand. Thin
# wrapper: the one builder is scripts/build-extension-zip.mjs (also run by the
# image build, which has no system `zip`).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
exec bun "$ROOT/scripts/build-extension-zip.mjs" "$@"
