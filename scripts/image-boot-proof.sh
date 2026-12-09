#!/usr/bin/env bash
# Prove the three entrypoints boot INSIDE a built runtime image — the image
# deploy.sh pushes from the builder pod (crane, no local Docker).
#
#   scripts/image-boot-proof.sh IMAGE [NAMESPACE]   run in a throwaway pod of IMAGE
#   scripts/image-boot-proof.sh --local DIR         DIR contains .output (dev check)
#
# The proof itself is scripts/image-boot-proof.mjs (plain Node). It is shipped
# to the pod base64-encoded in an env var and run with the image's own node,
# so nothing is added to the image. The pod gets no secrets, no service
# account token, throwaway env only and an unreachable DATABASE_URL; it is
# deleted afterwards. Exit 0 only if web server, parser worker and voice
# worker all boot.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
PROOF="$HERE/image-boot-proof.mjs"

if [ "${1:-}" = "--local" ]; then
  DIR="${2:?usage: --local DIR (containing .output)}"
  [ -f "$DIR/.output/server/index.mjs" ] || { echo "no $DIR/.output/server/index.mjs" >&2; exit 2; }
  # Copy so no node_modules up the tree can mask a missing bundle import.
  TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
  cp -R "$DIR/.output" "$TMP/"
  APP_ROOT="$TMP" node "$PROOF"
  exit $?
fi

IMAGE="${1:?usage: image-boot-proof.sh IMAGE [NAMESPACE] | --local DIR}"
NS="${2:-atsiq}"
POD="atsiq-boot-proof-$(date +%s)"
SRC=$(base64 < "$PROOF" | tr -d '\n')
trap 'kubectl -n "$NS" delete pod "$POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true' EXIT

OVERRIDES=$(cat <<JSON
{"spec":{"automountServiceAccountToken":false,"restartPolicy":"Never","containers":[{
  "name":"boot-proof","image":"$IMAGE",
  "command":["sh","-c","echo \"\$PROOF_SRC\" | base64 -d > /tmp/boot-proof.mjs && exec node /tmp/boot-proof.mjs"],
  "env":[{"name":"PROOF_SRC","value":"$SRC"},{"name":"APP_ROOT","value":"/app"}],
  "resources":{"requests":{"cpu":"500m","memory":"1Gi"},"limits":{"memory":"2Gi"}}}]}}
JSON
)
kubectl -n "$NS" run "$POD" --image="$IMAGE" --restart=Never --overrides="$OVERRIDES" >/dev/null
# Wait for the pod to finish (Succeeded or Failed), up to 5 minutes.
phase=""
for _ in $(seq 1 100); do
  phase=$(kubectl -n "$NS" get pod "$POD" -o jsonpath='{.status.phase}' 2>/dev/null || true)
  case "$phase" in Succeeded|Failed) break ;; esac
  sleep 3
done
kubectl -n "$NS" logs "$POD" 2>/dev/null || true
[ "$phase" = "Succeeded" ] || { echo "image boot proof: pod phase '${phase:-unknown}' for $IMAGE" >&2; exit 1; }
