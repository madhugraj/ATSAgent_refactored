/**
 * scripts/deploy-helm.sh cut-over gate (reviewer condition on #91): from the
 * refactor repo the script must NEVER build, push or upgrade production
 * unless --cutover-approved is passed. Default is a dry run that exits 3.
 *
 * helm, kubectl, gcloud and curl are stubbed on PATH and log every call; no
 * cluster, registry or network is touched.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "deploy-helm.sh");
const dir = mkdtempSync(join(tmpdir(), "deploy-helm-test-"));
const callLog = join(dir, "calls.log");

function stub(name: string, body: string): void {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/bash\necho "${name} $*" >> "${callLog}"\n${body}\n`);
  chmodSync(p, 0o755);
}

stub(
  "gcloud",
  `case "$*" in *"get-value account"*) echo madhu.r@yavar.ai;; *describe*) exit 1;; esac`,
);
stub(
  "kubectl",
  // cnpg operator reported DOWN: an approved run must stop at that guard.
  `case "$*" in *get-contexts*) exit 0;; *cnpg-controller-manager*) echo 0;; esac`,
);
stub(
  "helm",
  `case "$*" in
  *" status "*) exit 0;;
  *history*) echo '[{"revision":91}]';;
  *"get values"*) echo '{"image":{"tag":"9367bd3"}}';;
  *"get manifest"*) echo 'image: old';;
  *template*) echo 'image: new';;
esac`,
);
stub("curl", "exit 0");

function run(args: string[]) {
  writeFileSync(callLog, "");
  const res = Bun.spawnSync(["bash", SCRIPT, ...args], {
    env: { ...process.env, PATH: `${dir}:${process.env["PATH"]}` },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: res.exitCode,
    out: res.stdout.toString() + res.stderr.toString(),
    calls: readFileSync(callLog, "utf8"),
  };
}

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
