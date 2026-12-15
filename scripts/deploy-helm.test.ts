/**
 * scripts/deploy-helm.sh cut-over gate (reviewer condition on #91): from the
 * refactor repo the script must NEVER build, push or upgrade production
 * unless --cutover-approved is passed. Default is a dry run that exits 3.
 *
 * Phase 9c: for every Python service whose mode is not off, the script checks
 * the service's secret (key SERVICE_TOKENS) before any build, builds its image
 * with Kaniko beside the app image, and pins it by digest in the upgrade.
 *
 * helm, kubectl, gcloud, curl, date and git (fetch / branch only) are stubbed
 * on PATH and log every call; no cluster, registry or network is touched. The
 * render the script reads its Python services from is a fixture here; the
 * same reading is checked against the real chart in helm-python-services.test.ts.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "deploy-helm.sh");
const dir = mkdtempSync(join(tmpdir(), "deploy-helm-test-"));
const callLog = join(dir, "calls.log");
const kanikoCopy = join(dir, "kaniko.yaml");
const REAL_GIT = Bun.which("git") ?? "/usr/bin/git";
const SHA = Bun.spawnSync(["git", "rev-parse", "--short=7", "HEAD"], { cwd: import.meta.dir })
  .stdout.toString()
  .trim();

function stub(name: string, body: string): void {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/bash\necho "${name} $*" >> "${callLog}"\n${body}\n`);
  chmodSync(p, 0o755);
}

// A digest per image, so the test can tell which one reached which --set.
const DIGESTS = {
  parser: `sha256:${"1".repeat(64)}`,
  "matching-ml": `sha256:${"2".repeat(64)}`,
  "analytics-ml": `sha256:${"3".repeat(64)}`,
  app: `sha256:${"4".repeat(64)}`,
};

stub(
  "gcloud",
  `case "$*" in
  *"get-value account"*) echo madhu.r@yavar.ai;;
  *print-access-token*) echo stub-token;;
  *describe*)
    [ "$STUB_DIGESTS" = 1 ] || exit 1
    for m in $STUB_MISSING; do case "$5" in *-$m:*) exit 1;; esac; done
    case "$5" in
      *-parser:*) echo ${DIGESTS.parser};;
      *-matching-ml:*) echo ${DIGESTS["matching-ml"]};;
      *-analytics-ml:*) echo ${DIGESTS["analytics-ml"]};;
      *) echo ${DIGESTS.app};;
    esac;;
esac`,
);
stub(
  "kubectl",
  // The CNPG operator is reported DOWN unless STUB_CNPG=1: an approved run
  // must stop at that guard. Secrets: STUB_SECRETS have the key,
  // STUB_SECRETS_NOKEY exist without it, any other is missing.
  `case "$*" in
  *get-contexts*) exit 0;;
  *cnpg-controller-manager*) echo "\${STUB_CNPG:-0}";;
  *" get secret "*)
    s=$(echo "$*" | sed 's/.* get secret \\([^ ]*\\).*/\\1/')
    for x in $STUB_SECRETS; do [ "$x" = "$s" ] && { echo yes; exit 0; }; done
    for x in $STUB_SECRETS_NOKEY; do [ "$x" = "$s" ] && exit 0; done
    echo "Error from server (NotFound): secrets \\"$s\\" not found" >&2; exit 1;;
  *" apply -f "*) cp "\${@: -1}" "${kanikoCopy}";;
esac`,
);
stub(
  "helm",
  `case "$*" in
  *" status "*) exit 0;;
  *history*) echo '[{"revision":91}]';;
  *"get values"*) echo '{"image":{"tag":"9367bd3"}}';;
  *"get manifest"*) echo 'image: old';;
  *template*) if [ -n "$STUB_RENDER" ]; then cat "$STUB_RENDER"; else echo 'image: new'; fi;;
esac`,
);
stub("curl", "exit 0");
// Inside the working-hours window (a weekday, 10:00), for the approved path.
stub("date", `case "$1" in +%u) echo 3;; +%H) echo 10;; *) exec /bin/date "$@";; esac`);
// No network: fetch is a no-op and the commit counts as pushed.
stub(
  "git",
  `case "$1" in fetch) exit 0;; branch) echo "  origin/stub"; exit 0;; esac
exec "${REAL_GIT}" "$@"`,
);

/** A render shaped like the chart's (templates/python-services.yaml). */
function render(services: { name: string; secret: string }[]): string {
  const docs = [
    `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ats-agent-app
  labels:
    app.kubernetes.io/component: app
spec:
  template:
    spec:
      containers:
        - name: app
          env:
            - name: PARSER_TOKEN
              valueFrom:
                secretKeyRef:
                  name: ats-agent-parser
                  key: PARSER_TOKEN`,
  ];
  for (const s of services) {
    docs.push(`# Source: ats-agent/templates/python-services.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ats-agent-${s.name}
  labels:
    app.kubernetes.io/component: ${s.name}
spec:
  template:
    spec:
      containers:
        - name: ${s.name}
          env:
            - { name: PORT, value: "8080" }
            - name: SERVICE_TOKENS
              valueFrom:
                secretKeyRef:
                  name: ${s.secret}
                  key: SERVICE_TOKENS`);
    docs.push(`apiVersion: v1
kind: Service
metadata:
  name: ats-agent-${s.name}
  labels:
    app.kubernetes.io/component: ${s.name}`);
  }
  const p = join(dir, `render-${services.map((s) => s.name).join("+") || "off"}.yaml`);
  writeFileSync(p, `---\n${docs.join("\n---\n")}\n`);
  return p;
}

const PARSER = { name: "parser-py", secret: "ats-agent-parser-py" };
const MATCHING = { name: "matching-ml", secret: "ats-agent-matching-ml" };
const ANALYTICS = { name: "analytics-ml", secret: "ats-agent-analytics-ml" };
const ALL_SECRETS = `${PARSER.secret} ${MATCHING.secret} ${ANALYTICS.secret}`;
const REAL = ["--cutover-approved", "--migrations", "applied", "--yes"];

function run(args: string[], env: Record<string, string> = {}) {
  writeFileSync(callLog, "");
  rmSync(kanikoCopy, { force: true });
  const res = Bun.spawnSync(["bash", SCRIPT, ...args], {
    env: { ...process.env, PATH: `${dir}:${process.env["PATH"]}`, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: res.exitCode,
    out: res.stdout.toString() + res.stderr.toString(),
    calls: readFileSync(callLog, "utf8"),
    kaniko: existsSync(kanikoCopy) ? readFileSync(kanikoCopy, "utf8") : "",
  };
}
const line = (calls: string, re: RegExp) => calls.split("\n").find((l) => re.test(l)) ?? "";

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("deploy-helm.sh cut-over gate", () => {
  test("without --cutover-approved: dry run, exits non-zero, never builds/pushes/upgrades", () => {
    const r = run([]);
    expect(r.code).toBe(3);
    expect(r.out).toContain("DRY RUN");
    expect(r.out).toContain("product owner");
    expect(r.calls).not.toMatch(/helm .*\bupgrade\b/);
    expect(r.calls).not.toMatch(/helm .*\brollback\b/);
    expect(r.calls).not.toMatch(/kubectl .*\b(apply|create|delete|patch|scale)\b/);
    expect(r.calls).not.toContain("print-access-token");
    expect(r.calls).toContain("template"); // it did render the diff
  });

  test("--yes and --skip-build do not turn a dry run into a deploy", () => {
    const r = run(["--yes", "--skip-build", "--migrations", "none"]);
    expect(r.code).toBe(3);
    expect(r.calls).not.toMatch(/helm .*\bupgrade\b/);
  });

  test("--cutover-approved switches to the real path, whose guards still apply", () => {
    // The stubbed CNPG operator is down, so the approved run must stop there:
    // non-zero, and still no upgrade.
    const r = run(["--cutover-approved", "--migrations", "none", "--yes"]);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("REAL DEPLOY");
    expect(r.out).toContain("CNPG operator");
    expect(r.calls).not.toMatch(/helm .*\bupgrade\b/);
  });

  test("unknown arguments are rejected", () => {
    expect(run(["--force"]).code).toBe(2);
  });
});

describe("deploy-helm.sh Python services (phase 9c)", () => {
  test("all off: no secret read, no service image, no pythonServices --set", () => {
    const r = run([], { STUB_RENDER: render([]) });
    expect(r.code).toBe(3);
    expect(r.out).toContain("Python services: all off");
    expect(r.calls).not.toContain("get secret");
    expect(r.calls).not.toContain("pythonServices.");
    expect(r.calls).not.toMatch(/describe \S+-(parser|matching-ml|analytics-ml):/);
  });

  test("dry run, parser in shadow: checks its secret read-only, placeholder digest, builds nothing", () => {
    const r = run([], { STUB_RENDER: render([PARSER]), STUB_SECRETS: ALL_SECRETS });
    expect(r.code).toBe(3);
    expect(r.calls).toMatch(/kubectl .* get secret ats-agent-parser-py -o go-template=/);
    // Only the key's presence is read, never the value.
    expect(r.calls).not.toMatch(/get secret .* -o (json|yaml)/);
    expect(r.calls).not.toMatch(/get secret ats-agent-(matching|analytics)-ml/);
    expect(r.calls).not.toMatch(/kubectl .*\b(apply|create|delete|patch|scale)\b/);
    expect(r.calls).not.toContain("print-access-token");
    const diff = line(r.calls, /helm .*template.*pythonServices/);
    expect(diff).toMatch(/pythonServices\.parser\.image\.repository=\S+-parser /);
    expect(diff).toMatch(/pythonServices\.parser\.image\.digest=sha256:[0-9a-f]{64}/);
    expect(diff).not.toMatch(/matchingMl|analyticsMl/);
  });

  test("a service that is not off with a missing secret fails, naming the secret and key", () => {
    const r = run([], { STUB_RENDER: render([PARSER, MATCHING]), STUB_SECRETS: PARSER.secret });
    expect(r.code).toBe(1);
    expect(r.out).toContain("ats-agent-matching-ml");
    expect(r.out).toContain("SERVICE_TOKENS");
    expect(r.calls).not.toContain("pythonServices.");
  });

  test("a secret without the SERVICE_TOKENS key fails", () => {
    const r = run([], {
      STUB_RENDER: render([ANALYTICS]),
      STUB_SECRETS_NOKEY: ANALYTICS.secret,
    });
    expect(r.code).toBe(1);
    expect(r.out).toContain("ats-agent-analytics-ml");
    expect(r.out).toContain("no non-empty key SERVICE_TOKENS");
  });

  const realEnv = { STUB_CNPG: "1", STUB_DIGESTS: "1", STUB_SECRETS: ALL_SECRETS };

  test("real deploy: builds the services that are not off beside the app, pins each by digest", () => {
    const r = run(REAL, { ...realEnv, STUB_RENDER: render([PARSER, ANALYTICS]) });
    expect(r.out).toContain("REAL DEPLOY");
    expect(r.code).toBe(0);

    // Secrets are checked before anything is built.
    const calls = r.calls.split("\n");
    const secretAt = calls.findIndex((l) => l.includes("get secret ats-agent-analytics-ml"));
    const tokenAt = calls.findIndex((l) => l.includes("print-access-token"));
    expect(secretAt).toBeGreaterThan(-1);
    expect(tokenAt).toBeGreaterThan(secretAt);

    // One Kaniko init container per service, from its own directory, same SHA.
    for (const svc of ["parser", "analytics-ml"]) {
      expect(r.kaniko).toContain(`"--context-sub-path=services/${svc}"`);
      expect(r.kaniko).toMatch(new RegExp(`--destination=\\S+-${svc}:${SHA}"`));
    }
    expect(r.kaniko).toContain('"--dockerfile=Dockerfile"');
    expect(r.kaniko).not.toContain("matching-ml");
    expect(r.kaniko).toMatch(/--context=git:\/\/\S+#[0-9a-f]{40}", "--context-sub-path/);
    // The service images build as init containers; the app image stays the container.
    expect(r.kaniko.indexOf("parser-py-image")).toBeLessThan(r.kaniko.indexOf("containers:\n"));
    expect(r.kaniko).toContain("name: app-image");

    const upgrade = line(r.calls, /helm .*\bupgrade\b/);
    expect(upgrade).toContain("--atomic");
    expect(upgrade).toMatch(/pythonServices\.parser\.image\.repository=\S+-parser /);
    expect(upgrade).toContain(`pythonServices.parser.image.digest=${DIGESTS.parser}`);
    expect(upgrade).toMatch(/pythonServices\.analyticsMl\.image\.repository=\S+-analytics-ml /);
    expect(upgrade).toContain(`pythonServices.analyticsMl.image.digest=${DIGESTS["analytics-ml"]}`);
    expect(upgrade).not.toContain("matchingMl");
    expect(upgrade).toContain(`bootProof.imageDigest=${DIGESTS.app}`);
  });

  test("real deploy, all off: the Kaniko Job is the app's alone", () => {
    const r = run(REAL, { ...realEnv, STUB_RENDER: render([]) });
    expect(r.code).toBe(0);
    expect(r.kaniko).toContain("name: app-image");
    expect(r.kaniko).not.toContain("context-sub-path");
    expect(line(r.calls, /helm .*\bupgrade\b/)).not.toContain("pythonServices.");
  });

  test("real deploy with --skip-build: no build, existing service images pinned", () => {
    const r = run([...REAL, "--skip-build"], { ...realEnv, STUB_RENDER: render([MATCHING]) });
    expect(r.code).toBe(0);
    expect(r.calls).not.toContain("print-access-token");
    expect(r.calls).not.toMatch(/kubectl .* apply /);
    expect(line(r.calls, /helm .*\bupgrade\b/)).toContain(
      `pythonServices.matchingMl.image.digest=${DIGESTS["matching-ml"]}`,
    );
  });

  test("real deploy with --skip-build and a service image missing: fails before the upgrade", () => {
    const r = run([...REAL, "--skip-build"], {
      ...realEnv,
      STUB_RENDER: render([PARSER]),
      STUB_MISSING: "parser",
    });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/cannot resolve the digest of \S+-parser:/);
    expect(r.calls).not.toMatch(/helm .*\bupgrade\b/);
  });

  test("real deploy with a missing secret stops before any build", () => {
    const r = run(REAL, { ...realEnv, STUB_SECRETS: "", STUB_RENDER: render([PARSER]) });
    expect(r.code).toBe(1);
    expect(r.out).toContain("ats-agent-parser-py");
    expect(r.calls).not.toContain("print-access-token");
    expect(r.calls).not.toMatch(/kubectl .*\b(apply|create)\b/);
    expect(r.calls).not.toMatch(/helm .*\bupgrade\b/);
  });
});
