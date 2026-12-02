// Copies the ffmpeg.wasm files the extension needs into extension/vendor/ffmpeg/.
//   cd tools/ffmpeg-vendor && npm install && node copy.mjs
import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const nm = join(here, "node_modules", "@ffmpeg");
const dest = join(here, "..", "..", "extension", "vendor", "ffmpeg");
mkdirSync(dest, { recursive: true });

const copied = [];
// the JS API (module worker + its imports)
for (const f of readdirSync(join(nm, "ffmpeg", "dist", "esm"))) {
  if (f.endsWith(".js") || f.endsWith(".mjs")) { copyFileSync(join(nm, "ffmpeg", "dist", "esm", f), join(dest, f)); copied.push(f); }
}
// the single-threaded core (ESM build: the module worker imports it)
for (const f of ["ffmpeg-core.js", "ffmpeg-core.wasm"]) { copyFileSync(join(nm, "core", "dist", "esm", f), join(dest, f)); copied.push(f); }

const pkg = (name) => JSON.parse(readFileSyncSafe(join(nm, name, "package.json")));
function readFileSyncSafe(p) { try { return require("node:fs").readFileSync(p, "utf8"); } catch { return "{}"; } }
import { readFileSync } from "node:fs";
const ver = (name) => JSON.parse(readFileSync(join(nm, name, "package.json"), "utf8")).version;
writeFileSync(join(dest, "VERSIONS.txt"),
  `@ffmpeg/ffmpeg ${ver("ffmpeg")} (dist/esm)\n@ffmpeg/core ${ver("core")} (dist/esm, single-threaded)\nCopied by tools/ffmpeg-vendor/copy.mjs. Do not edit by hand.\n`);
console.log(`copied ${copied.length} files to ${dest}:\n  ` + copied.join("\n  "));
