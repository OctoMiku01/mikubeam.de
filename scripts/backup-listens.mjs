// Saves the website's whole listening history (every scrobbled song) to a JSON file, through
// GET /1/user/mikubeam/listens. Since Last.fm is gone, the D1 table "listens" is the only copy,
// so keep these backups somewhere safe (e.g. Google Drive). A backup can be put back with
// scripts/import-lastfm.mjs, which reads these files too; songs already there are skipped.
//
//   $env:SCROBBLE_TOKEN = "…"          (PowerShell; the same token as in the scrobbler apps)
//   node scripts/backup-listens.mjs [--out listens-2026-12-02.json] [--url https://mikubeam.de]
//
// The file is a JSON array of listens in ListenBrainz's format, oldest first, one per line:
//   { "listened_at": 1764612345, "track_metadata": { "artist_name", "track_name", "release_name"?,
//     "additional_info"?: { "duration_ms"?, "origin_url"? } } }

import { writeFileSync } from "node:fs";
import { assertSafeSiteUrl } from "./lib/listens-core.mjs";

const USER = "mikubeam";
const PAGE = 1000;

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const site = assertSafeSiteUrl(option("--url", "https://mikubeam.de"));
const out = option("--out", `listens-${new Date().toISOString().slice(0, 10)}.json`);
const token = process.env.MUSIC_ADMIN_TOKEN || process.env.SCROBBLE_TOKEN;
if (!token) {
  console.error("Set MUSIC_ADMIN_TOKEN (or SCROBBLE_TOKEN during migration) first.");
  process.exit(1);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function page(maxTs) {
  const url = `${site}/1/user/${USER}/listens?count=${PAGE}${maxTs ? `&max_ts=${maxTs}` : ""}`;
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, { headers: { authorization: `Token ${token}` } });
    if (res.ok) return (await res.json()).payload.listens;
    const text = await res.text().catch(() => "");
    if (attempt >= 3 || (res.status < 500 && res.status !== 429)) throw new Error(`HTTP ${res.status} ${text}`.trim());
    await sleep(2000 * attempt);
  }
}

// Newest first, page by page. The next page starts one second after the oldest listen of this
// one (max_ts is exclusive), so listens in that same second aren't missed; repeats are dropped.
// A page with nothing new (all from that one second) moves on to the second before it.
const key = (l) => `${l.listened_at}|${l.track_metadata.artist_name}|${l.track_metadata.track_name}`;
const seen = new Set();
const listens = [];
let maxTs = 0;
for (;;) {
  const batch = await page(maxTs);
  const fresh = batch.filter((l) => !seen.has(key(l)));
  for (const l of fresh) {
    seen.add(key(l));
    listens.push(l);
  }
  process.stdout.write(`\rDownloaded ${listens.length} listens`);
  if (batch.length < PAGE) break;
  const oldest = batch.at(-1).listened_at;
  maxTs = fresh.length ? oldest + 1 : oldest;
}

listens.sort((a, b) => a.listened_at - b.listened_at);
writeFileSync(out, `[\n${listens.map((l) => JSON.stringify(l)).join(",\n")}\n]\n`);
const day = (uts) => new Date(uts * 1000).toISOString().slice(0, 10);
console.log(listens.length
  ? `\nSaved to ${out} (${day(listens[0].listened_at)} to ${day(listens.at(-1).listened_at)})`
  : `\nNo listens yet; saved an empty list to ${out}`);
