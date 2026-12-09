// Packs the browser companion (apps/extension) into apps/web/public/atsiq-capture.zip,
// the download on Integrations. The one zip builder: the image build runs it
// (no system `zip` in oven/bun) and scripts/build-extension-zip.sh wraps it.
//   bun scripts/build-extension-zip.mjs [OUT]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { zipSync } from "fflate";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(ROOT, "apps", "extension");
const OUT = resolve(process.argv[2] ?? join(ROOT, "apps", "web", "public", "atsiq-capture.zip"));
const FILES = ["manifest.json", "background.js", "popup.js", "popup.html", "portal-fill.js"];
const zip = zipSync(Object.fromEntries(FILES.map((f) => [f, readFileSync(join(SRC, f))])));
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, zip);
console.log(`built ${OUT} from apps/extension (${FILES.length} files, ${zip.length} bytes)`);
