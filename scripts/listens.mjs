// Corrects the website's listening history: find scrobbles, delete wrong ones, give an artist or a
// song another name (also for future scrobbles), and apply the spelling rules of src/normalize.js
// to everything stored. Every listen keeps the name it was sent with, so all of this can be
// changed again or undone (unalias, then clean). scripts/fix-ui.mjs does the same in the browser;
// the logic both share is in scripts/lib/listens-core.mjs.
//
//   $env:MUSIC_ADMIN_TOKEN = "…"       (PowerShell; or stored via tools\set-admin-token.ps1)
//   node scripts/listens.mjs find <text>                       listens whose artist or title contains <text>
//   node scripts/listens.mjs delete <id> [<id> …] [--yes]      delete listens (id from "find"); without --yes only shows them
//   node scripts/listens.mjs rename-artist <artist> <new name> an artist gets another name, e.g. "林田匠" "Takumi Hayashida"
//   node scripts/listens.mjs rename-song <artist> <title> <new title> [--artist <new artist>]
//   node scripts/listens.mjs aliases                           list the corrections
//   node scripts/listens.mjs unalias <artist> [<title>]        remove a correction
//   node scripts/listens.mjs clean [--dry-run]                 apply rules and corrections to the whole history
//   node scripts/listens.mjs suspicious [--all] [--lookup]     songs that look split wrongly from a video title, with a fix
//                                                              (--lookup: also suggestions from VocaDB / MusicBrainz)
//   node scripts/listens.mjs lookup <artist> <title>           look a song up on VocaDB / MusicBrainz
//   node scripts/listens.mjs mark-ok <artist> <title>          a song that looks misparsed but is right: left out of
//                                                              "suspicious" and the weekly recap from now on
//   node scripts/listens.mjs unmark-ok <artist> <title>        remove that mark
//   node scripts/listens.mjs marked-ok                         list the songs marked as right
// Options: --url https://mikubeam.de (another server). The pages show changes once their cache runs
// out (up to an hour; a past year in review up to a day).

import {
  applyClean, createClient, deleteListens, describe, fixCommand, lookupQuery, matchListens, planCleanFor, removeAlias,
  markReviewed, setArtistAlias, setSongAlias, songsOf, suspiciousSongs, unmarkReviewed, when,
} from "./lib/listens-core.mjs";
import { lookupSong } from "./lib/song-lookup.mjs";

const argv = process.argv.slice(2);
const flags = new Map();
const args = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--url" || argv[i] === "--artist") flags.set(argv[i], argv[++i]);
  else if (argv[i].startsWith("--")) flags.set(argv[i], true);
  else args.push(argv[i]);
}
const site = String(flags.get("--url") ?? "https://mikubeam.de").replace(/\/+$/, "");
const token = process.env.MUSIC_ADMIN_TOKEN || process.env.SCROBBLE_TOKEN;
const safeTerm = (s) => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
const [command, ...rest] = args;

const USAGE = `Usage: node scripts/listens.mjs <command>
  find <text>
  delete <id> [<id> …] [--yes]
  rename-artist <artist> <new name>
  rename-song <artist> <title> <new title> [--artist <new artist>]
  aliases
  unalias <artist> [<title>]
  clean [--dry-run]
  suspicious [--all] [--lookup]
  lookup <artist> <title>
  mark-ok <artist> <title>
  unmark-ok <artist> <title>
  marked-ok
  (--url <site> for another server)`;
if (!command) {
  console.error(USAGE);
  process.exit(1);
}
if (!token) {
  console.error("Set MUSIC_ADMIN_TOKEN first (or run tools\\set-admin-token.ps1).");
  process.exit(1);
}

const client = createClient({ site, token });

// Applies the rules and corrections to every listen; removes listens that turn out to be the
// same song twice within ±2 minutes (e.g. both apps scrobbled it under different spellings).
async function clean({ dryRun = false } = {}) {
  const plan = await planCleanFor(client);
  const { changes, duplicates, renamed } = plan;
  console.log(`${plan.checked} listens checked: ${changes.length} to rename (${renamed.length} songs), ${duplicates.length} duplicates to remove.`);
  for (const { label, count } of renamed.slice(0, 25)) console.log(`  ${label}${count > 1 ? `  (${count}×)` : ""}`);
  if (renamed.length > 25) console.log(`  … and ${renamed.length - 25} more`);
  for (const l of duplicates.slice(0, 10)) console.log(`  duplicate: ${describe(l)}`);
  if (dryRun || (!changes.length && !duplicates.length)) return;
  const done = await applyClean(client, plan);
  console.log(`Done: ${done.renamed} listens renamed${done.removed ? `, ${done.removed} duplicates removed` : ""}.`);
}

// Prints the VocaDB / MusicBrainz suggestions for a song, each with the command that applies it.
async function printLookup(s, query, siteSongs) {
  const own = (o) => o.artist.toLowerCase() === s.artist.toLowerCase() && o.track.toLowerCase() === s.track.toLowerCase();
  const { candidates, errors } = await lookupSong({ ...query, siteSongs: (siteSongs ?? []).filter((o) => !own(o)) });
  for (const c of candidates) {
    console.log(safeTerm(`      ${c.source} (${c.how}): ${c.artist} – ${c.title}${c.note ? `  [${c.note}]` : ""}  ${c.url ?? ""}`));
    const cmd = fixCommand(s.artist, s.track, { title: c.title, artist: c.artist });
    if (cmd) console.log(safeTerm(`        ${cmd}`));
  }
  if (!candidates.length) console.log(safeTerm(`      VocaDB / MusicBrainz: nothing found${errors.length ? ` (${errors.join("; ")})` : ""}`));
}

async function suspicious({ all = false, lookup = false } = {}) {
  const [history, reviewedRows] = await Promise.all([client.allListens(), client.reviewedRows()]);
  const { found, songs, reviewed } = suspiciousSongs(history, reviewedRows);
  const siteSongs = lookup ? songsOf(history) : []; // for the lookup: the spelling the site already uses
  const listens = found.reduce((sum, s) => sum + s.listens, 0);
  console.log(`${found.length} of ${songs} songs (${listens} listens) look split wrongly from a video title${reviewed ? ` (${reviewed} marked as right left out)` : ""}:`);
  const shown = all ? found : found.slice(0, 40);
  for (const s of shown) {
    const l = s.last;
    const sent = l.sentArtist !== l.artist || l.sentTrack !== l.track ? `   (sent as: ${l.sentArtist} – ${l.sentTrack})` : "";
    console.log(`\n  ${safeTerm(`${s.listens}×  last ${when(l.played)}  ${s.artist} – ${s.track}${sent}`)}`);
    console.log(`      ${safeTerm(s.reasons.join("; "))}`);
    if (s.command) console.log(`      ${safeTerm(s.command)}`);
    if (lookup) await printLookup(s, lookupQuery(s), siteSongs);
  }
  if (found.length > shown.length) console.log(`\n  … and ${found.length - shown.length} more (--all shows every one)`);
  if (found.length) {
    console.log(`\nFix a song with rename-song (fill in what is in <…>; it also applies to future scrobbles) or, in`);
    console.log(`the browser, correct it before it is scrobbled with Web Scrobbler's edit button.`);
    console.log(`"node scripts/listens.mjs aliases" lists the corrections. A song that is right after all:`);
    console.log(`node scripts/listens.mjs mark-ok <artist> <title> (left out from now on).`);
  }
}

if (command === "find" && rest[0]) {
  const found = matchListens(await client.allListens(), rest.join(" "));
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
  const doomed = (await client.allListens()).filter((l) => ids.has(l.played));
  if (!doomed.length) {
    console.log("No listens with these ids.");
  } else {
    for (const l of doomed) console.log(`  ${describe(l)}`);
    if (flags.has("--yes")) {
      const changed = await deleteListens(client, doomed);
      console.log(`Deleted ${changed} listens.`);
    } else {
      console.log(`Would delete ${doomed.length} listens. Run again with --yes to delete them.`);
    }
  }
} else if (command === "rename-artist" && rest.length === 2) {
  await setArtistAlias(client, { artist: rest[0], newArtist: rest[1] });
  console.log(`"${rest[0]}" now counts as "${rest[1]}" (also for future scrobbles).`);
  await clean();
} else if (command === "rename-song" && rest.length === 3) {
  const newArtist = typeof flags.get("--artist") === "string" ? flags.get("--artist") : null;
  await setSongAlias(client, { artist: rest[0], track: rest[1], newArtist, newTrack: rest[2] });
  console.log(`"${rest[0]} – ${rest[1]}" now counts as "${newArtist ?? rest[0]} – ${rest[2]}" (also for future scrobbles).`);
  await clean();
} else if (command === "aliases") {
  const rows = await client.aliasRows();
  if (!rows.length) console.log("No corrections yet.");
  for (const r of rows) {
    console.log(`  ${r.artist}${r.track ? ` – ${r.track}` : " (every song)"}  →  ${r.new_artist ?? r.artist}${r.new_track ? ` – ${r.new_track}` : ""}`);
  }
} else if (command === "unalias" && (rest.length === 1 || rest.length === 2)) {
  const result = await removeAlias(client, { artist: rest[0], track: rest[1] ?? "" });
  if (!result.changed) {
    console.log("No such correction (see: node scripts/listens.mjs aliases).");
  } else {
    console.log("Correction removed.");
    await clean();
  }
} else if (command === "clean") {
  await clean({ dryRun: flags.has("--dry-run") });
} else if (command === "suspicious") {
  await suspicious({ all: flags.has("--all"), lookup: flags.has("--lookup") });
} else if (command === "mark-ok" && rest.length === 2) {
  await markReviewed(client, { artist: rest[0], track: rest[1] });
  console.log(`"${rest[0]} – ${rest[1]}" is marked as right: "suspicious" and the weekly recap leave it out.`);
} else if (command === "unmark-ok" && rest.length === 2) {
  const result = await unmarkReviewed(client, { artist: rest[0], track: rest[1] });
  console.log(result.changed ? "Mark removed." : "This song wasn't marked (see: node scripts/listens.mjs marked-ok).");
} else if (command === "marked-ok") {
  const rows = await client.reviewedRows();
  if (!rows.length) console.log("No songs marked as right.");
  for (const r of rows) console.log(`  ${r.artist} – ${r.track}`);
} else if (command === "lookup" && rest.length === 2) {
  // The song as stored (for its videos), else just the names given.
  const [artist, track] = rest;
  const siteSongs = songsOf(await client.allListens());
  const song = siteSongs.find((s) => s.artist.toLowerCase() === artist.toLowerCase() && s.track.toLowerCase() === track.toLowerCase());
  const s = song ?? { artist, track, videos: [] };
  console.log(`${s.artist} – ${s.track}${song ? ` (${song.listens}×, ${song.videos.length} video${song.videos.length === 1 ? "" : "s"})` : " (not in the history)"}:`);
  await printLookup(s, { titles: [s.track], artist: s.artist, videos: s.videos }, siteSongs);
} else {
  console.error(USAGE);
  process.exit(1);
}
