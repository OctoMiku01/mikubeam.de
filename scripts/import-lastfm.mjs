// Imports a Last.fm scrobble export (XML, <scrobbles><track>…</track></scrobbles>) or a backup
// from scripts/backup-listens.mjs (JSON; ListenBrainz exports work too) into the website's
// listening history, through the same API the scrobbler apps use (POST /1/submit-listens,
// listen_type "import"). Songs already there (same song within ±2 minutes) are skipped by the
// website, so running it twice or overlapping with today's scrobbles does no harm.
//
//   $env:SCROBBLE_TOKEN = "…"          (PowerShell; the same token as in the scrobbler apps)
//   node scripts/import-lastfm.mjs <export.xml | backup.json> [--url https://mikubeam.de] [--dry-run]

import { readFileSync } from "node:fs";
import { assertSafeSiteUrl } from "./lib/listens-core.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const file = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--url");
const dryRun = args.includes("--dry-run");
const rawSite = option("--url", "https://mikubeam.de");
const site = dryRun ? rawSite.replace(/\/+$/, "") : assertSafeSiteUrl(rawSite);
const token = process.env.SCROBBLE_TOKEN;

if (!file) {
  console.error("Usage: node scripts/import-lastfm.mjs <export.xml | backup.json> [--url https://mikubeam.de] [--dry-run]");
  process.exit(1);
}
if (!dryRun && !token) {
  console.error("Set SCROBBLE_TOKEN first (the token from the scrobbler apps).");
  process.exit(1);
}

const decode = (s) => s
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
  .replace(/&amp;/g, "&")
  .trim();
const field = (xml, tag) => {
  const m = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`));
  return m ? decode(m[1]) : "";
};

// ---- read the export ----
const content = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
const seen = new Set();
const listens = [];
let skipped = 0;
function add(artist, track, uts, album, info) {
  if (!artist || !track || !uts) {
    skipped++;
    return;
  }
  const key = `${uts}|${artist}|${track}`;
  if (seen.has(key)) return;
  seen.add(key);
  listens.push({
    listened_at: uts,
    track_metadata: {
      artist_name: artist,
      track_name: track,
      ...(album ? { release_name: album } : {}),
      ...(info && Object.keys(info).length ? { additional_info: info } : {}),
    },
  });
}

if (/^\s*[[{]/.test(content)) {
  // JSON: a backup (array of listens), a ListenBrainz export (one listen per line) or an API reply.
  let items;
  try {
    const data = JSON.parse(content);
    items = Array.isArray(data) ? data : data?.payload?.listens ?? [data];
  } catch {
    items = content.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
  }
  for (const item of items) {
    const meta = item?.track_metadata ?? {};
    const extra = meta.additional_info ?? {};
    const info = {
      ...(extra.duration_ms ? { duration_ms: extra.duration_ms } : extra.duration ? { duration: extra.duration } : {}),
      ...(extra.origin_url ? { origin_url: extra.origin_url } : {}),
    };
    const uts = Math.floor(Number(item?.listened_at) || 0);
    add(String(meta.artist_name ?? "").trim(), String(meta.track_name ?? "").trim(), uts, String(meta.release_name ?? "").trim(), info);
  }
} else {
  for (const m of content.matchAll(/<track(\s[^>]*)?>([\s\S]*?)<\/track>/g)) {
    if (/nowplaying/i.test(m[1] ?? "")) continue; // "playing now", not a finished scrobble
    const body = m[2];
    const uts = Number(body.match(/<date[^>]*\buts="(\d+)"/)?.[1]);
    add(field(body, "artist"), field(body, "name"), uts, field(body, "album"));
  }
}
listens.sort((a, b) => a.listened_at - b.listened_at);
const day = (uts) => new Date(uts * 1000).toISOString().slice(0, 16).replace("T", " ");
console.log(`${listens.length} scrobbles from ${day(listens[0]?.listened_at ?? 0)} to ${day(listens.at(-1)?.listened_at ?? 0)} UTC${skipped ? ` (${skipped} incomplete entries left out)` : ""}`);
if (dryRun || !listens.length) process.exit(0);

// ---- send in batches (at most 100 listens and well under 64 KB each) ----
const batches = [];
let batch = [];
let size = 0;
for (const listen of listens) {
  const bytes = Buffer.byteLength(JSON.stringify(listen));
  if (batch.length && (batch.length >= 100 || size + bytes > 50_000)) {
    batches.push(batch);
    batch = [];
    size = 0;
  }
  batch.push(listen);
  size += bytes;
}
if (batch.length) batches.push(batch);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function send(payload) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${site}/1/submit-listens`, {
      method: "POST",
      headers: { authorization: `Token ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ listen_type: "import", payload }),
    });
    if (res.ok) return;
    const text = await res.text().catch(() => "");
    if (attempt >= 3 || (res.status < 500 && res.status !== 429)) throw new Error(`HTTP ${res.status} ${text}`.trim());
    await sleep(2000 * attempt);
  }
}

let sent = 0;
for (const [i, payload] of batches.entries()) {
  await send(payload);
  sent += payload.length;
  process.stdout.write(`\rSent ${sent}/${listens.length} (batch ${i + 1}/${batches.length})`);
  await sleep(200);
}
console.log("\nDone. Songs that were already there were skipped by the website.");
