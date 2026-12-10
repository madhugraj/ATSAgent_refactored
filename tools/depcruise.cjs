/**
 * dependency-cruiser rules from boundary-map §5. Phase 1 baseline: everything
 * still lives in apps/web (no @ats/* packages exist yet), so the @ats/* rules
 * are vacuous but armed. Each package's PR set flips its rules to error
 * (plan, standard recipe step 5) — until then everything is warn.
 *
 * Layer order (§4): config std observability security storage db
 *   → auth audit platform-http ai kernel
 *   → org legal comms integrations desk-core
 *   → requisitions candidates pipeline matching interviews offers onboarding distribution
 *   → agents desk voice analytics workspace → apps.
 */
const L0 = [
  "@ats/config",
  "@ats/std",
  "@ats/observability",
  "@ats/security",
  "@ats/storage",
  "@ats/db",
  "@ats/audit", // ruling 25: imports only @ats/db; observability may audit directly
];
const L1 = ["@ats/auth", "@ats/platform-http", "@ats/ai", "@ats/kernel"];
const L2 = [
  "@ats/org",
  "@ats/legal",
  "@ats/comms",
  "@ats/integrations",
  "@ats/desk-core",
  "@ats/knowledge", // ruling 33: shared vocabulary (thesaurus + concept index)
];
const L3 = [
  "@ats/requisitions",
  "@ats/candidates",
  "@ats/pipeline",
  "@ats/matching",
  "@ats/interviews",
  "@ats/offers",
  "@ats/onboarding",
  "@ats/distribution",
];
const L4 = ["@ats/agents", "@ats/desk", "@ats/voice", "@ats/analytics", "@ats/workspace"];
const LAYERS = [...L0, ...L1, ...L2, ...L3, ...L4];
/** §4 L3 chain: left may be imported by right (index order). */
const L3_ORDER = [
  "requisitions",
  "candidates",
  "pipeline",
  "matching",
  "interviews",
  "offers",
  "onboarding",
];
// depcruise runs from apps/web (its tsconfig lives there), so app files show
// as "src/…" and package files as "../../packages/…". PKG / APP match both
// that and a repo-root run (ruling 20: every rule must see the moved code).
const PKG = "^(\\.\\./\\.\\./)?packages/";
const APP = "^(\\.\\./\\.\\./)?(apps/web/)?src/";
const bare = (list) => list.map((p) => p.replace("@ats/", ""));
const pkgs = (list) => `${PKG}(${bare(list).join("|")})/`;
const BY_LAYER = [L0, L1, L2, L3, L4];

module.exports = {
  forbidden: [
    // §5.1/§2 layer rule: a package imports only its own layer or lower, and
    // never the app. One rule per layer (depcruise rules are static).
    ...BY_LAYER.slice(0, -1).map((layer, i) => ({
      name: `layers-no-upward-imports-L${i}`,
      comment: `An L${i} package may import only L0..L${i} (map §5.1).`,
      severity: "warn",
      from: { path: pkgs(layer), pathNot: "\\.test\\." },
      to: { path: pkgs(BY_LAYER.slice(i + 1).flat()) },
    })),
    {
      name: "packages-never-import-the-app",
      comment: "Packages never import apps/web (map §5.1; SHIM(upward) is the ratcheted interim).",
      severity: "warn",
      from: { path: PKG, pathNot: "\\.test\\." },
      to: { path: APP },
    },
    // §5.2 L3 order: inside the §4 chain a package imports only those to its
    // left (requisitions ← candidates ← pipeline ← …).
    ...L3_ORDER.slice(0, -1).map((name, i) => ({
      name: `l3-chain-order-${name}`,
      comment: "Inside L3 only the §4 order edges exist (map §5.2).",
      severity: "warn",
      from: { path: `${PKG}${name}/`, pathNot: "\\.test\\." },
      to: { path: `${PKG}(${L3_ORDER.slice(i + 1).join("|")})/` },
    })),
    // §5.3 /shared stays browser-safe: no /server imports, no node builtins,
    // no React (split into simple rules so the schema stays happy).
    {
      name: "shared-stays-out-of-server",
      severity: "warn",
      from: { path: `${PKG}[^/]+/(src/)?shared/` },
      to: { path: `${PKG}[^/]+/(src/)?server/` },
    },
    {
      name: "shared-no-node-builtins",
      severity: "warn",
      from: { path: `${PKG}[^/]+/(src/)?shared/` },
      to: { dependencyTypes: ["core"] },
    },
    {
      name: "shared-no-react",
      severity: "warn",
      from: { path: `${PKG}[^/]+/(src/)?shared/` },
      to: { path: "node_modules/(react|react-dom|react/jsx-runtime)" },
    },
    // §5.4 domain packages are React-free (ui, comms email templates and apps
    // /web excepted).
    {
      name: "domains-are-react-free",
      severity: "warn",
      from: {
        path: pkgs([...L1, ...L2, ...L3, ...L4]),
        pathNot: `${PKG}comms/src.*(email-templates|ui)/`,
      },
      to: { path: "node_modules/(react|react-dom|react/jsx-runtime)" },
    },
    // §5.8 web UI (outside server-fns/ and routes/api/) imports only /shared,
    // ui and server-function files.
    {
      name: "web-ui-imports-shared-only",
      severity: "warn",
      from: {
        path: `${APP}(routes|components|features|app|hooks)/`,
        pathNot: `${APP}routes/api/`,
      },
      to: { path: `${PKG}[^/]+/(src/)?server/` },
    },
    // §5.9 no cycles.
    {
      name: "no-cycles",
      severity: "warn",
      from: {},
      to: { circular: true },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    // Resolve @ats/* through their package.json "exports" (workspace links in
    // node_modules point at packages/*); without this every package edge is
    // unresolved and invisible to every rule, cycles included (ruling 20).
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default"],
      extensions: [".ts", ".tsx", ".js", ".mjs", ".cjs", ".json"],
    },
    // Resolved from apps/web, where depcruise runs.
    tsConfig: { fileName: "tsconfig.json" },
    reporterOptions: { text: { highlightFocused: true } },
  },
};
