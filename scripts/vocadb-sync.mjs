// Looks the songs of the listening history up on VocaDB and stores what the statistics need in the
// website's database (tables song_meta, song_voices, song_genres, through POST /1/admin/meta): the
// VocaDB song, the VocaDB artist (for the link on the artist page), the voice synthesizers singing
// it ("Voices" on /music and the year in review), the year it came out ("Release years") and its
// genres ("Genres"). The worker itself never asks VocaDB.
//
//   $env:SCROBBLE_TOKEN = "…"          (PowerShell; the same token as in the scrobbler apps)
//   node scripts/vocadb-sync.mjs [--max 200] [--refresh] [--dry-run] [--url https://mikubeam.de]
//
// Each run takes the songs not looked up yet, most played first, at most --max (default 200), and
// songs VocaDB didn't know more than 30 days ago (a new entry or a corrected name may find them
// now). --refresh looks every song up again. Matching is strict (scripts/lib/song-lookup.mjs,
// vocadbFacts()): by the YouTube video it was played from, or by an exact title with the stored
// artist credited – a song that doesn't fit counts as "not found" rather than getting wrong voices.
// VocaDB asks for no more than a few thousand requests a day without asking first; a song takes 1–5
// requests (one of them for the genres of a song found) at about one per second, so the first sync of a long history is spread over a few runs
// (or days). Answers are cached in scripts/.cache for 30 days.

import { createClient, songsOf } from "./lib/listens-core.mjs";
import { vocadbFacts } from "./lib/song-lookup.mjs";

const RECHECK_MISSING_MS = 30 * 86_400_000;
const BATCH = 25; // songs per request to the worker (it takes up to 50)

const argv = process.argv.slice(2);
const flags = new Map();
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--url" || argv[i] === "--max") flags.set(argv[i], argv[++i]);
  else if (argv[i].startsWith("--")) flags.set(argv[i], true);
}
const site = String(flags.get("--url") ?? "https://mikubeam.de").replace(/\/+$/, "");
const max = Math.max(1, Math.floor(Number(flags.get("--max") ?? 200)) || 200);
const refresh = flags.has("--refresh");
const dryRun = flags.has("--dry-run");
const token = process.env.MUSIC_ADMIN_TOKEN || process.env.SCROBBLE_TOKEN;
if (!token) {
  console.error("Set MUSIC_ADMIN_TOKEN (or SCROBBLE_TOKEN during migration) first.");
  process.exit(1);
}
const safeTerm = (s) => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
const client = createClient({ site, token });

// SQLite's lower() only knows A–Z; the keys in song_meta are made that way, so compare the same.
const sqlLower = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
const key = (artist, track) => `${sqlLower(artist)}\u001f${sqlLower(track)}`;

const [listens, { meta }] = await Promise.all([
  client.allListens(),
  client.api("meta").catch((err) => {
    if (!/^HTTP 404/.test(err.message)) throw err;
    console.error(`${site} doesn't store VocaDB facts yet (no /1/admin/meta) – deploy the worker first.`);
    process.exit(1);
  }),
]);
const known = new Map(meta.map((m) => [key(m.artist, m.track), m]));
const now = Date.now();
const songs = songsOf(listens).sort((a, b) => b.listens - a.listens);
const due = songs.filter((s) => {
  if (refresh) return true;
  const m = known.get(key(s.artist, s.track));
  return !m || (m.vocadb_id === null && now - m.checked > RECHECK_MISSING_MS);
});
const todo = due.slice(0, max);
console.log(`${songs.length} songs, ${songs.length - due.length} already looked up; looking up ${todo.length} now${due.length > todo.length ? ` (${due.length - todo.length} left for the next run)` : ""}.`);

let found = 0;
let voiced = 0;
let pending = [];
const voiceCount = new Map();
async function flush() {
  if (!pending.length) return;
  if (!dryRun) await client.api("meta", { set: pending });
  pending = [];
}
for (const [i, s] of todo.entries()) {
  let facts = null;
  try {
    facts = await vocadbFacts({ artist: s.artist, track: s.track, videos: s.videos });
  } catch (err) {
    // VocaDB busy or unreachable: stop here, what is done so far is saved, the rest comes next run.
    console.log(safeTerm(`  stopped at ${s.artist} – ${s.track}: ${err.message}`));
    break;
  }
  if (facts) {
    found++;
    if (facts.voices.length) voiced++;
    for (const v of facts.voices) voiceCount.set(v, (voiceCount.get(v) ?? 0) + s.listens);
  }
  const label = facts
    ? `${facts.how === "video" ? "video" : "title"}: ${facts.voices.join(", ") || "no voice synthesizer"}${facts.year ? ` · ${facts.year}` : ""}${facts.genres.length ? ` · ${facts.genres.join(", ")}` : ""}`
    : "not found";
  console.log(safeTerm(`  ${String(i + 1).padStart(String(todo.length).length)}/${todo.length}  ${s.artist} – ${s.track}  →  ${label}`));
  pending.push({
    artist: s.artist, track: s.track, vocadbId: facts?.vocadbId ?? null, artistId: facts?.artistId ?? null,
    voices: facts?.voices ?? [], year: facts?.year ?? null, genres: facts?.genres ?? [],
  });
  if (pending.length >= BATCH) await flush();
}
await flush();

console.log(`\nFound on VocaDB: ${found} of ${todo.length}, ${voiced} with a voice synthesizer.${dryRun ? " (dry run: nothing saved)" : ""}`);
if (voiceCount.size) {
  console.log("Voices in this run (plays):");
  for (const [v, n] of [...voiceCount].sort((a, b) => b[1] - a[1]).slice(0, 10)) console.log(safeTerm(`  ${v}: ${n}`));
}
if (due.length > todo.length) console.log(`Run it again for the next ${Math.min(max, due.length - todo.length)} songs.`);
