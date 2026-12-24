#!/usr/bin/env bash
# The production image copies only .output (no node_modules) and runs
# `node .output/voice-worker/index.mjs` and `node .output/parser-worker/index.mjs`.
# Prove both bundles boot on their own: copy each into an empty directory, start
# it with throwaway env, and require its startup line. Run after `bun run build`.
#
# The web bundle gets the same treatment plus two static checks:
#  - apps/web/src/boot.ts is imported for side effects only, and the app's
#    package.json keeps everything else tree-shakable — if the boot exception
#    (`"sideEffects": ["./src/boot.ts"]`) is ever dropped, rolldown silently
#    removes the kernel/alert-mailer/SLO registrations from the build. Grep the
#    built bundle for a boot-only literal ("slo-alert:") to fail loudly.
#  - the kernel/ai/observability load-once guards (map §5 rule 10) must exist
#    exactly once per bundle — a second copy would throw at boot (false split).
set -u
# CI only: this boots the bundles and listens on ports (parser PORT=0, web on
# a fixed CI port). Developer machines keep strict port rules, so refuse.
if [ "${CI:-}" != "true" ]; then
  echo "worker-boot-smoke.sh runs in CI only (CI=true); it starts listeners. Skipped locally." >&2
  exit 2
fi
fail=0
LOGS=$(mktemp -d)

# Every app-side kernel port/effect must have RUN in the built bundle: boot.ts
# and the voice worker print "boot.wired <names>" (apps/web/src/boot-wired.ts).
# A bare `import "./x"` of a sideEffects:false module is tree-shaken out of the
# production build while dev and source tests stay green.
expect_wired() { # name, wanted names...
  local name=$1; shift
  local line
  line=$(grep -o "boot.wired [a-z0-9,-]*" "$LOGS/$name.log" | head -1)
  for w in "$@"; do
    case ",${line#boot.wired }," in
      *",$w,"*) ;;
      *) echo "::error::$name built bundle did not wire '$w' (got: ${line:-no boot.wired line})"; fail=1 ;;
    esac
  done
  [ $fail = 0 ] && echo "ok: $name wired $*"
}
WIRED_COMMON="candidate-identity-effects pipeline-ports desk-roles-port labour-rules-port matching-ports ai-core-port parse-shadow-hook scheduling-call-port"
rand() { head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'; }

# exactly-once grep: pattern must occur N times in file (or dir tree)
expect_count() { # want, pattern, path...
  local want=$1 pattern=$2; shift 2
  local got
  got=$(grep -rho "$pattern" "$@" 2>/dev/null | wc -l | tr -d ' ')
  if [ "$got" != "$want" ]; then
    echo "::error::expected $want occurrence(s) of '$pattern', found $got in $*"; fail=1
  else
    echo "ok: '$pattern' x$want"
  fi
}

boot() { # name, output-dir, expected line, env...
  local name=$1 out=$2 want=$3; shift 3
  local dir log
  dir=$(mktemp -d)
  log="$dir/boot.log"
  cp -R "$out/." "$dir/"
  (cd "$dir" && env "$@" node -e \
    "setTimeout(()=>process.exit(0),8000);import('./index.mjs').catch(e=>{console.error(e);process.exit(1)})" \
    >"$log" 2>&1)
  if grep -qE "ERR_MODULE_NOT_FOUND|ERR_PACKAGE_IMPORT_NOT_DEFINED|Cannot find (package|module)" "$log" \
    || ! grep -q "$want" "$log"; then
    echo "::error::$name did not boot without node_modules"; cat "$log"; fail=1
  else
    echo "$name boots without node_modules"
  fi
  cp "$log" "$LOGS/$name.log"
  rm -rf "$dir"
}

boot voice-worker apps/web/.output/voice-worker "voice_worker.started" \
  DATABASE_URL=postgres://127.0.0.1:1/none SESSION_SECRET="$(rand)" \
  SIP_SERVER=127.0.0.1 SIP_PORT=5060 SIP_USER=smoke SIP_PASSWORD="$(rand)" SIP_DOMAIN=smoke.invalid
expect_wired voice-worker $WIRED_COMMON
# @ats/db load-once guard (ruling 40: the RLS org scope is one AsyncLocalStorage).
expect_count 1 "__atsPackageInstances?.\\[\"db\"\\]" apps/web/.output/voice-worker
boot parser-worker apps/web/.output/parser-worker "parser worker listening" PARSER_TOKEN="$(rand)" PORT=0
# The sandboxed parser never touches the database: no @ats/db copy at all.
expect_count 0 "__atsPackageInstances?.\\[\"db\"\\]" apps/web/.output/parser-worker

# Web: boot.ts compiled in + one load-once guard per platform package, then boot.
if [ ! -f apps/web/.output/server/index.mjs ]; then
  echo "::error::apps/web/.output/server missing — run bun run build first"; fail=1
else
  expect_count 1 "slo-alert:" apps/web/.output/server/_ssr
  for pkg in kernel ai observability db; do
    expect_count 1 "__atsPackageInstances?.\\[\"$pkg\"\\]" apps/web/.output/server/_ssr apps/web/.output/server/_chunks apps/web/.output/server/_libs apps/web/.output/server/*.mjs
  done
  boot web-server apps/web/.output/server "Listening on" \
    DATABASE_URL=postgres://127.0.0.1:1/none SESSION_SECRET="$(rand)" PORT=0
  # The server loads its SSR entry (and with it boot.ts) on the FIRST request,
  # so start the built bundle on a CI-only port, send one request, and read
  # the boot.wired line from that run.
  wdir=$(mktemp -d)
  cp -R apps/web/.output/server/. "$wdir/"
  WEB_SMOKE_PORT=${WEB_SMOKE_PORT:-39187}
  (cd "$wdir" && exec env DATABASE_URL=postgres://127.0.0.1:1/none SESSION_SECRET="$(rand)" \
    PORT=$WEB_SMOKE_PORT HOST=127.0.0.1 node index.mjs >"$LOGS/web-server.log" 2>&1) &
  wpid=$!
  # Each phase waits up to 30s and fails loudly; a refused first request
  # (server not listening yet) used to skip boot silently (flake, 3 hits).
  web_fail() { echo "::error::web-server smoke: $1"; tail -n 50 "$LOGS/web-server.log"; fail=1; }
  wok=0
  for _ in $(seq 1 120); do grep -q "Listening on" "$LOGS/web-server.log" && { wok=1; break; }; sleep 0.25; done
  [ "$wok" = 1 ] || web_fail "no 'Listening on' within 30s"
  if [ "$wok" = 1 ]; then
    wok=0
    for _ in $(seq 1 60); do
      code=$(curl -s -o /dev/null -m 10 -w '%{http_code}' "http://127.0.0.1:$WEB_SMOKE_PORT/" || true)
      [ -n "$code" ] && [ "$code" != 000 ] && { wok=1; break; }
      sleep 0.5
    done
    [ "$wok" = 1 ] || web_fail "no HTTP response on 127.0.0.1:$WEB_SMOKE_PORT within 30s"
  fi
  if [ "$wok" = 1 ]; then
    wok=0
    for _ in $(seq 1 120); do grep -q "boot.wired" "$LOGS/web-server.log" && { wok=1; break; }; sleep 0.25; done
    [ "$wok" = 1 ] || web_fail "no boot.wired line within 30s of the first response"
  fi
  kill "$wpid" 2>/dev/null; wait "$wpid" 2>/dev/null
  rm -rf "$wdir"
  expect_wired web-server $WIRED_COMMON screening-grade-prompt-port m365-mailbox-connect
fi
rm -rf "$LOGS"
exit $fail
