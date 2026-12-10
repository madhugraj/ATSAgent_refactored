/**
 * Image boot proof (Phase 8 prep). Runs INSIDE the built runtime image
 * (node:22-slim + /app/.output, no node_modules, no Docker needed): starts
 * each of the three entrypoints the image ships, with throwaway env and no
 * reachable database, and requires each to come up.
 *
 *   web server     node .output/server/index.mjs         "Listening on" + GET / answers
 *   parser worker  node .output/parser-worker/index.mjs  "parser worker listening" + GET /healthz 200
 *   voice worker   node .output/voice-worker/index.mjs   "voice_worker.started"
 *
 * Plain Node, no imports beyond node: builtins — it is shipped to the pod as
 * `node -e` source by scripts/image-boot-proof.sh, so nothing is added to the
 * image. APP_ROOT (default /app) locates .output; exit 0 only if all three boot.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

const ROOT = process.env.APP_ROOT || "/app";
const BOOT_MS = Number(process.env.BOOT_PROOF_TIMEOUT_MS || 30000);
const rand = () => randomBytes(24).toString("hex");
const NO_DB = "postgres://127.0.0.1:1/none";

const targets = [
  {
    name: "web-server",
    entry: ".output/server/index.mjs",
    port: 39301,
    ready: /Listening on/,
    probe: "/",
    env: { DATABASE_URL: NO_DB, SESSION_SECRET: rand(), NODE_ENV: "production", HOST: "127.0.0.1" },
  },
  {
    name: "parser-worker",
    entry: ".output/parser-worker/index.mjs",
    port: 39302,
    ready: /parser worker listening/,
    probe: "/healthz",
    probeStatus: 200,
    env: { PARSER_TOKEN: rand() },
  },
  {
    name: "voice-worker",
    entry: ".output/voice-worker/index.mjs",
    ready: /voice_worker\.started/,
    env: {
      DATABASE_URL: NO_DB,
      SESSION_SECRET: rand(),
      SIP_SERVER: "127.0.0.1",
      SIP_PORT: "5060",
      SIP_USER: "boot-proof",
      SIP_PASSWORD: rand(),
      SIP_DOMAIN: "boot-proof.invalid",
    },
  },
];

const FATAL = /ERR_MODULE_NOT_FOUND|ERR_PACKAGE_IMPORT_NOT_DEFINED|Cannot find (package|module)/;

function bootOne(t) {
  return new Promise((resolve) => {
    // Minimal env: PATH only, plus the throwaway values — never the caller's.
    const env = { PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin", ...t.env };
    if (t.port) env.PORT = String(t.port);
    const child = spawn(process.execPath, [join(ROOT, t.entry)], { cwd: ROOT, env });
    let out = "";
    let done = false;
    const finish = (ok, why) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      resolve({ name: t.name, ok, why, tail: ok ? "" : out.slice(-2000) });
    };
    const timer = setTimeout(() => finish(false, `no ready line within ${BOOT_MS} ms`), BOOT_MS);
    const onData = async (buf) => {
      out += buf.toString();
      if (FATAL.test(out)) return finish(false, "missing module (bundle needs node_modules)");
      if (!t.ready.test(out) || done) return;
      if (!t.probe) return finish(true, "ready line seen");
      try {
        const res = await fetch(`http://127.0.0.1:${t.port}${t.probe}`, {
          signal: AbortSignal.timeout(10000),
        });
        if (t.probeStatus && res.status !== t.probeStatus)
          return finish(false, `GET ${t.probe} → ${res.status}, want ${t.probeStatus}`);
        // Web: any HTTP answer proves the server is serving; with no database
        // reachable a page may legitimately 5xx, but the process must answer.
        finish(true, `ready line seen; GET ${t.probe} → ${res.status}`);
      } catch (e) {
        finish(false, `GET ${t.probe} failed: ${e instanceof Error ? e.name : "error"}`);
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code) => finish(false, `exited early (code ${code})`));
  });
}

const results = await Promise.all(targets.map(bootOne));
let failed = 0;
for (const r of results) {
  console.log(`${r.ok ? "BOOT-OK  " : "BOOT-FAIL"} ${r.name}: ${r.why}`);
  if (!r.ok) {
    failed++;
    console.log(r.tail.replace(/^/gm, "    | "));
  }
}
console.log(failed ? `image boot proof FAILED (${failed}/3)` : "image boot proof passed (3/3)");
process.exit(failed ? 1 : 0);
