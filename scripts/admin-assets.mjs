// Copies the modules of the listening history page into public/generated/fix/ (keeping their
// folders, so their relative imports still work), for the owner's page /admin/music: it runs them
// in the browser, logged in with a passkey (see scripts/lib/fix-page.mjs). Part of the build in
// wrangler.jsonc; public/generated/ is not in git.
//
// These files are public like everything in public/ – they are only code (also on GitHub), no
// data: the history itself is read through /1/admin/…, which needs the login.

import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const FILES = [
  "scripts/lib/fix-endpoints.mjs",
  "scripts/lib/listens-core.mjs",
  "scripts/lib/song-lookup.mjs",
  "src/normalize.js",
  "src/suspicious.js",
];

for (const file of FILES) {
  const target = join(root, "public/generated/fix", file);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(join(root, file), target);
}
console.log(`admin-assets: ${FILES.length} files → public/generated/fix/`);
