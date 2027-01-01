// Builds the browser-ready bundle and prepared GTFS payload for /gta6-transit into public/generated/transit/
// and writes the cache-busted asset manifest to src/generated/transit.json.
// Runs in wrangler.jsonc's build.command so /gta6-transit serves minimal HTML (<0.1 ms Worker CPU) under strict nonce CSP.

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import vm from "node:vm";
import { prepareTransitData } from "../src/transit-prepare.js";

const root = new URL("../", import.meta.url);
const outDir = new URL("public/generated/transit/", root);
const manifestFile = new URL("src/generated/transit.json", root);

const MODULES = [
  "src/transit-router.js",
  "src/transit-simulation.js",
  "src/transit-basemap.js",
  "src/transit-client.js",
];

function stripModuleSyntax(src) {
  return src
    .replace(/^\s*import\s+[\s\S]*?\s+from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/^\s*export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/gm, "")
    .replace(/^\s*export\s*\{[^}]*\};?\s*$/gm, "");
}

const shortHash = (buf) => createHash("sha256").update(buf).digest("hex").slice(0, 12);

await mkdir(outDir, { recursive: true });
await mkdir(new URL("src/generated/", root), { recursive: true });

// 1. Build prepared GTFS + traced paths + georeferenced street-sign pins JSON
const rawFeed = JSON.parse(await readFile(new URL("src/transit-data.json", root), "utf8"));
const geometry = JSON.parse(await readFile(new URL("src/transit-paths.json", root), "utf8"));
const prepared = prepareTransitData(rawFeed, geometry);
const dataJson = JSON.stringify(prepared);

// 2. Concatenate pure browser ES modules into one flat IIFE (zero sub-imports -> works under script-src 'nonce-...')
const parts = await Promise.all(
  MODULES.map(async (rel) => {
    const raw = await readFile(new URL(rel, root), "utf8");
    return `// --- ${rel} ---\n${stripModuleSyntax(raw).trim()}`;
  })
);
const bundle = `"use strict";\n(() => {\n${parts.join("\n\n")}\n})();\n`;

// Verify bundle parses cleanly as a classic JS script
new vm.Script(bundle, { filename: "public/generated/transit/app.js" });

await writeFile(new URL("data.json", outDir), dataJson, "utf8");
await writeFile(new URL("app.js", outDir), bundle, "utf8");

const manifest = {
  script: `/generated/transit/app.js?v=${shortHash(bundle)}`,
  data: `/generated/transit/data.json?v=${shortHash(dataJson)}`,
};
await writeFile(manifestFile, JSON.stringify(manifest, null, 2) + "\n", "utf8");
console.log(`transit-assets: app.js (${Math.round(bundle.length / 1024)} KB), data.json (${Math.round(dataJson.length / 1024)} KB)`);
