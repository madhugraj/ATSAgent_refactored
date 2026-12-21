/**
 * Helm render tests for the Phase 9 Python services in infra/helm/ats-agent
 * (docs/refactor/phase9c-switchover-plan.md §D): parser-py, matching-ml and
 * analytics-ml, each behind pythonServices.<key>.mode = off | shadow | on, and
 * the gateway deny for /api/internal/*.
 *
 * Local `helm template` only: no cluster, registry or secret is touched.
 * helm comes from $HELM, PATH, or the CI step's /tmp/linux-amd64/helm; failing
 * those, on linux-amd64 the pinned release CI uses is fetched from get.helm.sh
 * and checked against its published sha256. With no helm at all the suite is
 * skipped locally and fails in CI.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHART = join(import.meta.dir, "..", "infra", "helm", "ats-agent");
const HELM_VERSION = "v3.19.0"; // same pin as the CI "Helm chart checks" step
const NS = "render-test-ns";
const DIGEST = `sha256:${"a".repeat(64)}`;
const BASE = ["--set", "image.tag=ci00000", "--set", `bootProof.imageDigest=${DIGEST}`];

type Obj = {
  kind: string;
  metadata: { name: string; namespace?: string; labels?: Record<string, string> };
  spec: any; // eslint-disable-line @typescript-eslint/no-explicit-any
};

async function findHelm(): Promise<string | null> {
  const env = process.env["HELM"];
  if (env && existsSync(env)) return env;
  const onPath = Bun.which("helm");
  if (onPath) return onPath;
  if (existsSync("/tmp/linux-amd64/helm")) return "/tmp/linux-amd64/helm";
  if (process.platform !== "linux" || process.arch !== "x64") return null;
  const name = `helm-${HELM_VERSION}-linux-amd64.tar.gz`;
  try {
    const get = async (path: string) => {
      const r = await fetch(`https://get.helm.sh/${path}`);
      if (!r.ok) throw new Error(`get.helm.sh ${r.status}`);
      return r;
    };
    const tar = await (await get(name)).arrayBuffer();
    const want = (await (await get(`${name}.sha256sum`)).text()).trim().split(/\s+/)[0];
    const h = new Bun.CryptoHasher("sha256");
    h.update(tar);
    if (h.digest("hex") !== want) throw new Error("helm tarball sha256 mismatch");
    const dir = mkdtempSync(join(tmpdir(), "helm-"));
    writeFileSync(join(dir, name), new Uint8Array(tar));
    const x = Bun.spawnSync(["tar", "-xzf", join(dir, name), "-C", dir, "linux-amd64/helm"]);
    if (x.exitCode !== 0) throw new Error("helm tarball did not extract");
    return join(dir, "linux-amd64", "helm");
  } catch (e) {
    console.warn(`helm not available: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

const HELM = await findHelm();
if (!HELM && process.env["CI"])
  throw new Error("helm is required in CI for the chart render tests");

function template(args: string[], ns = NS): { code: number; out: string; err: string } {
  const r = Bun.spawnSync(
    [HELM as string, "template", "ats-agent", CHART, "-n", ns, ...BASE, ...args],
    { stdout: "pipe", stderr: "pipe" },
  );
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

function render(args: string[], ns = NS): Obj[] {
  const r = template(args, ns);
  if (r.code !== 0) throw new Error(`helm template failed: ${r.err}`);
  return r.out
    .split(/^---\s*$/m)
    .map((d) => Bun.YAML.parse(d) as Obj | null)
    .filter((o): o is Obj => !!o && typeof o === "object" && "kind" in o);
}

// values-prod.yaml turns all three on (plan decision 11). The tests below start
// from all three off and set what each needs; one test checks the file as is.
const prodAsIs = ["-f", join(CHART, "values-prod.yaml")];
const prod = [
  ...prodAsIs,
  ...["parser", "matchingMl", "analyticsMl"].flatMap((k) => [
    "--set",
    `pythonServices.${k}.mode=off`,
  ]),
];
const dflt = ["-f", join(CHART, "values.yaml")];

const SERVICES = [
  { key: "parser", name: "parser-py", service: "parser", env: "PARSER" },
  { key: "matchingMl", name: "matching-ml", service: "matching-ml", env: "MATCHING" },
  { key: "analyticsMl", name: "analytics-ml", service: "analytics-ml", env: "ANALYTICS" },
] as const;
const ENV_NAMES = SERVICES.flatMap((s) => [`${s.env}_SHADOW_URL`, `${s.env}_SERVICE_MODE`]);

const find = (objs: Obj[], kind: string, name: string) =>
  objs.find((o) => o.kind === kind && o.metadata.name === name);
const appContainer = (objs: Obj[]) =>
  find(objs, "Deployment", "ats-agent-app")!.spec.template.spec.containers[0];
const appEnv = (objs: Obj[]): Record<string, unknown>[] => appContainer(objs).env;
const envValue = (objs: Obj[], name: string) =>
  appEnv(objs).find((e) => e["name"] === name)?.["value"];
const pyObjects = (objs: Obj[], name: string) =>
  objs.filter((o) => o.metadata.labels?.["app.kubernetes.io/component"] === name);
// The app image's repository, read from the render (so no registry path is
// written here): "<repo>:ci00000" → "<repo>".
const appRepo = (objs: Obj[]) => String(appContainer(objs).image).replace(/:ci00000$/, "");

const allOnArgs = () => SERVICES.flatMap((s) => ["--set", `pythonServices.${s.key}.mode=on`]);

describe.skipIf(!HELM)("chart: Python services (phase 9c §D)", () => {
  for (const [label, values] of [
    ["values.yaml", dflt],
    ["values-prod.yaml, services set off", prod],
  ] as const) {
    test(`${label}: all three off — no objects, no app env`, () => {
      const objs = render([...values]);
      for (const s of SERVICES) expect(pyObjects(objs, s.name)).toHaveLength(0);
      const names = appEnv(objs).map((e) => e["name"]);
      for (const n of ENV_NAMES) expect(names).not.toContain(n);
      // The TypeScript parser worker keeps its own name and objects.
      expect(find(objs, "Deployment", "ats-agent-parser")).toBeDefined();
    });
  }

  for (const s of SERVICES) {
    for (const mode of ["shadow", "on"] as const) {
      test(`${s.key}=${mode}: Deployment + Service + NetworkPolicy, app env MODE=${mode}`, () => {
        const objs = render([...prod, "--set", `pythonServices.${s.key}.mode=${mode}`]);
        const name = `ats-agent-${s.name}`;

        expect(envValue(objs, `${s.env}_SHADOW_URL`)).toBe(`http://${name}.${NS}.svc:8080`);
        expect(envValue(objs, `${s.env}_SERVICE_MODE`)).toBe(mode);
        for (const o of SERVICES.filter((x) => x.key !== s.key)) {
          expect(pyObjects(objs, o.name)).toHaveLength(0);
          expect(envValue(objs, `${o.env}_SHADOW_URL`)).toBeUndefined();
          expect(envValue(objs, `${o.env}_SERVICE_MODE`)).toBeUndefined();
        }

        const kinds = pyObjects(objs, s.name)
          .map((o) => o.kind)
          .sort();
        expect(kinds).toEqual(["Deployment", "NetworkPolicy", "Service"]);

        const svc = find(objs, "Service", name)!;
        expect(svc.spec.type).toBe("ClusterIP");
        expect(svc.spec.ports[0].port).toBe(8080);

        const np = find(objs, "NetworkPolicy", `${name}-isolation`)!;
        expect(np.spec.policyTypes).toEqual(["Ingress", "Egress"]);
        expect(np.spec.egress).toEqual([]);
        expect(np.spec.ingress).toHaveLength(1);
        expect(np.spec.ingress[0].from).toEqual([
          {
            podSelector: {
              matchLabels: {
                "app.kubernetes.io/name": "ats-agent",
                "app.kubernetes.io/instance": "ats-agent",
                "app.kubernetes.io/component": "app",
              },
            },
          },
        ]);
        expect(np.spec.ingress[0].ports).toEqual([{ port: 8080, protocol: "TCP" }]);
        expect(np.spec.podSelector.matchLabels["app.kubernetes.io/component"]).toBe(s.name);

        const dep = find(objs, "Deployment", name)!;
        const pod = dep.spec.template.spec;
        expect(pod.automountServiceAccountToken).toBe(false);
        expect(pod.securityContext.runAsNonRoot).toBe(true);
        const c = pod.containers[0];
        expect(c.image).toBe(`${appRepo(objs)}-${s.service}:ci00000`);
        expect(c.securityContext.readOnlyRootFilesystem).toBe(true);
        expect(c.securityContext.allowPrivilegeEscalation).toBe(false);
        expect(c.readinessProbe.httpGet.path).toBe("/healthz");
        expect(c.livenessProbe.httpGet.path).toBe("/healthz");
        expect(c.resources.requests.cpu).toBeDefined();
        expect(c.resources.requests.memory).toBeDefined();
        expect(c.resources.limits.memory).toBeDefined();
        const env = Object.fromEntries(
          (c.env as { name: string; value?: string; valueFrom?: unknown }[]).map((e) => [
            e.name,
            e,
          ]),
        );
        expect(env["SERVICE_NAME"]?.value).toBe(s.service);
        // Only the parser takes a concurrency cap, sized to its pod (1 CPU / 1Gi).
        expect(env["PARSE_MAX_CONCURRENT"]?.value).toBe(s.key === "parser" ? "1" : undefined);
        expect(env["SERVICE_TOKENS"]?.valueFrom).toEqual({
          secretKeyRef: { name, key: "SERVICE_TOKENS" },
        });
        // The chart only references secrets: none is created for a service.
        expect(
          objs.filter((o) => o.kind === "Secret" && o.metadata.name.includes(s.name)),
        ).toHaveLength(0);
        // Never on the gateway.
        for (const r of objs.filter((o) => o.kind === "HTTPRoute")) {
          expect(JSON.stringify(r.spec)).not.toContain(s.name);
        }
      });
    }
  }

  test("parser concurrency follows pythonServices.parser.maxConcurrentParses", () => {
    const objs = render([
      ...prod,
      "--set",
      "pythonServices.parser.mode=shadow",
      "--set",
      "pythonServices.parser.maxConcurrentParses=3",
    ]);
    const c = find(objs, "Deployment", "ats-agent-parser-py")!.spec.template.spec.containers[0];
    const cap = (c.env as { name: string; value?: string }[]).find(
      (e) => e.name === "PARSE_MAX_CONCURRENT",
    );
    expect(cap?.value).toBe("3");
  });

  test("values-prod.yaml as is: all three on, each with its URL and mode", () => {
    const objs = render([...prodAsIs]);
    for (const s of SERVICES) expect(pyObjects(objs, s.name).length).toBeGreaterThan(0);
    expect(envValue(objs, "PARSER_SERVICE_MODE")).toBe("on");
    expect(envValue(objs, "MATCHING_SERVICE_MODE")).toBe("on");
    expect(envValue(objs, "ANALYTICS_SERVICE_MODE")).toBe("on");
  });

  test("URL follows the release namespace (none hard-coded)", () => {
    const objs = render([...prod, "--set", "pythonServices.matchingMl.mode=shadow"], "other-ns");
    expect(envValue(objs, "MATCHING_SHADOW_URL")).toBe(
      "http://ats-agent-matching-ml.other-ns.svc:8080",
    );
    expect(find(objs, "Deployment", "ats-agent-matching-ml")!.metadata.namespace).toBe("other-ns");
  });

  test("image digest pins repository@sha256; repository, tag and secret overrides", () => {
    const objs = render([
      ...prod,
      "--set",
      "pythonServices.parser.mode=shadow",
      "--set",
      `pythonServices.parser.image.digest=${DIGEST}`,
      "--set",
      "pythonServices.analyticsMl.mode=on",
      "--set",
      "pythonServices.analyticsMl.image.repository=registry.example/analytics",
      "--set",
      "pythonServices.analyticsMl.image.tag=t1",
      "--set",
      "pythonServices.analyticsMl.existingSecret=my-analytics-tokens",
    ]);
    const container = (n: string) => find(objs, "Deployment", n)!.spec.template.spec.containers[0];
    expect(container("ats-agent-parser-py").image).toBe(`${appRepo(objs)}-parser@${DIGEST}`);
    expect(container("ats-agent-analytics-ml").image).toBe("registry.example/analytics:t1");
    const tokens = container("ats-agent-analytics-ml").env.find(
      (e: { name: string }) => e.name === "SERVICE_TOKENS",
    );
    expect(tokens.valueFrom.secretKeyRef.name).toBe("my-analytics-tokens");
  });

  test("bad values fail the render", () => {
    // YAML reads a bare `on` as true: refused rather than guessed.
    expect(template([...prod, "--set", "pythonServices.parser.mode=true"]).code).not.toBe(0);
    expect(template([...prod, "--set", "pythonServices.parser.mode=maybe"]).code).not.toBe(0);
    const badDigest = [
      "--set",
      "pythonServices.parser.mode=shadow",
      "--set",
      "pythonServices.parser.image.digest=abc",
    ];
    expect(template([...prod, ...badDigest]).code).not.toBe(0);
    // The chart owns the contract env names; env.plain may not set them.
    expect(template([...prod, "--set", "env.plain.PARSER_SHADOW_URL=http://x"]).code).not.toBe(0);
    expect(template([...prod, "--set", "env.plain.MATCHING_SERVICE_MODE=on"]).code).not.toBe(0);
    // A bare `off` (boolean false) is read as off.
    const objs = render([...prod, "--set", "pythonServices.parser.mode=false"]);
    expect(pyObjects(objs, "parser-py")).toHaveLength(0);
  });

  test("a service that is not off needs a secret name; off needs none", () => {
    for (const s of SERVICES) {
      const r = template([
        ...prod,
        "--set",
        `pythonServices.${s.key}.mode=shadow`,
        "--set",
        `pythonServices.${s.key}.existingSecret=`,
      ]);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain(`pythonServices.${s.key}.existingSecret is empty`);
      expect(r.err).toContain("SERVICE_TOKENS");
      // Off: the empty name is never read.
      const off = [...prod, "--set", `pythonServices.${s.key}.existingSecret=`];
      expect(template(off).code).toBe(0);
    }
  });

  // scripts/deploy-helm.sh reads the services it builds, and the secrets it
  // checks, from this render through scripts/deploy-helm-python-services.awk.
  test("deploy-helm.sh reads exactly the services that are not off, with their secrets", () => {
    const awk = join(import.meta.dir, "deploy-helm-python-services.awk");
    const read = (args: string[]) => {
      const r = template(args);
      if (r.code !== 0) throw new Error(`helm template failed: ${r.err}`);
      const a = Bun.spawnSync(["awk", "-f", awk], { stdin: Buffer.from(r.out), stdout: "pipe" });
      return a.stdout.toString().trim().split("\n").filter(Boolean).sort();
    };
    expect(read([...prod])).toEqual([]);
    expect(read([...dflt])).toEqual([]);
    expect(read([...prod, ...allOnArgs()])).toEqual([
      "analytics-ml ats-agent-analytics-ml",
      "matching-ml ats-agent-matching-ml",
      "parser-py ats-agent-parser-py",
    ]);
    expect(
      read([
        ...prod,
        "--set",
        "pythonServices.matchingMl.mode=shadow",
        "--set",
        "pythonServices.matchingMl.existingSecret=other-name",
        "--set",
        "pythonServices.parser.mode=false",
      ]),
    ).toEqual(["matching-ml other-name"]);
  });

  const allOn = allOnArgs();
  for (const [label, extra] of [
    ["all off", [] as string[]],
    ["all on", allOn],
  ] as const) {
    test(`gateway refuses /api/internal (${label})`, () => {
      const objs = render([...prod, ...extra]);
      const route = find(objs, "HTTPRoute", "ats-agent")!;
      type Rule = {
        matches?: { path: { type: string; value: string } }[];
        backendRefs?: unknown[];
      };
      const rules = route.spec.rules as Rule[];
      const deny = rules.filter((r) =>
        r.matches?.some((m) => m.path.type === "PathPrefix" && m.path.value === "/api/internal"),
      );
      expect(deny).toHaveLength(1);
      // No backendRefs and no filters: the gateway answers 500 itself; the
      // request never reaches the app.
      expect(Object.keys(deny[0]!)).toEqual(["matches"]);
      // Everything else still reaches the app.
      const rest = rules.find((r) => r.matches?.some((m) => m.path.value === "/"));
      expect(JSON.stringify(rest?.backendRefs)).toContain("ats-agent-app");
    });
  }
});
