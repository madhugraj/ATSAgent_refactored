# Reads a `helm template` render of infra/helm/ats-agent on stdin and prints
# one line per Phase 9 Python service that the render runs (its mode is not
# "off"): "<object-name suffix> <secret name>", e.g. "parser-py ats-agent-parser-py".
# A service that is off renders no Deployment, so it prints nothing.
#
# Used by scripts/deploy-helm.sh to decide which service images to build and
# which secrets to check; tested against the real chart render in
# scripts/helm-python-services.test.ts. Reading the render (not values.yaml)
# gives the effective mode and secret after values.yaml, values-prod.yaml and
# every --set are merged by Helm itself.
BEGIN {
  want["parser-py"] = 1; want["matching-ml"] = 1; want["analytics-ml"] = 1
}
function flush() {
  if (kind == "Deployment" && (comp in want)) print comp, (secret == "" ? "-" : secret)
  kind = ""; comp = ""; secret = ""; tokens = 0
}
/^---/ { flush(); next }
/^kind:/ { kind = $2 }
/^ +app\.kubernetes\.io\/component:/ { comp = $2 }
# The container env entry `- name: SERVICE_TOKENS`, then valueFrom →
# secretKeyRef → `name: <secret>`: the first `name:` after it is the secret.
/^ +- name: SERVICE_TOKENS$/ { tokens = 1; next }
tokens && /^ +name:/ { secret = $2; gsub(/"/, "", secret); tokens = 0 }
END { flush() }
