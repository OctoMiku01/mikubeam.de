// Music for the "right now" box and "Top songs this week", without Last.fm: the owner's scrobbler
// apps (Pano Scrobbler on Android, Web Scrobbler in the browser) send every song straight here
// through a small ListenBrainz-compatible API, protected by the secret SCROBBLE_TOKEN:
//   GET  /1/validate-token   – the apps check the token when it is entered
//   POST /1/submit-listens   – "playing_now" when a song starts, "single"/"import" once it counts as played
// The current song is a single row in D1 (table nowplaying), every played song a row in listens.
// Songs are counted under a cleaned-up name (normalize.js: no guest artists, no "(feat. …)", own
// corrections from the table aliases); listens keeps the name as sent in raw_artist / raw_track
// (NULL when nothing changed), so the rules can be applied again later. Tables are created on first
// use; the raw columns are added to an older listens table when first needed.
// For the owner's scripts (separate MUSIC_ADMIN_TOKEN): GET /1/user/<name>/listens (backup), and /1/admin/…
// (see admin() below) to correct the history.

import { sameSecret } from "./presence.js";
import { aliasKey, aliasMap, cleanSong } from "./normalize.js";
import { songKey } from "./covers.js";
import { rangeAgo, yearAgoResult, yearAgoStatement } from "./yearago.js";

const MAX_BODY = 64 * 1024;
const MAX_LISTENS = 100;
// A song without a known length counts as playing for this long after it started.
const UNKNOWN_LENGTH_MS = 8 * 60 * 1000;
// Slack after the end of a song (short pauses, slow apps) before it no longer counts as playing.
const GRACE_MS = 60 * 1000;
const WEEK_MS = 7 * 86_400_000;
// Name the apps show for the account after checking the token.
export const USER_NAME = "mikubeam";

const SETUP = [
  "CREATE TABLE IF NOT EXISTS nowplaying (id INTEGER PRIMARY KEY CHECK (id = 1), artist TEXT NOT NULL, track TEXT NOT NULL, album TEXT, duration INTEGER, url TEXT, started INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS listens (played INTEGER NOT NULL, artist TEXT NOT NULL, track TEXT NOT NULL, album TEXT, duration INTEGER, url TEXT, raw_artist TEXT, raw_track TEXT, PRIMARY KEY (played, artist, track))",
  // Own corrections: artist and track (lower case, "" = every song of the artist) → new names (NULL = keep).
  "CREATE TABLE IF NOT EXISTS aliases (artist TEXT NOT NULL, track TEXT NOT NULL DEFAULT '', new_artist TEXT, new_track TEXT, PRIMARY KEY (artist, track))",
  // Songs checked and found right although they look misparsed (lower case), so "suspicious" and
  // the weekly recap leave them out.
  "CREATE TABLE IF NOT EXISTS reviewed (artist TEXT NOT NULL, track TEXT NOT NULL, PRIMARY KEY (artist, track))",
  // Facts from VocaDB per song, written by scripts/vocadb-sync.mjs (the worker never asks VocaDB):
  // its song id and the VocaDB id of the artist (both NULL = not found there), when it was looked
  // up, and the voice synthesizers singing it. artist/track are lower(…) of the stored names, so
  // they join with listens directly.
  "CREATE TABLE IF NOT EXISTS song_meta (artist TEXT NOT NULL, track TEXT NOT NULL, vocadb_id INTEGER, artist_id INTEGER, checked INTEGER NOT NULL, year INTEGER, PRIMARY KEY (artist, track))",
  "CREATE TABLE IF NOT EXISTS song_voices (artist TEXT NOT NULL, track TEXT NOT NULL, voice TEXT NOT NULL, PRIMARY KEY (artist, track, voice))",
  // Genres per song (VocaDB tags of the category "Genres", the most voted ones).
  "CREATE TABLE IF NOT EXISTS song_genres (artist TEXT NOT NULL, track TEXT NOT NULL, genre TEXT NOT NULL, PRIMARY KEY (artist, track, genre))",
  // Frozen snapshots of completed year reviews (/music/<year>), so past years cost 1 row read instead of scanning listens.
  "CREATE TABLE IF NOT EXISTS year_reviews (year INTEGER PRIMARY KEY, version INTEGER NOT NULL, data TEXT NOT NULL, saved INTEGER NOT NULL)",
];
// Indexes for the pages of one artist, song or voice. Without them every such query read all of
// listens; with crawlers walking through the hundreds of song and artist pages that used up D1's
// 5 million rows read per day (06.12.2026). COLLATE NOCASE folds only ASCII letters, exactly like
// lower() everywhere else, so "artist = ?1 COLLATE NOCASE" finds the same listens as
// "lower(artist) = lower(?1)". An index on lower(artist) would not do: SQLite then uses it for every
// GROUP BY lower(artist), lower(track) and reads all listens instead of only the asked time range.
const INDEXES = [
  "CREATE INDEX IF NOT EXISTS listens_song ON listens (artist COLLATE NOCASE, track COLLATE NOCASE, played)",
  "CREATE INDEX IF NOT EXISTS song_voices_voice ON song_voices (voice COLLATE NOCASE)",
  "CREATE INDEX IF NOT EXISTS song_totals_plays ON song_totals (plays DESC, last DESC)",
  "CREATE INDEX IF NOT EXISTS song_totals_first ON song_totals (first)",
];

// Local time (Europe/Berlin) in SQL: UTC +1 h, +2 h from April to September. Summer time really
// starts and ends in the last week of March and October; an hour off there doesn't matter here.
// localOf(column) for any column or trigger value (NEW.played), LOCAL for listens.played.
const localOf = (col) => `(${col} + 3600000 + CASE WHEN CAST(strftime('%m', ${col} / 1000, 'unixepoch') AS INTEGER) BETWEEN 4 AND 9 THEN 3600000 ELSE 0 END)`;
const LOCAL = localOf("played");
// Local hour number since 1970 (hour / 24 = local day number, hour % 24 = hour of the day).
const hourOf = (col) => `CAST(${localOf(col)} / 3600000 AS INTEGER)`;

// ---- Running totals, so the whole history never has to be read for one page ----
// song_totals: one row per song (lower() of the names, like song_meta) with its plays, listening
// time, first and latest play, and the spelling and link of the latest play (what the lists show).
// play_hours: plays per local hour, for the all-time charts and the listening streak.
// Both are kept right by triggers on listens, so every way of changing listens (scrobbles, imports,
// the correction scripts through /1/admin/…) updates them without knowing about them. A trigger
// counts the changed song and hour anew from listens (through listens_song and the primary key)
// instead of adding ±1: that stays right even where SQLite deletes rows without firing a trigger
// (UPDATE OR REPLACE), and a mistake heals with the next change.
const TOTALS_TABLES = [
  "CREATE TABLE IF NOT EXISTS song_totals (artist TEXT NOT NULL, track TEXT NOT NULL, plays INTEGER NOT NULL, ms INTEGER NOT NULL, timed INTEGER NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL, name_artist TEXT NOT NULL, name_track TEXT NOT NULL, url TEXT, PRIMARY KEY (artist, track))",
  "CREATE TABLE IF NOT EXISTS play_hours (hour INTEGER PRIMARY KEY, plays INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS flags (name TEXT PRIMARY KEY, until INTEGER NOT NULL)",
];
const recountSong = (x) => `
    DELETE FROM song_totals WHERE artist = lower(${x}.artist) AND track = lower(${x}.track);
    INSERT INTO song_totals (artist, track, plays, ms, timed, first, last, name_artist, name_track, url)
      SELECT lower(${x}.artist), lower(${x}.track), a.plays, a.ms, a.timed, a.first, a.last, l.artist, l.track, l.url
      FROM (SELECT COUNT(*) AS plays, COALESCE(SUM(duration), 0) AS ms, COUNT(duration) AS timed, MIN(played) AS first, MAX(played) AS last
            FROM listens WHERE artist = ${x}.artist COLLATE NOCASE AND track = ${x}.track COLLATE NOCASE) a
      JOIN listens l ON l.played = a.last AND l.artist = ${x}.artist COLLATE NOCASE AND l.track = ${x}.track COLLATE NOCASE
      WHERE a.plays > 0 LIMIT 1;`;
// Listens of the same local hour lie within 2 hours of each other (the offset changes by an hour
// between months), so the primary key narrows the count to a few rows.
const recountHour = (x) => `
    DELETE FROM play_hours WHERE hour = ${hourOf(`${x}.played`)};
    INSERT INTO play_hours (hour, plays)
      SELECT ${hourOf(`${x}.played`)}, COUNT(*) FROM listens
      WHERE played BETWEEN ${x}.played - 7200000 AND ${x}.played + 7200000 AND ${hourOf("played")} = ${hourOf(`${x}.played`)}
      HAVING COUNT(*) > 0;`;
const TRIGGERS = [
  `CREATE TRIGGER IF NOT EXISTS listens_totals_insert AFTER INSERT ON listens BEGIN${recountSong("NEW")}${recountHour("NEW")}
  END`,
  `CREATE TRIGGER IF NOT EXISTS listens_totals_delete AFTER DELETE ON listens BEGIN${recountSong("OLD")}${recountHour("OLD")}
  END`,
  `CREATE TRIGGER IF NOT EXISTS listens_totals_update AFTER UPDATE ON listens BEGIN${recountSong("OLD")}${recountSong("NEW")}${recountHour("OLD")}${recountHour("NEW")}
  END`,
];
// Filling both tables once from the whole history (after the triggers exist, so nothing is missed).
// Bump the flag's version when the tables or the triggers' counting change: they are filled anew.
const TOTALS_FLAG = "totals-v1";
const BACKFILL = [
  "DELETE FROM song_totals",
  `INSERT INTO song_totals (artist, track, plays, ms, timed, first, last, name_artist, name_track, url)
    SELECT a, t, plays, ms, timed, first, last, artist, track, url FROM (
      SELECT lower(artist) AS a, lower(track) AS t, artist, track, url,
        COUNT(*) OVER w AS plays, COALESCE(SUM(duration) OVER w, 0) AS ms, COUNT(duration) OVER w AS timed,
        MIN(played) OVER w AS first, MAX(played) OVER w AS last,
        ROW_NUMBER() OVER (PARTITION BY lower(artist), lower(track) ORDER BY played DESC) AS rn
      FROM listens WINDOW w AS (PARTITION BY lower(artist), lower(track))
    ) WHERE rn = 1`,
  "DELETE FROM play_hours",
  `INSERT INTO play_hours (hour, plays) SELECT ${hourOf("played")} AS h, COUNT(*) FROM listens GROUP BY h`,
];
const READ_TOTALS_FLAG = "SELECT until FROM flags WHERE name = ?1";
const WRITE_TOTALS_FLAG = "INSERT INTO flags (name, until) VALUES (?1, ?2) ON CONFLICT(name) DO UPDATE SET until = excluded.until";

// Tables, indexes and triggers, and the running totals filled once. Called by the cron job before
// anything else and by every request that reads the totals; once per worker instance it costs one
// lookup of the flag (the full setup only runs while the flag is missing).
let schemaReady = null;
export function ensureSchema(env) {
  if (!env.DB) return Promise.resolve();
  schemaReady ??= setUpSchema(env.DB).catch((err) => {
    schemaReady = null; // try again with the next call
    throw err;
  });
  return schemaReady;
}

async function setUpSchema(db) {
  const flag = await db.prepare(READ_TOTALS_FLAG).bind(TOTALS_FLAG).first().catch(() => null);
  if (flag) return;
  await db.batch([...SETUP, ...TOTALS_TABLES, ...INDEXES, ...TRIGGERS].map((sql) => db.prepare(sql)));
  await db.batch([...BACKFILL.map((sql) => db.prepare(sql)), db.prepare(WRITE_TOTALS_FLAG).bind(TOTALS_FLAG, Date.now())]);
  console.log("Running totals (song_totals, play_hours) filled from listens");
}
// song_meta tables from before the release year get the column on first use.
const ADD_YEAR = "ALTER TABLE song_meta ADD COLUMN year INTEGER";
// listens tables from before the cleaned-up names get the columns for the names as sent.
const ADD_RAW = ["ALTER TABLE listens ADD COLUMN raw_artist TEXT", "ALTER TABLE listens ADD COLUMN raw_track TEXT"];
const READ_NOW = "SELECT artist, track, album, duration, url, started FROM nowplaying WHERE id = 1";
const WRITE_NOW = "INSERT INTO nowplaying (id, artist, track, album, duration, url, started) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(id) DO UPDATE SET artist = excluded.artist, track = excluded.track, album = excluded.album, duration = excluded.duration, url = excluded.url, started = excluded.started";
// The same listen sent twice is stored once: a retry, both apps scrobbling the same song, or an
// imported Last.fm history overlapping with songs already here (same song within ±2 minutes).
const ADD_LISTEN = `INSERT OR IGNORE INTO listens (played, artist, track, album, duration, url, raw_artist, raw_track)
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 WHERE NOT EXISTS (
    SELECT 1 FROM listens WHERE played BETWEEN ?1 - 120000 AND ?1 + 120000 AND lower(artist) = lower(?2) AND lower(track) = lower(?3))`;
const LAST_LISTEN = "SELECT artist, track, album, duration, url, played FROM listens ORDER BY played DESC LIMIT 1";
// Spellings of a song are counted together; artist, track and link then come from its latest
// listen (SQLite takes bare columns from the row that MAX() picked).
const TOP = "SELECT artist, track, url, COUNT(*) AS plays, MAX(played) AS last FROM listens WHERE played >= ?1 GROUP BY lower(artist), lower(track) ORDER BY plays DESC, last DESC LIMIT ?2";

// Runs a query; if a table or a newer column is missing, creates it and tries again. Up to three
// fixes in a row, as one query can hit several (a new table and a column added to an old one).
async function withTables(db, query) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await query();
    } catch (err) {
      if (attempt >= 3) throw err;
      if (/no such table/i.test(err.message)) {
        await db.batch([...SETUP, ...TOTALS_TABLES, ...INDEXES, ...TRIGGERS].map((sql) => db.prepare(sql)));
      } else if (/raw_(artist|track)/i.test(err.message)) {
        // One ALTER at a time: the other column may already be there.
        for (const sql of ADD_RAW) await db.prepare(sql).run().catch(() => {});
      } else if (/no such column: (?:m\.)?year\b|has no column named year\b/i.test(err.message)) {
        await db.prepare(ADD_YEAR).run().catch(() => {});
      } else {
        throw err;
      }
    }
  }
}

const READ_ALIASES = "SELECT artist, track, new_artist, new_track FROM aliases";
const loadAliases = async (db) => aliasMap((await withTables(db, () => db.prepare(READ_ALIASES).all())).results);

// Songs link to YouTube: straight to the video when the scrobbler sent where the song was played
// (Web Scrobbler on YouTube / YouTube Music sends origin_url), otherwise to a YouTube search for it
// (Pano Scrobbler sends no link).
const YOUTUBE_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"]);

// A YouTube or YouTube Music video link, reduced to its video ID (no playlist or tracking
// parameters); anything else gives null.
function youtubeUrl(value) {
  try {
    const u = new URL(String(value));
    if (u.protocol !== "https:" || !YOUTUBE_HOSTS.has(u.hostname)) return null;
    const id = u.hostname === "youtu.be" ? u.pathname.slice(1) : u.searchParams.get("v");
    if (!/^[\w-]{11}$/.test(id ?? "")) return null;
    const host = u.hostname === "music.youtube.com" ? "music.youtube.com" : "www.youtube.com";
    return `https://${host}/watch?v=${id}`;
  } catch {
    return null;
  }
}

// The video ID of a stored YouTube (Music) link, for its thumbnail; null for search links.
export const videoId = (url) => /^https:\/\/(?:music|www)\.youtube\.com\/watch\?v=([\w-]{11})$/.exec(url ?? "")?.[1] ?? null;

export const songUrl = (artist, track, url) =>
  url || `https://www.youtube.com/results?search_query=${encodeURIComponent(`${artist} ${track}`)}`;

// ---------- ListenBrainz API for the scrobbler apps ----------

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
};
const reply = (status, body, { cors = true } = {}) => Response.json(body, {
  status,
  headers: { ...(cors ? CORS : {}), "cache-control": "no-store", "x-content-type-options": "nosniff" },
});
const error = (status, message, opts) => reply(status, { code: status, error: message }, opts);

function extractToken(request, { allowQuery = false } = {}) {
  const auth = request.headers.get("authorization") || "";
  const match = auth.match(/^(?:token|bearer)\s+(.+)$/i);
  if (match?.[1]) return match[1].trim();
  return allowQuery ? (new URL(request.url).searchParams.get("token") || "").trim() : "";
}

// Web Scrobbler sends "Authorization: Token …", Pano Scrobbler "token …"; old clients use ?token= on validate-token.
async function validScrobbleToken(request, env, { allowQuery = false } = {}) {
  const token = extractToken(request, { allowQuery });
  return Boolean(token) && sameSecret(token, env.SCROBBLE_TOKEN);
}

// Strict token split: /1/admin/* and /1/user/*/listens only accept MUSIC_ADMIN_TOKEN (fail closed if unset).
// Never accepts ?token= in the query string.
async function validAdminToken(request, env) {
  const token = extractToken(request, { allowQuery: false });
  if (!token || !env.MUSIC_ADMIN_TOKEN) return false;
  return sameSecret(token, env.MUSIC_ADMIN_TOKEN);
}

const text = (value, max = 256) => {
  const s = String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return s ? s.slice(0, max) : null;
};

// Length in ms: Pano Scrobbler sends duration_ms, Web Scrobbler duration (seconds). null = unknown.
function length(info) {
  const ms = Number(info?.duration_ms) || Number(info?.duration) * 1000;
  return Number.isFinite(ms) && ms >= 5_000 && ms <= 3 * 60 * 60 * 1000 ? Math.round(ms) : null;
}

// ListenBrainz sends seconds; milliseconds are accepted too. Times in the future or before
// 2002 (Last.fm's launch) are nonsense.
function time(value, now) {
  let t = Number(value);
  if (!Number.isFinite(t) || t <= 0) return null;
  if (t < 1e11) t *= 1000;
  return t > 1.01e12 && t <= now + 5 * 60_000 ? Math.round(t) : null;
}

// A song as sent, with the name it is counted under (artist, track) and the name as sent
// (rawArtist, rawTrack; null when the same).
function song(item, aliases) {
  const meta = item?.track_metadata;
  const sentArtist = text(meta?.artist_name);
  const sentTrack = text(meta?.track_name);
  if (!sentArtist || !sentTrack) return null;
  const { artist, track } = cleanSong(sentArtist, sentTrack, aliases);
  const info = meta?.additional_info;
  return {
    artist, track,
    rawArtist: artist === sentArtist ? null : sentArtist,
    rawTrack: track === sentTrack ? null : sentTrack,
    album: text(meta?.release_name), duration: length(info), url: youtubeUrl(info?.origin_url),
  };
}

// The stored current song, with whether it is still playing.
const asNow = (row, now) => row && {
  ...row,
  playing: now < row.started + (row.duration || UNKNOWN_LENGTH_MS) + GRACE_MS,
};

// /1/... requests from the scrobbler apps. onNowPlaying(artist, track, url) is told about a new song,
// so its cover can be looked up before the first visitor asks.
export async function listenBrainz(request, env, { onNowPlaying, isOwner } = {}) {
  const { pathname } = new URL(request.url);
  if (!env.SCROBBLE_TOKEN && !env.MUSIC_ADMIN_TOKEN || !env.DB) return new Response("Not Found", { status: 404 });
  if (request.method === "OPTIONS") {
    if (pathname === "/1/validate-token" || pathname === "/1/submit-listens") {
      return new Response(null, { status: 204, headers: CORS });
    }
    return new Response(null, { status: 204 });
  }

  if (pathname === "/1/validate-token" && request.method === "GET") {
    return (await validScrobbleToken(request, env, { allowQuery: true }))
      ? reply(200, { code: 200, message: "Token valid.", valid: true, user_name: USER_NAME })
      : reply(401, { code: 401, message: "Token invalid.", valid: false });
  }
  if (pathname === `/1/user/${USER_NAME}/listens` && request.method === "GET") return readListens(request, env, isOwner);
  if (pathname.startsWith("/1/admin/")) return admin(request, env, pathname.slice("/1/admin/".length), isOwner);
  if (pathname !== "/1/submit-listens") return error(404, "Not found");
  if (request.method !== "POST") return error(405, "Method not allowed");
  if (!(await validScrobbleToken(request, env))) return error(401, "Invalid authorization token.");

  if (Number(request.headers.get("content-length") || 0) > MAX_BODY) return error(413, "Payload too large");
  const raw = await request.text();
  if (raw.length > MAX_BODY) return error(413, "Payload too large");
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return error(400, "Invalid JSON");
  }
  const type = body?.listen_type;
  const items = Array.isArray(body?.payload) ? body.payload.slice(0, MAX_LISTENS) : [];
  if (!["playing_now", "single", "import"].includes(type) || !items.length) return error(400, "Invalid listen");
  const now = Date.now();
  const db = env.DB;
  const aliases = await loadAliases(db);

  if (type === "playing_now") {
    const current = song(items[0], aliases);
    if (!current) return error(400, "Missing artist_name or track_name");
    // The same song again while it is still running (resumed after a pause) keeps its start time,
    // so the progress bar in Discord stays right. Once it has run out, it starts anew (repeat).
    const prev = await withTables(db, () => db.prepare(READ_NOW).first());
    const same = prev && prev.artist === current.artist && prev.track === current.track
      && prev.duration && now < prev.started + prev.duration - 10_000;
    const started = same ? prev.started : now;
    await withTables(db, () => db.prepare(WRITE_NOW)
      .bind(current.artist, current.track, current.album, current.duration, current.url, started).run());
    if (!same) onNowPlaying?.(current.artist, current.track, songUrl(current.artist, current.track, current.url));
    return reply(200, { status: "ok" });
  }

  const listens = items
    .map((item) => ({ ...song(item, aliases), played: time(item?.listened_at, now) }))
    .filter((l) => l.artist && l.played);
  if (!listens.length) return error(400, "Missing artist_name, track_name or listened_at");
  await withTables(db, () => db.batch(listens.map((l) =>
    db.prepare(ADD_LISTEN).bind(l.played, l.artist, l.track, l.album, l.duration, l.url, l.rawArtist, l.rawTrack))));
  return reply(200, { status: "ok" });
}

// GET /1/user/<name>/listens?count=&max_ts=&min_ts= – the stored listens, newest first, in
// ListenBrainz's format, for backups (scripts/backup-listens.mjs). Unlike ListenBrainz it needs
// MUSIC_ADMIN_TOKEN (or the owner's login cookie): the full history is not public. max_ts and
// min_ts (seconds) are exclusive; to page back, pass the oldest listened_at of a page as the next
// max_ts. At most 1000 per request.
// The names as sent: a restored backup is cleaned up again with the rules of that time.
const LIST_LISTENS = "SELECT played, COALESCE(raw_artist, artist) AS artist, COALESCE(raw_track, track) AS track, album, duration, url FROM listens WHERE played < ?1 AND played > ?2 ORDER BY played DESC LIMIT ?3";

// Also the owner's backup export on /admin/status (login cookie instead of the token).
async function readListens(request, env, isOwner) {
  if (!(await validAdminToken(request, env)) && !(await ownerSession(request, isOwner))) return error(401, "Invalid authorization token.", { cors: false });
  const params = new URL(request.url).searchParams;
  const count = Math.min(1000, Math.max(1, Math.floor(Number(params.get("count")) || 100)));
  const maxTs = Number(params.get("max_ts")) || 0;
  const minTs = Number(params.get("min_ts")) || 0;
  const db = env.DB;
  const { results } = await withTables(db, () => db.prepare(LIST_LISTENS)
    .bind(maxTs > 0 ? maxTs * 1000 : Number.MAX_SAFE_INTEGER, minTs > 0 ? minTs * 1000 + 999 : -1, count).all());
  const listens = results.map((r) => {
    const info = {
      ...(r.duration ? { duration_ms: r.duration } : {}),
      ...(r.url ? { origin_url: r.url } : {}),
    };
    return {
      listened_at: Math.floor(r.played / 1000),
      track_metadata: {
        artist_name: r.artist,
        track_name: r.track,
        ...(r.album ? { release_name: r.album } : {}),
        ...(Object.keys(info).length ? { additional_info: info } : {}),
      },
    };
  });
  // The first page of a full backup (newest first, no max_ts): remembered for /admin/status.
  if (!maxTs && !minTs) {
    await db.prepare("INSERT INTO flags (name, until) VALUES ('backup-read', ?1) ON CONFLICT(name) DO UPDATE SET until = excluded.until")
      .bind(Date.now()).run().catch(() => {});
  }
  return reply(200, { payload: { count: listens.length, user_id: USER_NAME, listens } }, { cors: false });
}

// /1/admin/… for scripts/listens.mjs, protected by MUSIC_ADMIN_TOKEN (or the owner's login cookie).
// The worker only reads and writes rows;
// the script works out what to change (it applies normalize.js to the whole history), so no
// request needs more than a little CPU time.
//   GET  listens?after=<json [played, artist, track]>&count=  – stored listens in order, at most
//        1000: [[played, artist, track, rawArtist, rawTrack, url], …]; pass the last row as the next
//        "after" (url: the YouTube link, so the scripts can look a song up by its video on VocaDB)
//   POST update  { changes: [{ played, artist, track, newArtist, newTrack }] } – renames listens,
//        keeps the name as sent, and copies the stored cover to the new name (no new search)
//   POST delete  { listens: [{ played, artist, track }] }
//   GET  aliases – the corrections; POST aliases { set: [{ artist, track, newArtist, newTrack }],
//        remove: [{ artist, track }] } (track "" = every song of the artist)
//   GET  reviewed – songs marked as right; POST reviewed { set: [{ artist, track }], remove: […] }
//   GET  meta – [{ artist, track, vocadb_id, checked }] of the songs looked up on VocaDB;
//   POST meta { set: [{ artist, track, vocadbId, artistId, voices: [names], year, genres: [names] }] }
//        (at most 50 songs, 8 voices / 5 genres each) – replaces what is stored for those songs
const ADMIN_MAX = 100;
const ADMIN_LIST = "SELECT played, artist, track, raw_artist, raw_track, url FROM listens WHERE (played, artist, track) > (?1, ?2, ?3) ORDER BY played, artist, track LIMIT ?4";
const ADMIN_UPDATE = `UPDATE OR REPLACE listens SET artist = ?4, track = ?5,
  raw_artist = NULLIF(COALESCE(raw_artist, artist), ?4), raw_track = NULLIF(COALESCE(raw_track, track), ?5)
  WHERE played = ?1 AND artist = ?2 AND track = ?3`;
const ADMIN_COPY_COVER = "INSERT OR IGNORE INTO covers (song, url, wide, checked) SELECT ?2, url, wide, checked FROM covers WHERE song = ?1 AND url IS NOT NULL";
const ADMIN_DELETE = "DELETE FROM listens WHERE played = ?1 AND artist = ?2 AND track = ?3";
const ALIAS_SET = "INSERT INTO aliases (artist, track, new_artist, new_track) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(artist, track) DO UPDATE SET new_artist = excluded.new_artist, new_track = excluded.new_track";
const ALIAS_REMOVE = "DELETE FROM aliases WHERE artist = ?1 AND track = ?2";
export const READ_REVIEWED = "SELECT artist, track FROM reviewed";
const REVIEWED_SET = "INSERT OR IGNORE INTO reviewed (artist, track) VALUES (?1, ?2)";
const REVIEWED_REMOVE = "DELETE FROM reviewed WHERE artist = ?1 AND track = ?2";
const READ_META = "SELECT artist, track, vocadb_id, checked FROM song_meta";
const META_SET = `INSERT INTO song_meta (artist, track, vocadb_id, artist_id, checked, year) VALUES (lower(?1), lower(?2), ?3, ?4, ?5, ?6)
  ON CONFLICT(artist, track) DO UPDATE SET vocadb_id = excluded.vocadb_id, artist_id = excluded.artist_id, checked = excluded.checked, year = excluded.year`;
const VOICES_CLEAR = "DELETE FROM song_voices WHERE artist = lower(?1) AND track = lower(?2)";
const VOICE_ADD = "INSERT OR IGNORE INTO song_voices (artist, track, voice) VALUES (lower(?1), lower(?2), ?3)";
const GENRES_CLEAR = "DELETE FROM song_genres WHERE artist = lower(?1) AND track = lower(?2)";
const GENRE_ADD = "INSERT OR IGNORE INTO song_genres (artist, track, genre) VALUES (lower(?1), lower(?2), ?3)";
const META_MAX = 50;
const VOICES_MAX = 8;
const GENRES_MAX = 5;
const releaseYear = (v) => (Number.isInteger(v) && v >= 1950 && v <= new Date().getUTCFullYear() + 1 ? v : null);
const optionalId = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null);

// The scripts send the token; the owner's page /admin/music (scripts/lib/fix-page.mjs in the
// browser) sends the login cookie instead – accepted only from a page of this site itself.
// isOwner() checks the login (auth.js, passed in by worker.js).
async function ownerSession(request, isOwner) {
  if (request.headers.get("sec-fetch-site") !== "same-origin") return false;
  if (request.method === "POST" && request.headers.get("origin") !== new URL(request.url).origin) return false;
  return Boolean(await isOwner?.());
}

async function admin(request, env, action, isOwner) {
  const noCors = { cors: false };
  if (!(await validAdminToken(request, env)) && !(await ownerSession(request, isOwner))) return error(401, "Invalid authorization token.", noCors);
  const db = env.DB;
  if (request.method === "GET" && action === "listens") {
    const params = new URL(request.url).searchParams;
    let after;
    try {
      after = JSON.parse(params.get("after") || "[-1, \"\", \"\"]");
    } catch {
      return error(400, "Invalid after", noCors);
    }
    if (!Array.isArray(after)) return error(400, "Invalid after", noCors);
    const count = Math.min(1000, Math.max(1, Math.floor(Number(params.get("count")) || 1000)));
    const { results } = await withTables(db, () => db.prepare(ADMIN_LIST)
      .bind(Number(after[0]) || -1, String(after[1] ?? ""), String(after[2] ?? ""), count).all());
    return reply(200, { listens: results.map((r) => [r.played, r.artist, r.track, r.raw_artist, r.raw_track, r.url]) }, noCors);
  }
  if (request.method === "GET" && action === "aliases") {
    const { results } = await withTables(db, () => db.prepare(READ_ALIASES).all());
    return reply(200, { aliases: results }, noCors);
  }
  if (request.method === "GET" && action === "reviewed") {
    const { results } = await withTables(db, () => db.prepare(READ_REVIEWED).all());
    return reply(200, { reviewed: results }, noCors);
  }
  if (request.method === "GET" && action === "meta") {
    const { results } = await withTables(db, () => db.prepare(READ_META).all());
    return reply(200, { meta: results }, noCors);
  }
  if (request.method !== "POST" || !["update", "delete", "aliases", "reviewed", "meta"].includes(action)) return error(404, "Not found", noCors);

  if (Number(request.headers.get("content-length") || 0) > MAX_BODY) return error(413, "Payload too large", noCors);
  const raw = await request.text();
  if (raw.length > MAX_BODY) return error(413, "Payload too large", noCors);
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return error(400, "Invalid JSON", noCors);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return error(400, "Invalid JSON", noCors);
  const list = (value) => (Array.isArray(value) ? value.slice(0, ADMIN_MAX) : []);
  const statements = [];
  const covers = [];
  if (action === "update") {
    for (const c of list(body.changes)) {
      const newArtist = text(c?.newArtist);
      const newTrack = text(c?.newTrack);
      if (!Number.isFinite(c?.played) || !newArtist || !newTrack) continue;
      statements.push(db.prepare(ADMIN_UPDATE).bind(c.played, String(c.artist), String(c.track), newArtist, newTrack));
      covers.push(db.prepare(ADMIN_COPY_COVER).bind(songKey(String(c.artist), String(c.track)), songKey(newArtist, newTrack)));
    }
  } else if (action === "delete") {
    for (const l of list(body.listens)) {
      if (Number.isFinite(l?.played)) statements.push(db.prepare(ADMIN_DELETE).bind(l.played, String(l.artist), String(l.track)));
    }
  } else if (action === "meta") {
    const now = Date.now();
    for (const m of (Array.isArray(body.set) ? body.set : []).slice(0, META_MAX)) {
      const artist = text(m?.artist);
      const track = text(m?.track);
      if (!artist || !track) continue;
      statements.push(db.prepare(META_SET).bind(artist, track, optionalId(m.vocadbId), optionalId(m.artistId), now, releaseYear(m.year)));
      statements.push(db.prepare(VOICES_CLEAR).bind(artist, track));
      const voices = new Set((Array.isArray(m.voices) ? m.voices : []).map((v) => text(v, 80)).filter(Boolean));
      for (const voice of [...voices].slice(0, VOICES_MAX)) statements.push(db.prepare(VOICE_ADD).bind(artist, track, voice));
      statements.push(db.prepare(GENRES_CLEAR).bind(artist, track));
      const genres = new Set((Array.isArray(m.genres) ? m.genres : []).map((g) => text(g, 60)).filter(Boolean));
      for (const genre of [...genres].slice(0, GENRES_MAX)) statements.push(db.prepare(GENRE_ADD).bind(artist, track, genre));
    }
  } else if (action === "reviewed") {
    // Kept in lower case (JavaScript's, which also knows letters beyond ASCII), as songs are.
    for (const [items, sql] of [[list(body.set), REVIEWED_SET], [list(body.remove), REVIEWED_REMOVE]]) {
      for (const r of items) {
        const artist = text(r?.artist);
        const track = text(r?.track);
        if (artist && track) statements.push(db.prepare(sql).bind(artist.toLowerCase(), track.toLowerCase()));
      }
    }
  } else {
    for (const a of list(body.set)) {
      const artist = text(a?.artist);
      const newArtist = text(a?.newArtist);
      const newTrack = text(a?.newTrack);
      if (!artist || (!newArtist && !newTrack)) continue;
      const [key, track] = aliasKey(artist, text(a?.track) ?? "").split("\u001f");
      statements.push(db.prepare(ALIAS_SET).bind(key, track, newArtist, newTrack));
    }
    for (const a of list(body.remove)) {
      const artist = text(a?.artist);
      if (!artist) continue;
      const [key, track] = aliasKey(artist, text(a?.track) ?? "").split("\u001f");
      statements.push(db.prepare(ALIAS_REMOVE).bind(key, track));
    }
  }
  if (!statements.length) return reply(200, { status: "ok", changed: 0 }, noCors);
  const results = await withTables(db, () => db.batch(statements));
  // Covers are a nice-to-have: a missing covers table must not undo the renames.
  if (covers.length) await db.batch(covers).catch(() => {});
  // History or metadata changed: drop frozen year reviews so past years reflect the correction.
  if (action === "update" || action === "delete" || action === "meta") {
    await db.prepare("DELETE FROM year_reviews").run().catch(() => {});
  }
  const changed = results.reduce((sum, r) => sum + (r.meta?.changes ?? 0), 0);
  return reply(200, { status: "ok", changed }, noCors);
}

// ---------- Reading for the page and the desktop program ----------

// The song playing right now, or otherwise the last one played:
// { playing, playedAt, startedAt, name, artist, album, url, duration } or null (nothing yet).
export async function getMusic(env) {
  if (!env.DB) return null;
  const db = env.DB;
  const [current, last] = await withTables(db, () => db.batch([db.prepare(READ_NOW), db.prepare(LAST_LISTEN)]));
  const now = asNow(current.results[0], Date.now());
  const listen = last.results[0];
  const pick = now?.playing || !listen || now?.started > listen.played
    ? now && { ...now, played: now.started }
    : { ...listen, playing: false };
  if (!pick) return null;
  return {
    playing: pick.playing,
    playedAt: pick.played,
    startedAt: pick.playing ? pick.started : null,
    name: pick.track,
    artist: pick.artist,
    album: pick.album ?? null,
    url: songUrl(pick.artist, pick.track, pick.url),
    duration: pick.duration ?? null,
  };
}

// The most played songs of the last 7 days: [{ name, artist, url, plays }].
export async function getTopListens(env, limit) {
  if (!env.DB || !limit) return null;
  const db = env.DB;
  const { results } = await withTables(db, () => db.prepare(TOP).bind(Date.now() - WEEK_MS, limit).all());
  return results.map((r) => ({ name: r.track, artist: r.artist, url: songUrl(r.artist, r.track, r.url), plays: r.plays }));
}

// ---------- Statistics for /music ----------

export const RANGES = {
  week: { label: "7 days", ms: 7 * 86_400_000, chart: "day" },
  month: { label: "30 days", ms: 30 * 86_400_000, chart: "day" },
  year: { label: "12 months", ms: 365 * 86_400_000, chart: "month" },
  all: { label: "All time", ms: 0, chart: "month" },
};
// A song without a known length (imported history) counts with the average length.
const DEFAULT_LENGTH_MS = 210_000;

// The same local time offset as LOCAL (top of the file) in JS.
export const localOffset = (ms) => {
  const month = new Date(ms).getUTCMonth() + 1;
  return (month >= 4 && month <= 9 ? 2 : 1) * 3_600_000;
};

const STATS_TOTALS = "SELECT COUNT(*) AS plays, COALESCE(SUM(duration), 0) AS ms, COUNT(duration) AS timed, COUNT(DISTINCT lower(artist) || char(31) || lower(track)) AS songs, COUNT(DISTINCT lower(artist)) AS artists, MIN(played) AS first FROM listens WHERE played >= ?1";
// Artists with their total plays and their most played song (for its cover).
const STATS_ARTISTS = `WITH songs AS (
    SELECT artist, track, url, COUNT(*) AS plays, MAX(played) AS last FROM listens WHERE played >= ?1 GROUP BY lower(artist), lower(track)
  ), ranked AS (
    SELECT artist, track, url, SUM(plays) OVER w AS total, COUNT(*) OVER w AS songs, MAX(last) OVER w AS last,
      ROW_NUMBER() OVER (PARTITION BY lower(artist) ORDER BY plays DESC, last DESC) AS rn
    FROM songs WINDOW w AS (PARTITION BY lower(artist))
  )
  SELECT artist, track, url, total, songs FROM ranked WHERE rn = 1 ORDER BY total DESC, last DESC LIMIT ?2`;

// ---- Trends: each top song's / artist's place compared to the previous period of the same length ----
// The top songs, plus whether each was first played in this period ("fresh": no listen before ?1).
const STATS_TOP_SONGS = `WITH top AS (
    SELECT artist, track, url, COUNT(*) AS plays, MAX(played) AS last FROM listens WHERE played >= ?1
    GROUP BY lower(artist), lower(track) ORDER BY plays DESC, last DESC LIMIT ?2
  )
  SELECT artist, track, url, plays, lower(artist) AS a, lower(track) AS t,
    NOT EXISTS (SELECT 1 FROM listens o WHERE o.played < ?1 AND o.artist = top.artist COLLATE NOCASE AND o.track = top.track COLLATE NOCASE) AS fresh
  FROM top ORDER BY plays DESC, last DESC`;
const STATS_TOP_ARTISTS = `SELECT r.*, lower(r.artist) AS a,
    NOT EXISTS (SELECT 1 FROM listens o WHERE o.played < ?1 AND o.artist = r.artist COLLATE NOCASE) AS fresh
  FROM (${STATS_ARTISTS}) r`;
// The order of the previous period (?1 to ?2), top 100, ranked the same way as the lists.
const PREV_SONGS = "SELECT lower(artist) AS a, lower(track) AS t FROM listens WHERE played >= ?1 AND played < ?2 GROUP BY a, t ORDER BY COUNT(*) DESC, MAX(played) DESC LIMIT 100";
const PREV_ARTISTS = "SELECT lower(artist) AS a FROM listens WHERE played >= ?1 AND played < ?2 GROUP BY a ORDER BY COUNT(*) DESC, MAX(played) DESC LIMIT 100";

// { kind: "new" | "up" | "down" | "same" | "in", by } for the item at place `rank` (0-based):
// new = first played in this period, in = not among the previous period's top 100.
function trend(fresh, previousRank, rank) {
  if (fresh) return { kind: "new" };
  if (previousRank === undefined) return { kind: "in" };
  const by = previousRank - rank;
  return { kind: by > 0 ? "up" : by < 0 ? "down" : "same", by: Math.abs(by) };
}
const STATS_DAYS = `SELECT CAST(${LOCAL} / 86400000 AS INTEGER) AS bucket, COUNT(*) AS plays FROM listens WHERE played >= ?1 GROUP BY bucket`;
const STATS_MONTHS = `SELECT strftime('%Y-%m', ${LOCAL} / 1000, 'unixepoch') AS bucket, COUNT(*) AS plays FROM listens WHERE played >= ?1 GROUP BY bucket`;
// Plays per weekday (0 = Sunday) and hour, local time: the heatmap, and summed up the hours chart.
const HEAT = (where) => `SELECT CAST(strftime('%w', ${LOCAL} / 1000, 'unixepoch') AS INTEGER) AS weekday, CAST((${LOCAL} % 86400000) / 3600000 AS INTEGER) AS hour, COUNT(*) AS plays FROM listens WHERE ${where} GROUP BY weekday, hour`;
const STATS_HEAT = HEAT("played >= ?1");

// Rows of HEAT → { heatmap: 7 rows (Monday first) × 24 hours, hours: 24 sums }.
function heat(rows) {
  const heatmap = Array.from({ length: 7 }, () => new Array(24).fill(0));
  const hours = new Array(24).fill(0);
  for (const r of rows) {
    if (!(r.hour >= 0 && r.hour < 24 && r.weekday >= 0 && r.weekday < 7)) continue;
    heatmap[(r.weekday + 6) % 7][r.hour] = r.plays;
    hours[r.hour] += r.plays;
  }
  return { heatmap, hours };
}
const RECENT = "SELECT artist, track, url, played FROM listens ORDER BY played DESC LIMIT ?1";
// Plays per voice synthesizer (song_voices, from scripts/vocadb-sync.mjs): a duet counts for both
// voices. And how many plays have a known voice at all, so the page can say how complete it is.
const VOICES = (where) => `SELECT v.voice, COUNT(*) AS plays FROM listens l
  JOIN song_voices v ON v.artist = lower(l.artist) AND v.track = lower(l.track)
  WHERE ${where} GROUP BY v.voice ORDER BY plays DESC LIMIT 8`;
const VOICED = (where) => `SELECT COUNT(*) AS plays FROM listens l WHERE ${where}
  AND EXISTS (SELECT 1 FROM song_voices v WHERE v.artist = lower(l.artist) AND v.track = lower(l.track))`;
const STATS_VOICES = VOICES("l.played >= ?1");
const STATS_VOICED = VOICED("l.played >= ?1");
const voiceStats = (voices, voiced) => ({ list: voices.results.map((r) => ({ name: r.voice, plays: r.plays })), plays: voiced.results[0]?.plays ?? 0 });
// The same for genres (song_genres): a song with two genres counts for both.
const GENRES = (where) => `SELECT g.genre, COUNT(*) AS plays FROM listens l
  JOIN song_genres g ON g.artist = lower(l.artist) AND g.track = lower(l.track)
  WHERE ${where} GROUP BY g.genre ORDER BY plays DESC LIMIT 8`;
const GENRED = (where) => `SELECT COUNT(*) AS plays FROM listens l WHERE ${where}
  AND EXISTS (SELECT 1 FROM song_genres g WHERE g.artist = lower(l.artist) AND g.track = lower(l.track))`;
const genreStats = (genres, genred) => ({ list: genres.results.map((r) => ({ name: r.genre, plays: r.plays })), plays: genred.results[0]?.plays ?? 0 });
// Plays by the year the songs came out (song_meta.year from VocaDB), and the oldest song played.
const RELEASE_YEARS = (where) => `SELECT m.year, COUNT(*) AS plays FROM listens l
  JOIN song_meta m ON m.artist = lower(l.artist) AND m.track = lower(l.track)
  WHERE ${where} AND m.year IS NOT NULL GROUP BY m.year ORDER BY m.year`;
const OLDEST_SONG = (where) => `SELECT l.artist, l.track, l.url, m.year, COUNT(*) AS plays FROM listens l
  JOIN song_meta m ON m.artist = lower(l.artist) AND m.track = lower(l.track)
  WHERE ${where} AND m.year IS NOT NULL GROUP BY lower(l.artist), lower(l.track) ORDER BY m.year, plays DESC LIMIT 1`;
const releaseStats = (years, oldest) => {
  const o = oldest.results[0];
  return {
    years: years.results.map((r) => ({ year: r.year, plays: r.plays })),
    oldest: o ? { name: o.track, artist: o.artist, url: songUrl(o.artist, o.track, o.url), year: o.year, plays: o.plays } : null,
  };
};
const STATS_GENRES = GENRES("l.played >= ?1");
const STATS_GENRED = GENRED("l.played >= ?1");
const STATS_RELEASE_YEARS = RELEASE_YEARS("l.played >= ?1");
const STATS_OLDEST = OLDEST_SONG("l.played >= ?1");

// "All time" from the running totals (song_totals, play_hours) instead of the whole of listens: the
// same columns as the STATS_… queries above, so getMusicStats maps both alike. No trends here.
const DISCOVERED_MS = 30 * 86_400_000;
const FORGOTTEN_MS = 180 * 86_400_000;
const FORGOTTEN_MIN_PLAYS = 10;
const DISCOVERED_SONGS = "SELECT name_artist AS artist, name_track AS track, url, plays, first, last FROM song_totals WHERE first >= ?1 ORDER BY plays DESC, last DESC LIMIT ?2";
const FORGOTTEN_SONGS = "SELECT name_artist AS artist, name_track AS track, url, plays, first, last FROM song_totals WHERE plays >= ?1 AND last < ?2 ORDER BY plays DESC, last DESC LIMIT ?3";
const ALL_TOTALS = "SELECT COALESCE(SUM(plays), 0) AS plays, COALESCE(SUM(ms), 0) AS ms, COALESCE(SUM(timed), 0) AS timed, COUNT(*) AS songs, COUNT(DISTINCT artist) AS artists, MIN(first) AS first FROM song_totals";
const ALL_TOP_SONGS = "SELECT name_artist AS artist, name_track AS track, url, plays, artist AS a, track AS t, 0 AS fresh FROM song_totals ORDER BY plays DESC, last DESC LIMIT ?1";
const ALL_TOP_ARTISTS = `WITH ranked AS (
    SELECT name_artist AS artist, name_track AS track, url, artist AS a, SUM(plays) OVER w AS total, COUNT(*) OVER w AS songs, MAX(last) OVER w AS last,
      ROW_NUMBER() OVER (PARTITION BY artist ORDER BY plays DESC, last DESC) AS rn
    FROM song_totals WINDOW w AS (PARTITION BY artist)
  )
  SELECT artist, track, url, total, songs, a, 0 AS fresh FROM ranked WHERE rn = 1 ORDER BY total DESC, last DESC LIMIT ?1`;
const ALL_MONTHS = "SELECT strftime('%Y-%m', hour * 3600, 'unixepoch') AS bucket, SUM(plays) AS plays FROM play_hours GROUP BY bucket";
const ALL_HEAT = `SELECT weekday, hod AS hour, SUM(plays) AS plays FROM (
    SELECT CAST(strftime('%w', hour * 3600, 'unixepoch') AS INTEGER) AS weekday, hour % 24 AS hod, plays FROM play_hours
  ) GROUP BY weekday, hod`;
const ALL_VOICES = `SELECT v.voice, SUM(s.plays) AS plays FROM song_totals s
  JOIN song_voices v ON v.artist = s.artist AND v.track = s.track GROUP BY v.voice ORDER BY plays DESC LIMIT 8`;
const ALL_VOICED = `SELECT COALESCE(SUM(s.plays), 0) AS plays FROM song_totals s
  WHERE EXISTS (SELECT 1 FROM song_voices v WHERE v.artist = s.artist AND v.track = s.track)`;
const ALL_GENRES = `SELECT g.genre, SUM(s.plays) AS plays FROM song_totals s
  JOIN song_genres g ON g.artist = s.artist AND g.track = s.track GROUP BY g.genre ORDER BY plays DESC LIMIT 8`;
const ALL_GENRED = `SELECT COALESCE(SUM(s.plays), 0) AS plays FROM song_totals s
  WHERE EXISTS (SELECT 1 FROM song_genres g WHERE g.artist = s.artist AND g.track = s.track)`;
const ALL_RELEASE_YEARS = `SELECT m.year, SUM(s.plays) AS plays FROM song_totals s
  JOIN song_meta m ON m.artist = s.artist AND m.track = s.track WHERE m.year IS NOT NULL GROUP BY m.year ORDER BY m.year`;
const ALL_OLDEST = `SELECT s.name_artist AS artist, s.name_track AS track, s.url, m.year, s.plays FROM song_totals s
  JOIN song_meta m ON m.artist = s.artist AND m.track = s.track WHERE m.year IS NOT NULL ORDER BY m.year, s.plays DESC LIMIT 1`;

// Everything /music shows for a range, in one round trip to D1 (no covers yet, see now.js):
// { totals, topSongs, topArtists, chart: { unit, buckets: [{ key, plays }] }, hours: [24 numbers],
// heatmap: [7 rows, Monday first, × 24 hours], firstEver, yearAgo (7 / 30 days, see yearago.js) }
export async function getMusicStats(env, rangeName, limit = 10) {
  if (!env.DB) return null;
  const now = Date.now();
  const effectiveRange = Object.hasOwn(RANGES, rangeName) ? rangeName : "week";
  const range = RANGES[effectiveRange];
  const since = range.ms ? now - range.ms : 0;
  const db = env.DB;
  const previous = range.ms ? since - range.ms : 0;
  const ago = rangeAgo(effectiveRange, since, since + range.ms);
  const withDiscovery = Boolean(ago);
  // All time & discovery sections read the running totals (one row per song / per hour).
  if (!range.ms || withDiscovery) await ensureSchema(env);
  const statements = !range.ms ? [
    db.prepare(ALL_TOTALS),
    db.prepare(ALL_TOP_SONGS).bind(limit),
    db.prepare(ALL_TOP_ARTISTS).bind(limit),
    db.prepare(ALL_MONTHS),
    db.prepare(ALL_HEAT),
    db.prepare(FIRST_EVER),
    db.prepare(PREV_SONGS).bind(0, 0), // no previous period: empty, keeps the order of the results
    db.prepare(PREV_ARTISTS).bind(0, 0),
    db.prepare(ALL_VOICES),
    db.prepare(ALL_VOICED),
    db.prepare(ALL_GENRES),
    db.prepare(ALL_GENRED),
    db.prepare(ALL_RELEASE_YEARS),
    db.prepare(ALL_OLDEST),
  ] : [
    db.prepare(STATS_TOTALS).bind(since),
    db.prepare(STATS_TOP_SONGS).bind(since, limit),
    db.prepare(STATS_TOP_ARTISTS).bind(since, limit),
    db.prepare(range.chart === "day" ? STATS_DAYS : STATS_MONTHS).bind(since),
    db.prepare(STATS_HEAT).bind(since),
    db.prepare(FIRST_EVER),
    db.prepare(PREV_SONGS).bind(previous, since),
    db.prepare(PREV_ARTISTS).bind(previous, since),
    db.prepare(STATS_VOICES).bind(since),
    db.prepare(STATS_VOICED).bind(since),
    db.prepare(STATS_GENRES).bind(since),
    db.prepare(STATS_GENRED).bind(since),
    db.prepare(STATS_RELEASE_YEARS).bind(since),
    db.prepare(STATS_OLDEST).bind(since),
    ...(ago ? [yearAgoStatement(db, ago, 5)] : []),
    ...(withDiscovery ? [
      db.prepare(DISCOVERED_SONGS).bind(now - DISCOVERED_MS, 5),
      db.prepare(FORGOTTEN_SONGS).bind(FORGOTTEN_MIN_PLAYS, now - FORGOTTEN_MS, 5),
    ] : []),
  ];
  const [totals, songs, artists, chart, hours, ever, prevSongs, prevArtists, voices, voiced, genres, genred, releaseYears, oldest, agoSongs, discoveredRows, forgottenRows] = await withTables(db, () => db.batch(statements));
  // Trends only when the history covers the whole previous period (otherwise everything is "new").
  const firstEver = ever.results[0]?.first ?? null;
  const withTrends = Boolean(range.ms && firstEver !== null && firstEver <= previous);
  const songRank = new Map(prevSongs.results.map((r, i) => [`${r.a}\u001f${r.t}`, i]));
  const artistRank = new Map(prevArtists.results.map((r, i) => [r.a, i]));
  const t = totals.results[0] ?? {};
  const untimed = (t.plays ?? 0) - (t.timed ?? 0);
  const average = t.timed ? t.ms / t.timed : DEFAULT_LENGTH_MS;
  const { heatmap, hours: byHour } = heat(hours.results);
  return {
    totals: {
      plays: t.plays ?? 0,
      ms: Math.round((t.ms ?? 0) + untimed * average),
      estimated: untimed > 0,
      songs: t.songs ?? 0,
      artists: t.artists ?? 0,
      first: t.first ?? null,
    },
    topSongs: songs.results.map((r, i) => ({
      name: r.track, artist: r.artist, url: songUrl(r.artist, r.track, r.url), plays: r.plays,
      ...(withTrends ? { trend: trend(r.fresh, songRank.get(`${r.a}\u001f${r.t}`), i) } : {}),
    })),
    topArtists: artists.results.map((r, i) => ({
      name: r.artist, plays: r.total, songs: r.songs,
      ...(withTrends ? { trend: trend(r.fresh, artistRank.get(r.a), i) } : {}),
      url: `https://www.youtube.com/results?search_query=${encodeURIComponent(r.artist)}`,
      // Their most played song gives the picture.
      coverSong: { artist: r.artist, name: r.track, url: songUrl(r.artist, r.track, r.url) },
    })),
    chart: { unit: range.chart, buckets: chart.results.map((r) => ({ key: r.bucket, plays: r.plays })) },
    hours: byHour,
    heatmap,
    voices: voiceStats(voices, voiced),
    genres: genreStats(genres, genred),
    releases: releaseStats(releaseYears, oldest),
    // The very first scrobble, for the links to each year in review.
    firstEver,
    yearAgo: ago && yearAgoResult(agoSongs, ago),
    discovered: withDiscovery ? (discoveredRows?.results ?? []).map((r) => ({
      name: r.track, artist: r.artist, url: songUrl(r.artist, r.track, r.url), plays: r.plays, first: r.first,
    })) : null,
    forgotten: withDiscovery ? (forgottenRows?.results ?? []).map((r) => ({
      name: r.track, artist: r.artist, url: songUrl(r.artist, r.track, r.url), plays: r.plays, last: r.last,
    })) : null,
  };
}

// The latest listens: [{ name, artist, url, played }].
export async function getRecentListens(env, limit = 50) {
  if (!env.DB) return [];
  const { results } = await withTables(env.DB, () => env.DB.prepare(RECENT).bind(limit).all());
  return results.map((r) => ({ name: r.track, artist: r.artist, url: songUrl(r.artist, r.track, r.url), played: r.played }));
}

// ---------- Year in review for /music/<year> ----------

// Local (Berlin) midnight on 1 January as UTC milliseconds: winter time, UTC+1.
export const yearStart = (year) => Date.UTC(year, 0, 1) - 3_600_000;
// Bump when the stored shape of a year review changes, so frozen past years are rebuilt once.
const YEAR_REVIEW_VERSION = 2;
const READ_YEAR_REVIEW = "SELECT data FROM year_reviews WHERE year = ?1 AND version = ?2";
const WRITE_YEAR_REVIEW = "INSERT OR REPLACE INTO year_reviews (year, version, data, saved) VALUES (?1, ?2, ?3, ?4)";
const IN_YEAR = "played >= ?1 AND played < ?2";
const DAY = `CAST(${LOCAL} / 86400000 AS INTEGER)`;
const YEAR_TOTALS = `SELECT COUNT(*) AS plays, COALESCE(SUM(duration), 0) AS ms, COUNT(duration) AS timed, COUNT(DISTINCT lower(artist) || char(31) || lower(track)) AS songs, COUNT(DISTINCT lower(artist)) AS artists FROM listens WHERE ${IN_YEAR}`;
const YEAR_TOP = `SELECT artist, track, url, COUNT(*) AS plays, MAX(played) AS last FROM listens WHERE ${IN_YEAR} GROUP BY lower(artist), lower(track) ORDER BY plays DESC, last DESC LIMIT ?3`;
const YEAR_ARTISTS = STATS_ARTISTS.replace("WHERE played >= ?1", `WHERE ${IN_YEAR}`).replace("LIMIT ?2", "LIMIT ?3");
const YEAR_DAYS = "SELECT hour / 24 AS day, SUM(plays) AS plays FROM play_hours WHERE hour >= ?1 AND hour < ?2 GROUP BY day ORDER BY day";
const YEAR_HEAT = HEAT(IN_YEAR);
// The song played most often on a single day.
const YEAR_REPEAT = `SELECT artist, track, url, ${DAY} AS day, COUNT(*) AS plays, MAX(played) AS last FROM listens WHERE ${IN_YEAR} GROUP BY day, lower(artist), lower(track) ORDER BY plays DESC, last DESC LIMIT 1`;
// Each month's most played song.
const YEAR_MONTH_SONGS = `WITH songs AS (
    SELECT CAST(strftime('%m', ${LOCAL} / 1000, 'unixepoch') AS INTEGER) AS month, artist, track, url, COUNT(*) AS plays, MAX(played) AS last
    FROM listens WHERE ${IN_YEAR} GROUP BY month, lower(artist), lower(track)
  ), ranked AS (
    SELECT month, artist, track, url, plays, ROW_NUMBER() OVER (PARTITION BY month ORDER BY plays DESC, last DESC) AS rn FROM songs
  )
  SELECT month, artist, track, url, plays FROM ranked WHERE rn = 1 ORDER BY month`;
const YEAR_FIRST = `SELECT artist, track, url, played FROM listens WHERE ${IN_YEAR} ORDER BY played LIMIT 1`;
const FIRST_EVER = "SELECT MIN(played) AS first FROM listens";
const YEAR_VOICES = VOICES("l.played >= ?1 AND l.played < ?2");
const YEAR_VOICED = VOICED("l.played >= ?1 AND l.played < ?2");
const YEAR_GENRES = GENRES("l.played >= ?1 AND l.played < ?2");
const YEAR_GENRED = GENRED("l.played >= ?1 AND l.played < ?2");
const YEAR_RELEASE_YEARS = RELEASE_YEARS("l.played >= ?1 AND l.played < ?2");
const YEAR_OLDEST = OLDEST_SONG("l.played >= ?1 AND l.played < ?2");

// Everything /music/<year> shows, in one round trip to D1 (covers are added in now.js):
// { year, since, totals, topSongs, topArtists, months: [12], weekdays: [7, Mon first], hours: [24], heatmap: [7 × 24],
//   days: { active, span, streak: { length, from, to }, busiest: { day, plays } | null },
//   onRepeat, first, monthSongs: [{ month (1–12), name, artist, url, plays }] }
// "since" is the very first scrobble; days are counted from local midnight (day number since 1970).
export async function getYearReview(env, year, limit = 10) {
  if (!env.DB) return null;
  const db = env.DB;
  const currentYear = new Date(Date.now() + 3_600_000).getUTCFullYear();
  const freeze = year < currentYear && limit === 10;
  if (freeze) {
    try {
      const saved = await withTables(db, () => db.prepare(READ_YEAR_REVIEW).bind(year, YEAR_REVIEW_VERSION).first("data"));
      if (saved) return JSON.parse(saved);
    } catch (err) {
      console.warn(`Year review snapshot read (${year}): ${err.message}`);
    }
  }
  const from = yearStart(year);
  const to = yearStart(year + 1);
  const fromHour = Math.floor(Date.UTC(year, 0, 1) / 3_600_000);
  const toHour = Math.floor(Date.UTC(year + 1, 0, 1) / 3_600_000);
  await ensureSchema(env);
  const [totals, songs, artists, days, hours, repeat, monthSongs, first, ever, voices, voiced, genres, genred, releaseYears, oldest] = await withTables(db, () => db.batch([
    db.prepare(YEAR_TOTALS).bind(from, to),
    db.prepare(YEAR_TOP).bind(from, to, limit),
    db.prepare(YEAR_ARTISTS).bind(from, to, limit),
    db.prepare(YEAR_DAYS).bind(fromHour, toHour),
    db.prepare(YEAR_HEAT).bind(from, to),
    db.prepare(YEAR_REPEAT).bind(from, to),
    db.prepare(YEAR_MONTH_SONGS).bind(from, to),
    db.prepare(YEAR_FIRST).bind(from, to),
    db.prepare(FIRST_EVER),
    db.prepare(YEAR_VOICES).bind(from, to),
    db.prepare(YEAR_VOICED).bind(from, to),
    db.prepare(YEAR_GENRES).bind(from, to),
    db.prepare(YEAR_GENRED).bind(from, to),
    db.prepare(YEAR_RELEASE_YEARS).bind(from, to),
    db.prepare(YEAR_OLDEST).bind(from, to),
  ]));
  const t = totals.results[0] ?? {};
  const untimed = (t.plays ?? 0) - (t.timed ?? 0);
  const average = t.timed ? t.ms / t.timed : DEFAULT_LENGTH_MS;
  const since = ever.results[0]?.first ?? null;

  const months = new Array(12).fill(0);
  const weekdays = new Array(7).fill(0);
  const startDayNum = Math.floor(Date.UTC(year, 0, 1) / 86_400_000);
  const calendar = new Array(Math.floor(Date.UTC(year + 1, 0, 1) / 86_400_000) - startDayNum).fill(0);
  let busiest = null;
  let streak = { length: 0, from: null, to: null };
  let run = 0;
  let prev = null;
  for (const { day, plays } of days.results) {
    const d = new Date(day * 86_400_000);
    months[d.getUTCMonth()] += plays;
    weekdays[(d.getUTCDay() + 6) % 7] += plays;
    const calIdx = day - startDayNum;
    if (calIdx >= 0 && calIdx < calendar.length) calendar[calIdx] = plays;
    if (!busiest || plays > busiest.plays) busiest = { day, plays };
    run = prev !== null && day === prev + 1 ? run + 1 : 1;
    if (run > streak.length) streak = { length: run, from: day - run + 1, to: day };
    prev = day;
  }
  const { heatmap, hours: byHour } = heat(hours.results);
  // Days the year has had so far, counted from the first scrobble if that came later.
  const localDay = (ms) => Math.floor((ms + localOffset(ms)) / 86_400_000);
  const startDay = localDay(Math.max(from, since ?? from));
  const endDay = localDay(Math.min(to - 1, Date.now()));
  const song = (r) => r && { name: r.track, artist: r.artist, url: songUrl(r.artist, r.track, r.url) };

  const review = {
    year,
    since,
    totals: {
      plays: t.plays ?? 0,
      ms: Math.round((t.ms ?? 0) + untimed * average),
      estimated: untimed > 0,
      songs: t.songs ?? 0,
      artists: t.artists ?? 0,
    },
    topSongs: songs.results.map((r) => ({ ...song(r), plays: r.plays })),
    topArtists: artists.results.map((r) => ({
      name: r.artist, plays: r.total, songs: r.songs,
      url: `https://www.youtube.com/results?search_query=${encodeURIComponent(r.artist)}`,
      coverSong: song(r),
    })),
    months,
    weekdays,
    hours: byHour,
    heatmap,
    calendar,
    days: { active: days.results.length, span: Math.max(0, endDay - startDay + 1), streak, busiest },
    onRepeat: repeat.results[0] ? { ...song(repeat.results[0]), day: repeat.results[0].day, plays: repeat.results[0].plays } : null,
    first: first.results[0] ? { ...song(first.results[0]), played: first.results[0].played } : null,
    monthSongs: monthSongs.results.map((r) => ({ month: r.month, ...song(r), plays: r.plays })),
    voices: voiceStats(voices, voiced),
    genres: genreStats(genres, genred),
    releases: releaseStats(releaseYears, oldest),
  };
  if (freeze && review.totals.plays > 0) {
    await withTables(db, () => db.prepare(WRITE_YEAR_REVIEW).bind(year, YEAR_REVIEW_VERSION, JSON.stringify(review), Date.now()).run())
      .catch((err) => console.warn(`Year review snapshot write (${year}): ${err.message}`));
  }
  return review;
}

// ---------- For the cover catch-up (cron, see now.js) ----------

const RECENT_SONGS = "SELECT artist, track, url, MAX(played) AS last FROM listens WHERE played >= ?1 GROUP BY lower(artist), lower(track) ORDER BY last DESC LIMIT ?2";

// The songs played since `since` (ms), most recent first: [{ artist, name, url }].
export async function getRecentSongs(env, since, limit) {
  if (!env.DB) return [];
  const { results } = await withTables(env.DB, () => env.DB.prepare(RECENT_SONGS).bind(since, limit).all());
  return results.map((r) => ({ artist: r.artist, name: r.track, url: r.url }));
}

// ---------- Listening streak for the start page ----------

// From play_hours (local hour numbers): at most a few rows per day instead of every listen.
const STREAK_DAYS = "SELECT DISTINCT hour / 24 AS day FROM play_hours WHERE hour >= ?1 ORDER BY day DESC";

// Days in a row with music, counted back from today – or from yesterday while nothing was played
// today yet, so the streak doesn't drop to 0 every morning: { days, since } (since = local day
// number of its first day), or { days: 0 }. Looks back at most a year.
export async function getListeningStreak(env) {
  if (!env.DB) return { days: 0 };
  const now = Date.now();
  await ensureSchema(env);
  const yearBack = now - 366 * 86_400_000;
  const fromHour = Math.floor((yearBack + localOffset(yearBack)) / 3_600_000);
  const { results } = await withTables(env.DB, () => env.DB.prepare(STREAK_DAYS).bind(fromHour).all());
  const today = Math.floor((now + localOffset(now)) / 86_400_000);
  let expected = results[0]?.day === today ? today : today - 1;
  let days = 0;
  for (const { day } of results) {
    if (day !== expected) break;
    days++;
    expected--;
  }
  return days ? { days, since: expected + 1 } : { days: 0 };
}

// ---------- Artist pages for /music/artist/<name> ----------

// An artist is matched like everywhere else, regardless of ASCII case: COLLATE NOCASE compares like
// lower() on both sides (lower() in SQLite only lower-cases ASCII), and it uses the index
// listens_song, so a query reads only the artist's listens. All aggregation happens in SQL, so the
// worker only maps a few dozen rows.
const BY_ARTIST = "artist = ?1 COLLATE NOCASE";
const ARTIST_TOTALS = `SELECT COUNT(*) AS plays, COALESCE(SUM(duration), 0) AS ms, COUNT(duration) AS timed, COUNT(DISTINCT lower(track)) AS songs, MIN(played) AS first, MAX(played) AS last FROM listens WHERE ${BY_ARTIST}`;
const ARTIST_SONGS = `SELECT artist, track, url, COUNT(*) AS plays, MAX(played) AS last FROM listens WHERE ${BY_ARTIST} GROUP BY lower(track) ORDER BY plays DESC, last DESC LIMIT ?2`;
const ARTIST_MONTHS = `SELECT strftime('%Y-%m', ${LOCAL} / 1000, 'unixepoch') AS bucket, COUNT(*) AS plays FROM listens WHERE ${BY_ARTIST} GROUP BY bucket`;
const ARTIST_HEAT = HEAT(BY_ARTIST);
const ARTIST_RECENT = `SELECT artist, track, url, played FROM listens WHERE ${BY_ARTIST} ORDER BY played DESC LIMIT ?2`;
// The artist's voices (song_voices also has an artist column, hence l.artist).
const ARTIST_VOICES = VOICES("l.artist = ?1 COLLATE NOCASE");
const ARTIST_VOICED = VOICED("l.artist = ?1 COLLATE NOCASE");
// The VocaDB artist the owner's sync script found for most of the artist's songs. song_meta holds
// the names lower-cased the same way as lower() above.
const ARTIST_VOCADB = "SELECT artist_id FROM song_meta WHERE artist = lower(?1) AND artist_id IS NOT NULL GROUP BY artist_id ORDER BY COUNT(*) DESC LIMIT 1";

// The VocaDB artist id or null. Runs on its own, outside the page's batch: song_meta is written by
// a script and may not exist yet, which must only cost the link, not the page.
async function artistVocadbId(db, name) {
  try {
    const row = await db.prepare(ARTIST_VOCADB).bind(name).first();
    return Number.isInteger(row?.artist_id) ? row.artist_id : null;
  } catch (err) {
    if (!/no such table/i.test(err.message)) console.warn(`VocaDB artist: ${err.message}`);
    return null;
  }
}

// Everything /music/artist/<name> shows, in one round trip to D1 (covers are added in now.js):
// { name, vocadbId, totals: { plays, ms, estimated, songs, first, last }, songs, recent,
//   chart: { unit: "month", buckets }, hours: [24] } – or null if the artist was never scrobbled.
// name is the spelling of the latest listen.
export async function getArtist(env, name, { songs: songLimit = 50, recent: recentLimit = 10 } = {}) {
  if (!env.DB || !name) return null;
  const db = env.DB;
  const [[totals, songs, months, hours, recent, voices, voiced], vocadbId] = await Promise.all([
    withTables(db, () => db.batch([
      db.prepare(ARTIST_TOTALS).bind(name),
      db.prepare(ARTIST_SONGS).bind(name, songLimit),
      db.prepare(ARTIST_MONTHS).bind(name),
      db.prepare(ARTIST_HEAT).bind(name),
      db.prepare(ARTIST_RECENT).bind(name, recentLimit),
      db.prepare(ARTIST_VOICES).bind(name),
      db.prepare(ARTIST_VOICED).bind(name),
    ])),
    artistVocadbId(db, name),
  ]);
  const t = totals.results[0] ?? {};
  if (!t.plays) return null;
  const untimed = t.plays - (t.timed ?? 0);
  const average = t.timed ? t.ms / t.timed : DEFAULT_LENGTH_MS;
  const song = (r) => ({ name: r.track, artist: r.artist, url: songUrl(r.artist, r.track, r.url) });
  return {
    name: recent.results[0]?.artist ?? songs.results[0]?.artist ?? name,
    vocadbId,
    totals: {
      plays: t.plays,
      ms: Math.round((t.ms ?? 0) + untimed * average),
      estimated: untimed > 0,
      songs: t.songs ?? 0,
      first: t.first ?? null,
      last: t.last ?? null,
    },
    songs: songs.results.map((r) => ({ ...song(r), plays: r.plays })),
    recent: recent.results.map((r) => ({ ...song(r), played: r.played })),
    chart: { unit: "month", buckets: months.results.map((r) => ({ key: r.bucket, plays: r.plays })) },
    hours: heat(hours.results).hours,
    voices: voiceStats(voices, voiced),
  };
}

// Estimated listening time of a totals row: known lengths plus the average for the rest.
function estimatedMs(t) {
  const untimed = t.plays - (t.timed ?? 0);
  const average = t.timed ? t.ms / t.timed : DEFAULT_LENGTH_MS;
  return { ms: Math.round((t.ms ?? 0) + untimed * average), estimated: untimed > 0 };
}

// ---------- Song pages for /music/song/<artist>/<track> ----------

// Matched like the artist pages (COLLATE NOCASE = lower() on both sides), through listens_song.
const BY_SONG = "artist = ?1 COLLATE NOCASE AND track = ?2 COLLATE NOCASE";
const SONG_TOTALS = `SELECT COUNT(*) AS plays, COALESCE(SUM(duration), 0) AS ms, COUNT(duration) AS timed, MIN(played) AS first, MAX(played) AS last FROM listens WHERE ${BY_SONG}`;
const SONG_MONTHS = `SELECT strftime('%Y-%m', ${LOCAL} / 1000, 'unixepoch') AS bucket, COUNT(*) AS plays FROM listens WHERE ${BY_SONG} GROUP BY bucket`;
const SONG_HEAT = HEAT(BY_SONG);
// The latest plays: the spelling of the newest one, and the newest video link.
const SONG_RECENT = `SELECT artist, track, url, played FROM listens WHERE ${BY_SONG} ORDER BY played DESC LIMIT 20`;
// Plays of every song, most first: for a song's place among all songs (songRank). One row per song
// (song_totals); now.js still keeps the list an hour instead of asking for every song page.
const SONG_PLAYS = "SELECT plays FROM song_totals ORDER BY plays DESC";

export async function getSongPlays(env) {
  if (!env.DB) return [];
  await ensureSchema(env);
  const { results } = await withTables(env.DB, () => env.DB.prepare(SONG_PLAYS).all());
  return results.map((r) => r.plays);
}

// Place of a song with `plays` plays in the list of getSongPlays (ties share the better place).
export function songRank(allPlays, plays) {
  let rank = 1;
  for (const p of allPlays) {
    if (p <= plays) break;
    rank++;
  }
  return rank;
}
// What the VocaDB sync stored (keys are lower() of the stored names, like ?1 / ?2 after lower()).
const SONG_META = "SELECT vocadb_id, year FROM song_meta WHERE artist = lower(?1) AND track = lower(?2)";
const SONG_VOICES = "SELECT voice FROM song_voices WHERE artist = lower(?1) AND track = lower(?2) ORDER BY voice";
const SONG_GENRES = "SELECT genre FROM song_genres WHERE artist = lower(?1) AND track = lower(?2) ORDER BY genre";

// { vocadbId, year, voices, genres } of a song; an error here only costs these, not the page.
async function songFacts(db, artist, track) {
  try {
    const [meta, voices, genres] = await withTables(db, () => db.batch([
      db.prepare(SONG_META).bind(artist, track),
      db.prepare(SONG_VOICES).bind(artist, track),
      db.prepare(SONG_GENRES).bind(artist, track),
    ]));
    const m = meta.results[0] ?? {};
    return {
      vocadbId: Number.isInteger(m.vocadb_id) ? m.vocadb_id : null,
      year: Number.isInteger(m.year) ? m.year : null,
      voices: voices.results.map((r) => r.voice),
      genres: genres.results.map((r) => r.genre),
    };
  } catch (err) {
    console.warn(`Song facts: ${err.message}`);
    return { vocadbId: null, year: null, voices: [], genres: [] };
  }
}

// Everything /music/song/<artist>/<track> shows, in one round trip to D1 (plus the VocaDB facts):
// { name, artist, url, totals: { plays, ms, estimated, first, last }, chart, hours,
//   vocadbId, year, voices, genres } – or null if the song was never scrobbled.
// The rank among all songs is added by now.js (songRank).
export async function getSong(env, artist, track) {
  if (!env.DB || !artist || !track) return null;
  const db = env.DB;
  const [[totals, months, hours, recent], facts] = await Promise.all([
    withTables(db, () => db.batch([
      db.prepare(SONG_TOTALS).bind(artist, track),
      db.prepare(SONG_MONTHS).bind(artist, track),
      db.prepare(SONG_HEAT).bind(artist, track),
      db.prepare(SONG_RECENT).bind(artist, track),
    ])),
    songFacts(db, artist, track),
  ]);
  const t = totals.results[0] ?? {};
  if (!t.plays) return null;
  const latest = recent.results[0] ?? { artist, track };
  const url = recent.results.find((r) => r.url)?.url ?? null;
  return {
    name: latest.track,
    artist: latest.artist,
    url: songUrl(latest.artist, latest.track, url),
    video: url,
    totals: { plays: t.plays, ...estimatedMs(t), first: t.first ?? null, last: t.last ?? null },
    chart: { unit: "month", buckets: months.results.map((r) => ({ key: r.bucket, plays: r.plays })) },
    hours: heat(hours.results).hours,
    ...facts,
  };
}

// ---------- Voice pages for /music/voice/<name> ----------

// Plays of songs a voice sings (song_voices from the VocaDB sync). The name matches regardless of
// ASCII case. Starts from the voice's songs (index song_voices_voice) and finds their listens through
// listens_song; song_voices holds lower() of the names, which NOCASE matches like the joins above.
const VOICE_JOIN = "FROM song_voices v JOIN listens l ON l.artist = v.artist COLLATE NOCASE AND l.track = v.track COLLATE NOCASE WHERE v.voice = ?1 COLLATE NOCASE";
const VOICE_TOTALS = `SELECT MIN(v.voice) AS voice, COUNT(*) AS plays, COALESCE(SUM(l.duration), 0) AS ms, COUNT(l.duration) AS timed,
  COUNT(DISTINCT v.artist || char(31) || v.track) AS songs, COUNT(DISTINCT v.artist) AS artists, MIN(l.played) AS first, MAX(l.played) AS last ${VOICE_JOIN}`;
const VOICE_SONGS = `SELECT l.artist, l.track, l.url, COUNT(*) AS plays, MAX(l.played) AS last ${VOICE_JOIN} GROUP BY v.artist, v.track ORDER BY plays DESC, last DESC LIMIT ?2`;
// The artists with the voice's songs, each with its most played one (for the cover), like STATS_ARTISTS.
const VOICE_ARTISTS = `WITH songs AS (
    SELECT l.artist, l.track, l.url, v.artist AS a, COUNT(*) AS plays, MAX(l.played) AS last ${VOICE_JOIN} GROUP BY v.artist, v.track
  ), ranked AS (
    SELECT artist, track, url, SUM(plays) OVER w AS total, COUNT(*) OVER w AS songs, MAX(last) OVER w AS last,
      ROW_NUMBER() OVER (PARTITION BY a ORDER BY plays DESC, last DESC) AS rn
    FROM songs WINDOW w AS (PARTITION BY a)
  )
  SELECT artist, track, url, total, songs FROM ranked WHERE rn = 1 ORDER BY total DESC, last DESC LIMIT ?2`;
const VOICE_MONTHS = `SELECT strftime('%Y-%m', ${LOCAL} / 1000, 'unixepoch') AS bucket, COUNT(*) AS plays ${VOICE_JOIN} GROUP BY bucket`;
const VOICE_HEAT = `SELECT CAST(strftime('%w', ${LOCAL} / 1000, 'unixepoch') AS INTEGER) AS weekday, CAST((${LOCAL} % 86400000) / 3600000 AS INTEGER) AS hour, COUNT(*) AS plays ${VOICE_JOIN} GROUP BY weekday, hour`;
// Other voices in the same songs (duets), by plays of the shared songs.
const VOICE_PARTNERS = `SELECT p.voice, COUNT(*) AS plays ${VOICE_JOIN.replace("WHERE", "JOIN song_voices p ON p.artist = v.artist AND p.track = v.track AND p.voice <> v.voice WHERE")}
  GROUP BY p.voice ORDER BY plays DESC LIMIT 8`;

// Everything /music/voice/<name> shows, in one round trip to D1 (covers are added in now.js):
// { name, totals: { plays, ms, estimated, songs, artists, first, last }, songs, artists, chart,
//   hours, partners: { list, plays } } – or null if no played song is known to use the voice.
export async function getVoice(env, name, { songs: songLimit = 20, artists: artistLimit = 10 } = {}) {
  if (!env.DB || !name) return null;
  const db = env.DB;
  const [totals, songs, artists, months, hours, partners] = await withTables(db, () => db.batch([
    db.prepare(VOICE_TOTALS).bind(name),
    db.prepare(VOICE_SONGS).bind(name, songLimit),
    db.prepare(VOICE_ARTISTS).bind(name, artistLimit),
    db.prepare(VOICE_MONTHS).bind(name),
    db.prepare(VOICE_HEAT).bind(name),
    db.prepare(VOICE_PARTNERS).bind(name),
  ]));
  const t = totals.results[0] ?? {};
  if (!t.plays) return null;
  return {
    name: t.voice ?? name,
    totals: { plays: t.plays, ...estimatedMs(t), songs: t.songs ?? 0, artists: t.artists ?? 0, first: t.first ?? null, last: t.last ?? null },
    songs: songs.results.map((r) => ({ name: r.track, artist: r.artist, url: songUrl(r.artist, r.track, r.url), plays: r.plays })),
    artists: artists.results.map((r) => ({ name: r.artist, plays: r.total, songs: r.songs, coverSong: { artist: r.artist, name: r.track, url: songUrl(r.artist, r.track, r.url) } })),
    chart: { unit: "month", buckets: months.results.map((r) => ({ key: r.bucket, plays: r.plays })) },
    hours: heat(hours.results).hours,
    partners: { list: partners.results.map((r) => ({ name: r.voice, plays: r.plays })), plays: t.plays },
  };
}
