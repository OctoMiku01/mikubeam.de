// Corrects the website's listening history: find scrobbles, delete wrong ones, give an artist or a
// song another name (also for future scrobbles), and apply the spelling rules of src/normalize.js
// to everything stored. Every listen keeps the name it was sent with, so all of this can be
// changed again or undone (unalias, then clean).
//
//   $env:SCROBBLE_TOKEN = "…"          (PowerShell; the same token as in the scrobbler apps)
//   node scripts/listens.mjs find <text>                       listens whose artist or title contains <text>
//   node scripts/listens.mjs delete <id> [<id> …] [--yes]      delete listens (id from "find"); without --yes only shows them
//   node scripts/listens.mjs rename-artist <artist> <new name> an artist gets another name, e.g. "林田匠" "Takumi Hayashida"
//   node scripts/listens.mjs rename-song <artist> <title> <new title> [--artist <new artist>]
//   node scripts/listens.mjs aliases                           list the corrections
//   node scripts/listens.mjs unalias <artist> [<title>]        remove a correction
//   node scripts/listens.mjs clean [--dry-run]                 apply rules and corrections to the whole history
// Options: --url https://mikubeam.de (another server). The pages show changes once their cache runs
// out (up to an hour; a past year in review up to a day).

import { aliasMap, cleanSong } from "../src/normalize.js";

const DUPLICATE_MS = 120_000; // the same song within ±2 minutes counts once, as on the website

const argv = process.argv.slice(2);
const flags = new Map();
const args = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--url" || argv[i] === "--artist") flags.set(argv[i], argv[++i]);
  else if (argv[i].startsWith("--")) flags.set(argv[i], true);
  else args.push(argv[i]);
}
const site = String(flags.get("--url") ?? "https://mikubeam.de").replace(/\/+$/, "");
const token = process.env.SCROBBLE_TOKEN;
const [command, ...rest] = args;

const USAGE = `Usage: node scripts/listens.mjs <command>
  find <text>
  delete <id> [<id> …] [--yes]
  rename-artist <artist> <new name>
  rename-song <artist> <title> <new title> [--artist <new artist>]
  aliases
  unalias <artist> [<title>]
  clean [--dry-run]
  (--url <site> for another server)`;
if (!command) {
  console.error(USAGE);
  process.exit(1);
}
if (!token) {
  console.error("Set SCROBBLE_TOKEN first (the token from the scrobbler apps).");
  process.exit(1);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function api(path, body) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${site}/1/admin/${path}`, {
      method: body ? "POST" : "GET",
      headers: { authorization: `Token ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.ok) return res.json();
    const text = await res.text().catch(() => "");
    if (attempt >= 3 || (res.status < 500 && res.status !== 429)) throw new Error(`HTTP ${res.status} ${text}`.trim());
    await sleep(2000 * attempt);
  }
}

// Every stored listen, oldest first: { played, artist, track, sentArtist, sentTrack }.
async function allListens() {
  const listens = [];
  let after = [-1, "", ""];
  for (;;) {
    const page = (await api(`listens?count=1000&after=${encodeURIComponent(JSON.stringify(after))}`)).listens;
    for (const [played, artist, track, rawArtist, rawTrack] of page) {
      listens.push({ played, artist, track, sentArtist: rawArtist ?? artist, sentTrack: rawTrack ?? track });
    }
    if (page.length < 1000) return listens;
    const last = page.at(-1);
    after = [last[0], last[1], last[2]];
  }
}

const aliasRows = async () => (await api("aliases")).aliases;

// Sends changes in packages the worker accepts (at most 100).
async function inChunks(path, key, items) {
  let changed = 0;
  for (let i = 0; i < items.length; i += 100) {
    changed += (await api(path, { [key]: items.slice(i, i + 100) })).changed ?? 0;
    await sleep(100);
  }
  return changed;
}

const pad = (n) => String(n).padStart(2, "0");
const when = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const describe = (l) => {
  const sent = l.sentArtist !== l.artist || l.sentTrack !== l.track ? `   (sent as: ${l.sentArtist} – ${l.sentTrack})` : "";
  return `${when(l.played)}  id ${l.played}  ${l.artist} – ${l.track}${sent}`;
};

// Applies the rules and corrections to every listen; removes listens that turn out to be the
// same song twice within ±2 minutes (e.g. both apps scrobbled it under different spellings).
async function clean({ dryRun = false } = {}) {
  const [listens, rows] = await Promise.all([allListens(), aliasRows()]);
  const aliases = aliasMap(rows);
  const changes = [];
  const lastKept = new Map();
  const duplicates = [];
  for (const l of listens) {
    const { artist, track } = cleanSong(l.sentArtist, l.sentTrack, aliases);
    const key = `${artist}\u001f${track}`.toLowerCase();
    const previous = lastKept.get(key);
    if (previous !== undefined && l.played - previous <= DUPLICATE_MS) {
      duplicates.push(l);
      continue;
    }
    lastKept.set(key, l.played);
    if (artist !== l.artist || track !== l.track) {
      changes.push({ played: l.played, artist: l.artist, track: l.track, newArtist: artist, newTrack: track });
    }
  }
  const renamed = new Map();
  for (const c of changes) {
    const label = `${c.artist} – ${c.track}  →  ${c.newArtist} – ${c.newTrack}`;
    renamed.set(label, (renamed.get(label) ?? 0) + 1);
  }
  console.log(`${listens.length} listens checked: ${changes.length} to rename (${renamed.size} songs), ${duplicates.length} duplicates to remove.`);
  for (const [label, n] of [...renamed].slice(0, 25)) console.log(`  ${label}${n > 1 ? `  (${n}×)` : ""}`);
  if (renamed.size > 25) console.log(`  … and ${renamed.size - 25} more`);
  for (const l of duplicates.slice(0, 10)) console.log(`  duplicate: ${describe(l)}`);
  if (dryRun || (!changes.length && !duplicates.length)) return;
  if (duplicates.length) await inChunks("delete", "listens", duplicates.map(({ played, artist, track }) => ({ played, artist, track })));
  const changed = await inChunks("update", "changes", changes);
  console.log(`Done: ${changed} listens renamed${duplicates.length ? `, ${duplicates.length} duplicates removed` : ""}.`);
}

if (command === "find" && rest[0]) {
  const needle = rest.join(" ").toLowerCase();
  const found = (await allListens()).filter((l) =>
    [l.artist, l.track, l.sentArtist, l.sentTrack].some((s) => s.toLowerCase().includes(needle)));
  const songs = new Map();
  for (const l of found) {
    const label = `${l.artist} – ${l.track}`;
    songs.set(label, (songs.get(label) ?? 0) + 1);
  }
  console.log(`${found.length} listens of ${songs.size} songs:`);
  for (const [label, n] of [...songs].sort((a, b) => b[1] - a[1])) console.log(`  ${n}×  ${label}`);
  if (found.length) {
    console.log(found.length > 50 ? "\nLatest 50:" : "\nListens:");
    for (const l of found.slice(-50).reverse()) console.log(`  ${describe(l)}`);
  }
} else if (command === "delete" && rest.length) {
  const ids = new Set(rest.map(Number));
  const doomed = (await allListens()).filter((l) => ids.has(l.played));
  if (!doomed.length) {
    console.log("No listens with these ids.");
  } else {
    for (const l of doomed) console.log(`  ${describe(l)}`);
    if (flags.has("--yes")) {
      const changed = await inChunks("delete", "listens", doomed.map(({ played, artist, track }) => ({ played, artist, track })));
      console.log(`Deleted ${changed} listens.`);
    } else {
      console.log(`Would delete ${doomed.length} listens. Run again with --yes to delete them.`);
    }
  }
} else if (command === "rename-artist" && rest.length === 2) {
  await api("aliases", { set: [{ artist: rest[0], track: "", newArtist: rest[1] }] });
  console.log(`"${rest[0]}" now counts as "${rest[1]}" (also for future scrobbles).`);
  await clean();
} else if (command === "rename-song" && rest.length === 3) {
  const newArtist = typeof flags.get("--artist") === "string" ? flags.get("--artist") : null;
  await api("aliases", { set: [{ artist: rest[0], track: rest[1], newArtist, newTrack: rest[2] }] });
  console.log(`"${rest[0]} – ${rest[1]}" now counts as "${newArtist ?? rest[0]} – ${rest[2]}" (also for future scrobbles).`);
  await clean();
} else if (command === "aliases") {
  const rows = await aliasRows();
  if (!rows.length) console.log("No corrections yet.");
  for (const r of rows) {
    console.log(`  ${r.artist}${r.track ? ` – ${r.track}` : " (every song)"}  →  ${r.new_artist ?? r.artist}${r.new_track ? ` – ${r.new_track}` : ""}`);
  }
} else if (command === "unalias" && (rest.length === 1 || rest.length === 2)) {
  const result = await api("aliases", { remove: [{ artist: rest[0], track: rest[1] ?? "" }] });
  if (!result.changed) {
    console.log("No such correction (see: node scripts/listens.mjs aliases).");
  } else {
    console.log("Correction removed.");
    await clean();
  }
} else if (command === "clean") {
  await clean({ dryRun: flags.has("--dry-run") });
} else {
  console.error(USAGE);
  process.exit(1);
}
