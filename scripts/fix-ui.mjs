// A local browser page for correcting the listening history, the same as scripts/listens.mjs but
// with forms instead of copied commands: suspicious songs with their suggested fix, songs
// scripts/vocadb-sync.mjs didn't find on VocaDB, search with rename and delete, the list of
// corrections, and cleaning the whole history.
//
//   $env:SCROBBLE_TOKEN = "…"          (PowerShell; the same token as in the scrobbler apps)
//   node scripts/fix-ui.mjs [--url https://mikubeam.de] [--port 5178] [--no-open]
//
// The token stays in this process: the page only talks to the small JSON endpoints below, which
// call the worker's /1/admin/… API. As anything on this computer (also other websites in the
// browser) can reach 127.0.0.1, the endpoints only answer requests that
//   - name this server in the Host header (127.0.0.1 or localhost; stops DNS rebinding),
//   - carry the secret that is made anew on every start and only written into the page,
//   - are POSTs with content-type application/json (a form on another site cannot send that, and
//     the custom secret header needs a CORS preflight this server never allows).

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import {
  UNKNOWN_ARTIST, applyClean, createClient, deleteListens, matchListens, notFoundSongs, planClean, planCleanFor, removeAlias,
  markReviewed, setArtistAlias, setSongAlias, songsOf, suggestion, suspiciousSongs, unmarkReviewed,
} from "./lib/listens-core.mjs";
import { lookupSong, vocadbFacts } from "./lib/song-lookup.mjs";

const argv = process.argv.slice(2);
const flags = new Map();
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--url" || argv[i] === "--port") flags.set(argv[i], argv[++i]);
  else if (argv[i].startsWith("--")) flags.set(argv[i], true);
}
const site = String(flags.get("--url") ?? "https://mikubeam.de").replace(/\/+$/, "");
const port = Number(flags.get("--port") ?? 5178);
const token = process.env.SCROBBLE_TOKEN;
if (!token) {
  console.error("Set SCROBBLE_TOKEN first (the token from the scrobbler apps), e.g. in PowerShell:");
  console.error('  $env:SCROBBLE_TOKEN = "…"; node scripts/fix-ui.mjs');
  process.exit(1);
}
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("--port needs a number between 1 and 65535.");
  process.exit(1);
}

const client = createClient({ site, token });
const SECRET = randomBytes(32).toString("hex");
const NONCE = randomBytes(16).toString("base64");
const ALLOWED_HOSTS = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
const ALLOWED_ORIGINS = new Set([...ALLOWED_HOSTS].map((h) => `http://${h}`));
const MAX_BODY = 1_000_000;
const SHOWN = 40; // suspicious songs shown without "all", as in listens.mjs

// Songs hidden with "Skip" stay hidden until this server stops (keys: artist + title, lower case).
const hidden = new Set();
const songKey = (artist, track) => `${artist}\u001f${track}`.toLowerCase();

// Changes run one after the other: every one ends with a clean of the whole history, and two
// cleans at once would work on the same listens.
let writing = Promise.resolve();
function exclusive(task) {
  const run = writing.then(task).finally(() => { historyLoad = null; });
  writing = run.catch(() => {});
  return run;
}

// Every listen, shared for a few seconds: the page loads the suspicious and the not-found songs at
// the same time, and both need the whole history (one load instead of two). A change made here
// starts anew (see exclusive()).
const HISTORY_REUSE_MS = 5000;
let historyLoad = null;
function loadHistory() {
  if (historyLoad && Date.now() - historyLoad.at < HISTORY_REUSE_MS) return historyLoad.promise;
  const load = { at: Infinity, promise: client.allListens() }; // reused while it runs, too
  historyLoad = load;
  load.promise.then(() => { load.at = Date.now(); }, () => { if (historyLoad === load) historyLoad = null; });
  return load.promise;
}

class UserError extends Error {}
const str = (v) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");

// The summary of a clean plan for the page (the full lists can be long, so they are capped).
const planSummary = (plan) => ({
  checked: plan.checked,
  renames: plan.changes.length,
  songs: plan.renamed.length,
  duplicates: plan.duplicates.length,
  renamed: plan.renamed.slice(0, 500).map(({ from, to, count }) => ({ from, to, count })),
  duplicateList: plan.duplicates.slice(0, 100).map(({ played, artist, track }) => ({ played, artist, track })),
});

// Applies the rules and corrections to the whole history, as listens.mjs does after each change.
async function cleanNow() {
  const plan = await planCleanFor(client);
  const done = plan.changes.length || plan.duplicates.length ? await applyClean(client, plan) : { renamed: 0, removed: 0 };
  return { ...planSummary(plan), done };
}

// The stored songs of the latest load (for the videos a lookup needs), by artist + title.
let knownSongs = new Map();
function rememberSongs(listens) {
  knownSongs = new Map(songsOf(listens).map((s) => [songKey(s.artist, s.track), s]));
  return listens;
}

const ENDPOINTS = {
  // listens.mjs suspicious [--all], without the songs hidden in this session.
  async suspicious({ all }) {
    const [history, reviewedRows] = await Promise.all([loadHistory(), client.reviewedRows()]);
    const { found, songs, reviewed } = suspiciousSongs(rememberSongs(history), reviewedRows);
    const visible = found.filter((s) => !hidden.has(songKey(s.artist, s.track)));
    const shown = all ? visible : visible.slice(0, SHOWN);
    return {
      songs,
      found: found.length,
      listens: found.reduce((sum, s) => sum + s.listens, 0),
      hidden: found.length - visible.length,
      reviewed,
      more: visible.length - shown.length,
      list: shown.map((s) => ({
        artist: s.artist,
        track: s.track,
        listens: s.listens,
        last: s.last.played,
        reasons: s.reasons,
        command: s.command,
        sent: s.sent.filter(([a, t]) => a !== s.artist || t !== s.track),
        suggestion: suggestion(s),
      })),
    };
  },

  // Songs vocadb-sync.mjs looked up but VocaDB didn't know, most played first: often a video title
  // split wrongly, else a song VocaDB has no entry for. Joined here from the listens and GET
  // /1/admin/meta, so the worker only reads its rows.
  async notFound({ all }) {
    const [history, metaRows, reviewedRows] = await Promise.all([loadHistory(), client.metaRows(), client.reviewedRows()]);
    const { found, looked, reviewed } = notFoundSongs(rememberSongs(history), metaRows, reviewedRows);
    const shown = all ? found : found.slice(0, SHOWN);
    return {
      found: found.length,
      listens: found.reduce((sum, s) => sum + s.listens, 0),
      looked,
      reviewed,
      more: found.length - shown.length,
      list: shown.map((s) => ({
        artist: s.artist,
        track: s.track,
        listens: s.listens,
        last: s.last.played,
        checked: s.checked,
        video: s.videos[0] ?? null,
        sent: s.sent.filter(([a, t]) => a !== s.artist || t !== s.track),
      })),
    };
  },

  // vocadb-sync.mjs for one song (e.g. right after correcting its name): looks it up on VocaDB as
  // strictly as the sync does and stores the result the same way (POST /1/admin/meta).
  async vocadbAgain(body) {
    const artist = str(body.artist);
    const track = str(body.track);
    if (!artist || !track) throw new UserError("artist and track are needed");
    rememberSongs(await loadHistory());
    const song = knownSongs.get(songKey(artist, track));
    if (!song) throw new UserError(`"${artist} – ${track}" isn't in the history under this name; the next vocadb-sync run looks up whatever it is called now.`);
    const facts = await vocadbFacts({ artist: song.artist, track: song.track, videos: song.videos });
    await client.api("meta", {
      set: [{
        artist: song.artist, track: song.track, vocadbId: facts?.vocadbId ?? null, artistId: facts?.artistId ?? null,
        voices: facts?.voices ?? [], year: facts?.year ?? null, genres: facts?.genres ?? [],
      }],
    });
    return {
      artist: song.artist,
      track: song.track,
      found: Boolean(facts),
      ...(facts && { how: facts.how, voices: facts.voices, year: facts.year, genres: facts.genres, url: `https://vocadb.net/S/${facts.vocadbId}` }),
    };
  },

  async hide({ artist, track }) {
    if (!str(artist) || !str(track)) throw new UserError("artist and track are needed");
    hidden.add(songKey(str(artist), str(track)));
    return { hidden: hidden.size };
  },

  async unhideAll() {
    const count = hidden.size;
    hidden.clear();
    return { unhidden: count };
  },

  // listens.mjs rename-song <artist> <title> <new title> [--artist <new artist>], or with everySong
  // rename-artist <artist> <new name>; both set the correction and then clean the whole history.
  rename(body) {
    const artist = str(body.artist);
    const track = str(body.track);
    const newArtist = str(body.newArtist);
    const newTrack = str(body.newTrack);
    if (!artist || !newArtist) throw new UserError("Fill in the artist.");
    if (newArtist === UNKNOWN_ARTIST) throw new UserError("Fill in the real artist.");
    return exclusive(async () => {
      let message;
      if (body.everySong) {
        if (newArtist === artist) throw new UserError("The new artist is the same as the old one.");
        await setArtistAlias(client, { artist, newArtist });
        message = `"${artist}" now counts as "${newArtist}" (also for future scrobbles).`;
      } else {
        if (!track || !newTrack) throw new UserError("Fill in the title.");
        if (newArtist === artist && newTrack === track) throw new UserError("Nothing to change.");
        // As rename-song without --artist when the artist stays.
        const changedArtist = newArtist === artist ? null : newArtist;
        await setSongAlias(client, { artist, track, newArtist: changedArtist, newTrack });
        message = `"${artist} – ${track}" now counts as "${changedArtist ?? artist} – ${newTrack}" (also for future scrobbles).`;
      }
      return { message, clean: await cleanNow() };
    });
  },

  // listens.mjs find <text>: the matching listens grouped by song, most played first.
  async find({ text }) {
    const needle = str(text);
    if (!needle) throw new UserError("Type something to search for.");
    const found = matchListens(rememberSongs(await client.allListens()), needle);
    const songs = new Map();
    for (const l of found) {
      const label = `${l.artist}\u001f${l.track}`; // as listens.mjs: exact stored names
      const song = songs.get(label) ?? { artist: l.artist, track: l.track, count: 0, listens: [] };
      song.count++;
      song.listens.push(l);
      songs.set(label, song);
    }
    const list = [...songs.values()].sort((a, b) => b.count - a.count).map((s) => ({
      ...s,
      more: Math.max(0, s.listens.length - 100),
      listens: s.listens.slice(-100).reverse(), // the latest 100, newest first
    }));
    return { listens: found.length, songs: list };
  },

  // listens.mjs delete <id> --yes, but for exactly the listens shown (an id alone could also
  // match another song played in the same millisecond).
  delete({ listens }) {
    const doomed = (Array.isArray(listens) ? listens : [])
      .filter((l) => Number.isFinite(l?.played) && typeof l.artist === "string" && typeof l.track === "string")
      .map(({ played, artist, track }) => ({ played, artist, track }));
    if (!doomed.length) throw new UserError("No listens given.");
    return exclusive(async () => ({ deleted: await deleteListens(client, doomed) }));
  },

  // Suggestions from VocaDB / MusicBrainz (scripts/lib/song-lookup.mjs) for a stored song; the form's
  // current values (title, newArtist) are the search terms, so an edited field searches for that.
  async lookup(body) {
    const artist = str(body.artist);
    const track = str(body.track);
    if (!artist || !track) throw new UserError("artist and track are needed");
    if (!knownSongs.has(songKey(artist, track))) rememberSongs(await client.allListens());
    const song = knownSongs.get(songKey(artist, track));
    const newArtist = str(body.newArtist);
    return lookupSong({
      titles: [str(body.title), track],
      artist: newArtist && newArtist !== UNKNOWN_ARTIST ? newArtist : null,
      videos: song?.videos ?? [],
      // The spelling the site already uses wins (not the song's own, wrong one).
      siteSongs: [...knownSongs.values()].filter((s) => s !== song),
    });
  },

  // listens.mjs mark-ok / unmark-ok / marked-ok: songs that look misparsed but are right, kept in
  // D1 so "suspicious" and the weekly recap leave them out (unlike "Skip", which lasts until the
  // server stops).
  async markOk({ artist, track }) {
    if (!str(artist) || !str(track)) throw new UserError("artist and track are needed");
    await markReviewed(client, { artist: str(artist), track: str(track) });
    return { message: "Marked as right." };
  },
  async unmarkOk({ artist, track }) {
    if (!str(artist) || !str(track)) throw new UserError("artist and track are needed");
    const result = await unmarkReviewed(client, { artist: str(artist), track: str(track) });
    if (!result.changed) throw new UserError("This song wasn't marked (maybe already removed).");
    return { message: "Mark removed." };
  },
  async reviewed() {
    return { reviewed: await client.reviewedRows() };
  },

  async aliases() {
    return { aliases: await client.aliasRows() };
  },

  // listens.mjs unalias <artist> [<title>]: removes the correction, then cleans if there was one.
  unalias({ artist, track }) {
    if (!str(artist)) throw new UserError("artist is needed");
    return exclusive(async () => {
      const result = await removeAlias(client, { artist: str(artist), track: str(track) });
      if (!result.changed) throw new UserError("No such correction (maybe already removed).");
      return { message: "Correction removed.", clean: await cleanNow() };
    });
  },

  // listens.mjs clean [--dry-run].
  clean({ dryRun }) {
    if (dryRun) return client.allListens().then(async (listens) => planSummary(planClean(listens, await client.aliasRows())));
    return exclusive(cleanNow);
  },
};

// Same length is checked first, as timingSafeEqual needs it; the length is no secret.
function sameSecret(given) {
  const a = Buffer.from(String(given ?? ""));
  const b = Buffer.from(SECRET);
  return a.length === b.length && timingSafeEqual(a, b);
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    ...headers,
  });
  res.end(body);
}
const sendJson = (res, status, data) => send(res, status, JSON.stringify(data), { "content-type": "application/json; charset=utf-8" });

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new UserError("Request too large.");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw new UserError("Invalid JSON.");
  }
}

const server = createServer(async (req, res) => {
  // Every request, also the page (it holds the secret), must be addressed to this server by name.
  if (!ALLOWED_HOSTS.has(String(req.headers.host ?? "").toLowerCase())) return send(res, 403, "Forbidden host", { "content-type": "text/plain" });
  const { pathname } = new URL(req.url, "http://127.0.0.1");

  if (pathname === "/" && (req.method === "GET" || req.method === "HEAD")) {
    return send(res, 200, req.method === "HEAD" ? undefined : PAGE, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${NONCE}'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    });
  }

  const name = pathname.startsWith("/api/") ? pathname.slice(5) : null;
  if (!name || !Object.hasOwn(ENDPOINTS, name)) return send(res, 404, "Not found", { "content-type": "text/plain" });
  if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" });
  const origin = req.headers.origin;
  if (origin !== undefined && !ALLOWED_ORIGINS.has(origin)) return sendJson(res, 403, { error: "Foreign origin" });
  if (!sameSecret(req.headers["x-fix-ui-secret"])) return sendJson(res, 403, { error: "Missing or wrong secret (reload the page)" });
  if (String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase() !== "application/json") {
    return sendJson(res, 415, { error: "content-type must be application/json" });
  }
  try {
    const body = await readBody(req);
    if (body === null || typeof body !== "object" || Array.isArray(body)) throw new UserError("Expected a JSON object.");
    sendJson(res, 200, await ENDPOINTS[name](body));
  } catch (err) {
    const userError = err instanceof UserError;
    if (!userError) console.error(`${name}: ${err.message}`);
    sendJson(res, userError ? 400 : 502, { error: err.message });
  }
});

server.on("error", (err) => {
  console.error(err.code === "EADDRINUSE" ? `Port ${port} is in use; start with --port <another>.` : err.message);
  process.exit(1);
});

server.listen(port, "127.0.0.1", () => {
  const url = `http://127.0.0.1:${port}/`;
  console.log(`Fixing the listening history of ${site}`);
  console.log(`Open ${url}  (Ctrl+C stops the server)`);
  if (!flags.has("--no-open")) openBrowser(url);
});

// Opens the page in the default browser; if that fails, the printed URL is enough.
function openBrowser(url) {
  const [cmd, args] = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
    : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  try {
    spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true }).on("error", () => {}).unref();
  } catch {
    // no browser to open; the URL is printed above
  }
}

// ---------- The page ----------

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Listening fixes</title>
<style>
:root {
  color-scheme: light dark;
  --bg: #f6f8f8; --panel: #ffffff; --text: #18201f; --muted: #5d6b69; --line: #d9e2e1;
  --accent: #1f9e95; --accent-text: #ffffff; --accent-soft: #e2f5f3;
  --warn: #b25e00; --warn-soft: #fff1dc; --error: #c62f3c; --ok: #1d8a4c; --input: #ffffff;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #111716; --panel: #19211f; --text: #e5eeec; --muted: #94a5a2; --line: #2b3735;
    --accent: #39c5bb; --accent-text: #06201d; --accent-soft: #173a36;
    --warn: #ffb35c; --warn-soft: #3a2a12; --error: #ff7b86; --ok: #5fd68f; --input: #121a19;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0; background: var(--bg); color: var(--text);
  font: 15px/1.45 system-ui, "Segoe UI", "Yu Gothic UI", "Meiryo", "Hiragino Sans", "Noto Sans JP", sans-serif;
}
header { background: var(--panel); border-bottom: 1px solid var(--line); position: sticky; top: 0; z-index: 2; }
.bar { max-width: 1500px; margin: 0 auto; padding: 12px 20px 0; display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 16px; }
h1 { font-size: 19px; margin: 0; }
h1 span { color: var(--accent); }
.site { color: var(--muted); font-size: 13px; }
nav { max-width: 1500px; margin: 0 auto; padding: 8px 20px 0; display: flex; gap: 4px; }
nav button { background: none; border: 0; border-bottom: 3px solid transparent; border-radius: 0; color: var(--muted); padding: 8px 12px; font-weight: 600; }
nav button[aria-selected="true"] { color: var(--text); border-bottom-color: var(--accent); }
nav button:hover { color: var(--text); background: none; }
main { max-width: 1500px; margin: 0 auto; padding: 18px 20px 60px; }
section[hidden] { display: none; }
.toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 14px; margin-bottom: 14px; }
.summary { color: var(--muted); }
button {
  font: inherit; cursor: pointer; border-radius: 6px; padding: 6px 12px;
  border: 1px solid var(--line); background: var(--panel); color: var(--text);
}
button:hover { background: var(--accent-soft); }
button.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-text); font-weight: 600; }
button.primary:hover { filter: brightness(1.08); }
button.danger { color: var(--error); }
button:disabled { opacity: .5; cursor: default; }
input[type="text"], input[type="search"] {
  font: inherit; color: var(--text); background: var(--input); border: 1px solid var(--line);
  border-radius: 6px; padding: 6px 9px; width: 100%; min-width: 0;
}
input:focus-visible, button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
input.unknown { border-color: var(--warn); background: var(--warn-soft); }
input.unknown::placeholder { color: var(--warn); opacity: 1; }
label.check { display: inline-flex; align-items: center; gap: 6px; color: var(--muted); user-select: none; }
.list { display: flex; flex-direction: column; gap: 10px; }
.card { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px; }
.card.saved { border-color: var(--ok); }
.song { display: grid; grid-template-columns: minmax(260px, 1.2fr) minmax(380px, 1.5fr) auto; gap: 8px 18px; align-items: start; }
.current .name { font-weight: 600; overflow-wrap: anywhere; }
.current .name .sep { color: var(--muted); font-weight: 400; }
.meta { color: var(--muted); font-size: 13px; }
.meta b { color: var(--text); font-weight: 600; }
.meta a, .status a { color: var(--accent); }
nav .count { color: var(--muted); font-weight: 400; }
.reasons { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
.reason { font-size: 12px; background: var(--accent-soft); border-radius: 999px; padding: 1px 8px; }
.sent { font-size: 13px; color: var(--muted); margin-top: 6px; overflow-wrap: anywhere; }
.form { display: grid; grid-template-columns: 1fr 1fr; gap: 6px 8px; }
.form label { font-size: 12px; color: var(--muted); display: flex; flex-direction: column; gap: 2px; }
.form .wide { grid-column: 1 / -1; }
.form label.check { flex-direction: row; align-items: center; font-size: 13px; }
.hints { grid-column: 1 / -1; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 13px; }
.hints:empty { display: none; }
.hint { display: inline-block; border: 1px solid var(--accent); border-radius: 12px; padding: 2px 4px 2px 10px; background: var(--accent-soft); line-height: 1.9; }
.hint > * { margin-right: 6px; vertical-align: middle; }
.hint > :last-child { margin-right: 0; }
.hint button { padding: 1px 9px; font-size: 12px; border-radius: 999px; white-space: nowrap; line-height: 1.5; }
.hint .src { color: var(--muted); font-size: 12px; }
.hint a { color: var(--accent); font-size: 12px; white-space: nowrap; }
.hints .none { color: var(--muted); }
.actions { display: flex; flex-direction: column; gap: 6px; min-width: 110px; }
.status { font-size: 13px; grid-column: 1 / -1; min-height: 0; overflow-wrap: anywhere; }
.status:empty { display: none; }
.status.ok { color: var(--ok); }
.status.error { color: var(--error); }
.status.busy { color: var(--muted); }
.listens { margin-top: 8px; border-top: 1px solid var(--line); padding-top: 6px; }
.listens summary { cursor: pointer; color: var(--muted); font-size: 13px; }
.listen { display: flex; gap: 12px; align-items: center; padding: 4px 0; font-size: 13px; border-bottom: 1px dashed var(--line); }
.listen:last-child { border-bottom: 0; }
.listen .when { font-variant-numeric: tabular-nums; color: var(--muted); white-space: nowrap; }
.listen .what { flex: 1; overflow-wrap: anywhere; }
.listen button { padding: 2px 9px; font-size: 13px; }
table { width: 100%; border-collapse: collapse; background: var(--panel); border: 1px solid var(--line); border-radius: 10px; overflow: hidden; }
th, td { text-align: left; padding: 7px 12px; border-bottom: 1px solid var(--line); vertical-align: top; overflow-wrap: anywhere; }
th { font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); font-weight: 600; }
tr:last-child td { border-bottom: 0; }
td.arrow { color: var(--accent); width: 1%; }
td.count { width: 1%; white-space: nowrap; color: var(--muted); font-variant-numeric: tabular-nums; }
.every { color: var(--muted); font-style: italic; }
.empty { color: var(--muted); padding: 20px 0; }
h2.sub { font-size: 16px; margin: 28px 0 4px; }
.note { color: var(--muted); font-size: 13px; max-width: 900px; }
.searchbox { display: flex; gap: 8px; max-width: 640px; flex: 1; }
.filterbox { max-width: 360px; }
.toast { position: fixed; right: 20px; bottom: 20px; max-width: 480px; background: var(--panel); border: 1px solid var(--line); border-left: 4px solid var(--accent); border-radius: 8px; padding: 10px 14px; box-shadow: 0 6px 24px #0003; }
.toast.error { border-left-color: var(--error); }
.toast[hidden] { display: none; }
@media (max-width: 1000px) { .song { grid-template-columns: 1fr; } .actions { flex-direction: row; } }
</style>
</head>
<body>
<header>
  <div class="bar"><h1>Listening history <span>fixes</span></h1><span class="site" id="site"></span></div>
  <nav role="tablist">
    <button role="tab" data-tab="suspicious" aria-selected="true">Suspicious songs</button>
    <button role="tab" data-tab="notfound" aria-selected="false">Not on VocaDB <span class="count" id="notfound-count"></span></button>
    <button role="tab" data-tab="search" aria-selected="false">Search</button>
    <button role="tab" data-tab="aliases" aria-selected="false">Corrections</button>
    <button role="tab" data-tab="clean" aria-selected="false">Clean history</button>
  </nav>
</header>
<main>
  <section id="tab-suspicious">
    <div class="toolbar">
      <button id="reload-suspicious">Reload</button>
      <label class="check"><input type="checkbox" id="show-all"> Show all (not only the 40 most played)</label>
      <button id="unhide" hidden>Show skipped again</button>
      <button id="lookup-all" title="Ask VocaDB and MusicBrainz about every song shown (about one request per second)">Look up all</button>
      <span class="summary" id="suspicious-summary">Loading…</span>
    </div>
    <p class="note">Songs the scrobblers probably split wrongly from a YouTube video title. The fields hold the suggested fix; an orange field means the real artist is unknown and has to be filled in. Saving sets a correction (also for future scrobbles) and applies it to the whole history, like <code>listens.mjs rename-song</code>. “Look up” asks VocaDB (by the YouTube video, else by title) and MusicBrainz; a suggestion fills the fields with “Use”.</p>
    <div class="list" id="suspicious-list"></div>
  </section>

  <section id="tab-notfound" hidden>
    <div class="toolbar">
      <button id="reload-notfound">Reload</button>
      <label class="check"><input type="checkbox" id="notfound-all"> Show all (not only the 40 most played)</label>
      <button id="notfound-lookup-all" title="Ask VocaDB and MusicBrainz about every song shown (about one request per second)">Look up all</button>
      <span class="summary" id="notfound-summary">Loading…</span>
    </div>
    <p class="note">Songs <code>vocadb-sync.mjs</code> looked up but didn't find on VocaDB, most played first: often a video title split wrongly (fix it as under Suspicious songs), else a song VocaDB doesn't know – “Looks right” leaves it out here and under Suspicious songs.</p>
    <p class="note">After a correction is saved, the next vocadb-sync run looks the song up again under its new name.</p>
    <div class="list" id="notfound-list"></div>
  </section>

  <section id="tab-search" hidden>
    <form class="toolbar" id="search-form">
      <div class="searchbox"><input type="search" id="search-text" placeholder="Artist or title (also as sent)…" autocomplete="off"><button class="primary" type="submit">Search</button></div>
      <span class="summary" id="search-summary"></span>
    </form>
    <div class="list" id="search-list"></div>
  </section>

  <section id="tab-aliases" hidden>
    <div class="toolbar">
      <button id="reload-aliases">Reload</button>
      <input type="search" class="filterbox" id="alias-filter" placeholder="Filter…" autocomplete="off">
      <span class="summary" id="alias-summary"></span>
    </div>
    <div id="alias-table"></div>
    <h2 class="sub">Marked as right</h2>
    <p class="note">Songs that look split wrongly but are right; “suspicious” and the weekly recap leave them out.</p>
    <div id="reviewed-table"></div>
  </section>

  <section id="tab-clean" hidden>
    <p class="note">Applies the spelling rules (src/normalize.js) and all corrections to every stored listen and removes duplicates (the same song twice within ±2 minutes). First a preview shows what would change; nothing is written until you confirm.</p>
    <div class="toolbar">
      <button class="primary" id="clean-preview">Preview clean</button>
      <button id="clean-run" hidden>Clean now</button>
      <span class="summary" id="clean-summary"></span>
    </div>
    <div id="clean-result"></div>
  </section>
</main>
<div class="toast" id="toast" role="status" hidden></div>

<script nonce="${NONCE}">
"use strict";
const SECRET = ${JSON.stringify(SECRET)};
const SITE = ${JSON.stringify(site)};
const SHOWN = ${SHOWN};

// ---- helpers ----
async function call(name, body = {}) {
  const res = await fetch("/api/" + name, {
    method: "POST",
    headers: { "content-type": "application/json", "x-fix-ui-secret": SECRET },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({ error: "HTTP " + res.status }));
  if (!res.ok) throw new Error(data.error || "HTTP " + res.status);
  return data;
}

// Builds an element; text always goes in as text, never as HTML.
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key in node && typeof value !== "string") node[key] = value;
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}
const $ = (id) => document.getElementById(id);
const pad = (n) => String(n).padStart(2, "0");
function when(ms) {
  const d = new Date(ms);
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
}
const plural = (n, word) => n + " " + word + (n === 1 ? "" : "s");
const songName = (artist, track) => el("span", { class: "name" }, artist, el("span", { class: "sep" }, " – "), track);

let toastTimer;
function toast(message, isError = false) {
  const t = $("toast");
  t.textContent = message;
  t.className = "toast" + (isError ? " error" : "");
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, isError ? 9000 : 5000);
}
function setStatus(node, kind, text) {
  node.className = "status " + kind;
  node.textContent = text;
}
const cleanText = (c) => c ? " " + plural(c.done.renamed, "listen") + " renamed" + (c.done.removed ? ", " + plural(c.done.removed, "duplicate") + " removed" : "") + "." : "";

// ---- tabs (the open one is kept in the URL hash, so a reload stays on it) ----
const TABS = ["suspicious", "notfound", "search", "aliases", "clean"];
const loaded = new Set();
function showTab(name) {
  if (!TABS.includes(name)) name = "suspicious";
  history.replaceState(null, "", name === "suspicious" ? location.pathname : "#" + name);
  for (const b of document.querySelectorAll("nav button")) b.setAttribute("aria-selected", String(b.dataset.tab === name));
  for (const s of document.querySelectorAll("main section")) s.hidden = s.id !== "tab-" + name;
  if (!loaded.has(name)) {
    loaded.add(name);
    if (name === "aliases") loadAliases();
    if (name === "search") $("search-text").focus();
  }
}
for (const b of document.querySelectorAll("nav button")) b.addEventListener("click", () => showTab(b.dataset.tab));

// ---- the rename form, used by suspicious songs and search results ----
// song: { artist, track }; start: { artist, title, unknownArtist, everySong };
// onSaved(result, { artist, title }) with the name the song has now.
function renameForm(song, start, onSaved) {
  const artist = el("input", { type: "text", value: start.artist, placeholder: start.unknownArtist ? "real artist?" : "", class: start.unknownArtist ? "unknown" : "", spellcheck: "false" });
  const title = el("input", { type: "text", value: start.title, spellcheck: "false" });
  const every = el("input", { type: "checkbox", checked: Boolean(start.everySong) });
  const status = el("div", { class: "status" });
  const save = el("button", { class: "primary" }, "Save");
  const lookup = el("button", { title: "Suggestions from VocaDB / MusicBrainz" }, "Look up");
  const hints = el("div", { class: "hints" });
  const runLookup = async () => {
    lookup.disabled = true;
    hints.replaceChildren(el("span", { class: "none" }, "Asking VocaDB / MusicBrainz…"));
    try {
      const result = await call("lookup", { artist: song.artist, track: song.track, title: title.value, newArtist: artist.value });
      hints.replaceChildren(...result.candidates.map((c) => {
        const fill = (newTitle) => () => {
          artist.value = c.artist;
          title.value = newTitle;
          every.checked = false;
          syncEvery();
          artist.classList.remove("unknown");
        };
        const use = el("button", { class: "primary", onclick: fill(c.title) }, "Use");
        const useOriginal = c.original ? el("button", { title: c.original, onclick: fill(c.original) }, "Use original title") : null;
        return el("span", { class: "hint" },
          el("span", { class: "src" }, c.source + " · " + c.how),
          el("b", {}, c.artist + " – " + c.title),
          c.note ? el("span", { class: "src" }, c.note) : null,
          el("a", { href: c.url, target: "_blank", rel: "noopener noreferrer" }, "open"),
          use, useOriginal);
      }));
      if (!result.candidates.length) hints.append(el("span", { class: "none" }, "VocaDB / MusicBrainz: nothing found" + (result.errors.length ? " (" + result.errors.join("; ") + ")" : "") + "."));
    } catch (err) {
      hints.replaceChildren(el("span", { class: "none" }, "Lookup failed: " + err.message));
    } finally {
      lookup.disabled = false;
    }
  };
  lookup.addEventListener("click", runLookup);
  artist.addEventListener("input", () => artist.classList.toggle("unknown", start.unknownArtist && !artist.value.trim()));
  const syncEvery = () => { title.disabled = every.checked; };
  every.addEventListener("change", syncEvery);
  syncEvery();
  const submit = async () => {
    if (!artist.value.trim()) { artist.focus(); return setStatus(status, "error", "Fill in the artist first."); }
    if (!every.checked && !title.value.trim()) { title.focus(); return setStatus(status, "error", "Fill in the title first."); }
    save.disabled = true;
    setStatus(status, "busy", "Saving and cleaning the history…");
    try {
      const result = await call("rename", { artist: song.artist, track: song.track, newArtist: artist.value, newTrack: title.value, everySong: every.checked });
      setStatus(status, "ok", "Saved: " + result.message + cleanText(result.clean));
      onSaved?.(result, { artist: artist.value.trim(), title: every.checked ? song.track : title.value.trim() });
    } catch (err) {
      setStatus(status, "error", err.message);
      save.disabled = false;
    }
  };
  save.addEventListener("click", submit);
  for (const input of [artist, title]) input.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });
  const form = el("div", { class: "form" },
    el("label", {}, "New artist", artist),
    el("label", {}, "New title", title),
    el("label", { class: "check wide" }, every, "Rename the artist for every song (rename-artist)"),
    hints);
  return { form, save, status, lookup, runLookup };
}

// ---- 1. suspicious songs ----
async function loadSuspicious() {
  const list = $("suspicious-list");
  $("suspicious-summary").textContent = "Loading…";
  try {
    const data = await call("suspicious", { all: $("show-all").checked });
    $("suspicious-summary").textContent = data.found + " of " + data.songs + " songs (" + data.listens + " listens) look split wrongly"
      + (data.hidden ? " · " + data.hidden + " skipped" : "") + (data.reviewed ? " · " + data.reviewed + " marked as right" : "") + (data.more ? " · " + data.more + " more with “Show all”" : "");
    $("unhide").hidden = !data.hidden;
    list.replaceChildren(...data.list.map(suspiciousCard));
    if (!data.list.length) list.append(el("div", { class: "empty" }, data.found ? "Nothing left to look at (the rest is skipped)." : "Nothing suspicious."));
  } catch (err) {
    $("suspicious-summary").textContent = "";
    list.replaceChildren(el("div", { class: "status error" }, "Could not load: " + err.message));
  }
}

function suspiciousCard(s) {
  const card = el("div", { class: "card song" });
  const { form, save, status, lookup, runLookup } = renameForm(s, s.suggestion, () => {
    card.classList.add("saved");
    skip.disabled = true;
    setTimeout(() => card.remove(), 2500);
  });
  const skip = el("button", {}, "Skip / hide");
  skip.addEventListener("click", async () => {
    skip.disabled = true;
    try {
      await call("hide", { artist: s.artist, track: s.track });
      card.remove();
      $("unhide").hidden = false;
    } catch (err) {
      setStatus(status, "error", err.message);
      skip.disabled = false;
    }
  });
  const ok = looksRight(s, card, status);
  card.append(
    el("div", { class: "current" },
      songName(s.artist, s.track),
      el("div", { class: "meta" }, el("b", {}, s.listens + "×"), " · last " + when(s.last)),
      el("div", { class: "reasons" }, s.reasons.map((r) => el("span", { class: "reason" }, r))),
      s.sent.length ? el("div", { class: "sent" }, "Sent as: ", s.sent.map(([a, t], i) => [i ? " · " : "", a + " – " + t])) : null),
    form,
    el("div", { class: "actions" }, save, lookup, ok, skip),
    status);
  card.runLookup = runLookup;
  return card;
}

// The "Looks right" button of a song card: the song stays left out (of suspicious songs, the songs
// not on VocaDB and the weekly recap) until unmarked in the Corrections tab.
function looksRight(s, card, status, onMarked) {
  const ok = el("button", { title: "The names are right: leave this song out from now on (saved, unlike Skip)" }, "Looks right");
  ok.addEventListener("click", async () => {
    ok.disabled = true;
    try {
      await call("markOk", { artist: s.artist, track: s.track });
      card.classList.add("saved");
      setStatus(status, "ok", "Marked as right – left out from now on (undo under Corrections).");
      setTimeout(() => card.remove(), 2000);
      if (loaded.has("aliases")) loadReviewed();
      onMarked?.();
    } catch (err) {
      setStatus(status, "error", err.message);
      ok.disabled = false;
    }
  });
  return ok;
}

// One song after the other: the server asks VocaDB / MusicBrainz at most about once a second anyway.
function lookupAll(button, list) {
  button.addEventListener("click", async () => {
    const cards = [...list.children].filter((c) => c.runLookup);
    button.disabled = true;
    for (const [i, card] of cards.entries()) {
      if (!card.isConnected) continue;
      button.textContent = "Looking up " + (i + 1) + "/" + cards.length + "…";
      await card.runLookup();
    }
    button.textContent = "Look up all";
    button.disabled = false;
  });
}
lookupAll($("lookup-all"), $("suspicious-list"));
$("reload-suspicious").addEventListener("click", loadSuspicious);
$("show-all").addEventListener("change", loadSuspicious);
$("unhide").addEventListener("click", async () => {
  await call("unhideAll").catch((err) => toast(err.message, true));
  loadSuspicious();
});

// ---- 2. not on VocaDB ----
let notFoundLeft = 0;
const showNotFoundCount = () => { $("notfound-count").textContent = "(" + notFoundLeft + ")"; };
async function loadNotFound() {
  const list = $("notfound-list");
  $("notfound-summary").textContent = "Loading…";
  try {
    const data = await call("notFound", { all: $("notfound-all").checked });
    notFoundLeft = data.found;
    showNotFoundCount();
    $("notfound-summary").textContent = data.found + " of " + data.looked + " songs looked up (" + plural(data.listens, "listen") + ") not found on VocaDB"
      + (data.reviewed ? " · " + data.reviewed + " marked as right" : "") + (data.more ? " · " + data.more + " more with “Show all”" : "");
    list.replaceChildren(...data.list.map(notFoundCard));
    if (!data.list.length) list.append(el("div", { class: "empty" }, data.looked ? "Every song looked up so far is on VocaDB (or marked as right)." : "No song looked up yet – run vocadb-sync.mjs first."));
  } catch (err) {
    $("notfound-count").textContent = "";
    $("notfound-summary").textContent = "";
    list.replaceChildren(el("div", { class: "status error" }, "Could not load: " + err.message));
  }
}

function notFoundCard(s) {
  const card = el("div", { class: "card song" });
  const gone = () => { notFoundLeft--; showNotFoundCount(); };
  const { form, save, status, lookup, runLookup } = renameForm(s, { artist: s.artist, title: s.track }, (result, now) => {
    card.classList.add("saved");
    ok.disabled = true;
    gone();
    // The new name has no VocaDB result yet: the next vocadb-sync run looks it up, or this button now.
    const again = el("button", { title: "Look the new name up on VocaDB now and save the result, as vocadb-sync does" }, "Look up on VocaDB again");
    again.addEventListener("click", async () => {
      again.disabled = true;
      setStatus(status, "busy", "Asking VocaDB about " + now.artist + " – " + now.title + "…");
      try {
        const r = await call("vocadbAgain", { artist: now.artist, track: now.title });
        if (r.found) {
          setStatus(status, "ok", "Found on VocaDB (by " + r.how + "): " + (r.voices.join(", ") || "no voice synthesizer")
            + (r.year ? " · " + r.year : "") + (r.genres.length ? " · " + r.genres.join(", ") : "") + " – saved. ");
          status.append(el("a", { href: r.url, target: "_blank", rel: "noopener noreferrer" }, "open"));
        } else {
          setStatus(status, "ok", "Still not on VocaDB as " + r.artist + " – " + r.track + " (saved; vocadb-sync tries again in 30 days).");
        }
      } catch (err) {
        setStatus(status, "error", err.message);
        again.disabled = false;
      }
    });
    actions.append(again);
  });
  const ok = looksRight(s, card, status, gone);
  const actions = el("div", { class: "actions" }, save, lookup, ok);
  card.append(
    el("div", { class: "current" },
      songName(s.artist, s.track),
      el("div", { class: "meta" }, el("b", {}, s.listens + "×"), " · last " + when(s.last),
        s.video ? [" · ", el("a", { href: "https://www.youtube.com/watch?v=" + encodeURIComponent(s.video), target: "_blank", rel: "noopener noreferrer" }, "video")] : null),
      el("div", { class: "meta" }, "Looked up " + when(s.checked)),
      s.sent.length ? el("div", { class: "sent" }, "Sent as: ", s.sent.map(([a, t], i) => [i ? " · " : "", a + " – " + t])) : null),
    form,
    actions,
    status);
  card.runLookup = runLookup;
  return card;
}

lookupAll($("notfound-lookup-all"), $("notfound-list"));
$("reload-notfound").addEventListener("click", loadNotFound);
$("notfound-all").addEventListener("change", loadNotFound);

// ---- 3. search ----
$("search-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = $("search-text").value.trim();
  if (!text) return;
  const list = $("search-list");
  $("search-summary").textContent = "Searching…";
  try {
    const data = await call("find", { text });
    $("search-summary").textContent = plural(data.listens, "listen") + " of " + plural(data.songs.length, "song");
    list.replaceChildren(...data.songs.map(searchCard));
    if (!data.songs.length) list.append(el("div", { class: "empty" }, "Nothing found."));
  } catch (err) {
    $("search-summary").textContent = "";
    list.replaceChildren(el("div", { class: "status error" }, err.message));
  }
});

function searchCard(s) {
  const card = el("div", { class: "card song" });
  const { form, save, status, lookup } = renameForm(s, { artist: s.artist, title: s.track }, () => card.classList.add("saved"));
  const rows = s.listens.map((l) => {
    const del = el("button", { class: "danger" }, "Delete");
    const row = el("div", { class: "listen" },
      el("span", { class: "when" }, when(l.played)),
      el("span", { class: "what" }, "id " + l.played,
        l.sentArtist !== l.artist || l.sentTrack !== l.track ? el("span", { class: "meta" }, "  (sent as: " + l.sentArtist + " – " + l.sentTrack + ")") : null),
      del);
    del.addEventListener("click", async () => {
      if (!confirm("Delete this listen?\\n\\n" + when(l.played) + "  " + l.artist + " – " + l.track)) return;
      del.disabled = true;
      try {
        const result = await call("delete", { listens: [{ played: l.played, artist: l.artist, track: l.track }] });
        if (!result.deleted) throw new Error("Nothing deleted (already gone or renamed?)");
        row.remove();
        toast("Listen deleted.");
      } catch (err) {
        toast(err.message, true);
        del.disabled = false;
      }
    });
    return row;
  });
  card.append(
    el("div", { class: "current" },
      songName(s.artist, s.track),
      el("div", { class: "meta" }, el("b", {}, s.count + "×"), s.listens.length ? " · last " + when(s.listens[0].played) : "")),
    form,
    el("div", { class: "actions" }, save, lookup),
    status,
    el("details", { class: "listens wide", style: "grid-column: 1 / -1" },
      el("summary", {}, plural(s.count, "listen") + (s.more ? " (latest 100 shown)" : "") + " – delete single ones"),
      rows));
  return card;
}

// ---- 4. corrections ----
let aliasRows = [];
async function loadAliases() {
  $("alias-summary").textContent = "Loading…";
  try {
    aliasRows = (await call("aliases")).aliases;
    renderAliases();
    loadReviewed();
  } catch (err) {
    $("alias-summary").textContent = "";
    $("alias-table").replaceChildren(el("div", { class: "status error" }, err.message));
  }
}

function renderAliases() {
  const needle = $("alias-filter").value.trim().toLowerCase();
  const rows = aliasRows.filter((r) => !needle || [r.artist, r.track, r.new_artist, r.new_track].some((v) => (v || "").toLowerCase().includes(needle)));
  $("alias-summary").textContent = needle ? rows.length + " of " + plural(aliasRows.length, "correction") : plural(aliasRows.length, "correction");
  if (!rows.length) return $("alias-table").replaceChildren(el("div", { class: "empty" }, aliasRows.length ? "No correction matches." : "No corrections yet."));
  $("alias-table").replaceChildren(el("table", {},
    el("thead", {}, el("tr", {}, el("th", {}, "Sent / counted as (lower case)"), el("th", {}), el("th", {}, "Counts as"), el("th", {}))),
    el("tbody", {}, rows.map((r) => {
      const remove = el("button", { class: "danger" }, "Remove");
      const tr = el("tr", {},
        el("td", {}, r.artist, r.track ? [" – ", r.track] : el("span", { class: "every" }, "  (every song)")),
        el("td", { class: "arrow" }, "→"),
        // No new artist: the artist keeps its name as sent (the key here is only lower case).
        el("td", {}, r.new_artist ?? el("span", { class: "every" }, "(same artist)"), r.new_track ? " – " + r.new_track : ""),
        el("td", { class: "count" }, remove));
      remove.addEventListener("click", async () => {
        if (!confirm("Remove this correction and clean the history again?\\n\\n" + r.artist + (r.track ? " – " + r.track : " (every song)"))) return;
        remove.disabled = true;
        remove.textContent = "Removing…";
        try {
          const result = await call("unalias", { artist: r.artist, track: r.track });
          aliasRows = aliasRows.filter((x) => x !== r);
          renderAliases();
          toast(result.message + cleanText(result.clean));
        } catch (err) {
          toast(err.message, true);
          remove.disabled = false;
          remove.textContent = "Remove";
        }
      });
      return tr;
    }))));
}
$("alias-filter").addEventListener("input", renderAliases);
$("reload-aliases").addEventListener("click", loadAliases);

// Songs marked as right, below the corrections (loaded with them).
async function loadReviewed() {
  const box = $("reviewed-table");
  try {
    const rows = (await call("reviewed")).reviewed;
    if (!rows.length) return box.replaceChildren(el("div", { class: "empty" }, "None yet – “Looks right” on a suspicious song adds it."));
    box.replaceChildren(el("table", {},
      el("thead", {}, el("tr", {}, el("th", {}, "Song (lower case)"), el("th", {}))),
      el("tbody", {}, rows.map((r) => {
        const unmark = el("button", { class: "danger" }, "Unmark");
        const tr = el("tr", {}, el("td", {}, r.artist + " – " + r.track), el("td", { class: "count" }, unmark));
        unmark.addEventListener("click", async () => {
          unmark.disabled = true;
          try {
            toast((await call("unmarkOk", { artist: r.artist, track: r.track })).message + " It shows up under Suspicious songs again.");
            tr.remove();
          } catch (err) {
            toast(err.message, true);
            unmark.disabled = false;
          }
        });
        return tr;
      }))));
  } catch (err) {
    box.replaceChildren(el("div", { class: "status error" }, err.message));
  }
}

// ---- 5. clean ----
function renderPlan(plan) {
  const parts = [];
  if (plan.renamed.length) {
    parts.push(el("table", {},
      el("thead", {}, el("tr", {}, el("th", {}, "Now"), el("th", {}), el("th", {}, "Becomes"), el("th", {}, "Listens"))),
      el("tbody", {}, plan.renamed.map((r) => el("tr", {},
        el("td", {}, r.from.artist + " – " + r.from.track), el("td", { class: "arrow" }, "→"),
        el("td", {}, r.to.artist + " – " + r.to.track), el("td", { class: "count" }, r.count + "×"))))));
    if (plan.songs > plan.renamed.length) parts.push(el("p", { class: "note" }, "… and " + (plan.songs - plan.renamed.length) + " more songs"));
  }
  if (plan.duplicateList.length) {
    parts.push(el("h3", {}, "Duplicates to remove"), el("table", {},
      el("tbody", {}, plan.duplicateList.map((d) => el("tr", {}, el("td", { class: "count" }, when(d.played)), el("td", {}, d.artist + " – " + d.track))))));
    if (plan.duplicates > plan.duplicateList.length) parts.push(el("p", { class: "note" }, "… and " + (plan.duplicates - plan.duplicateList.length) + " more"));
  }
  $("clean-result").replaceChildren(...parts);
}
const planText = (p) => p.checked + " listens checked: " + p.renames + " to rename (" + plural(p.songs, "song") + "), " + plural(p.duplicates, "duplicate") + " to remove.";

$("clean-preview").addEventListener("click", async () => {
  const button = $("clean-preview");
  button.disabled = true;
  $("clean-run").hidden = true;
  $("clean-summary").textContent = "Checking the whole history…";
  try {
    const plan = await call("clean", { dryRun: true });
    $("clean-summary").textContent = planText(plan);
    renderPlan(plan);
    $("clean-run").hidden = !(plan.renames || plan.duplicates);
  } catch (err) {
    $("clean-summary").textContent = "Error: " + err.message;
  }
  button.disabled = false;
});

$("clean-run").addEventListener("click", async () => {
  if (!confirm("Clean the whole history now? The names as sent are kept, so this can be changed again later.")) return;
  const button = $("clean-run");
  button.disabled = true;
  $("clean-summary").textContent = "Cleaning…";
  try {
    const result = await call("clean", { dryRun: false });
    $("clean-summary").textContent = "Done:" + cleanText(result);
    $("clean-result").replaceChildren();
    button.hidden = true;
  } catch (err) {
    $("clean-summary").textContent = "Error: " + err.message;
  }
  button.disabled = false;
});

$("site").textContent = SITE;
loadSuspicious();
loadNotFound(); // at once too, for the count in its tab (the server loads the history once for both)
showTab(location.hash.slice(1));
</script>
</body>
</html>
`;
