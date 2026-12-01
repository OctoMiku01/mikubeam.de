// Music for the "right now" box and "Top songs this week", without Last.fm: the owner's scrobbler
// apps (Pano Scrobbler on Android, Web Scrobbler in the browser) send every song straight here
// through a small ListenBrainz-compatible API, protected by the secret SCROBBLE_TOKEN:
//   GET  /1/validate-token   – the apps check the token when it is entered
//   POST /1/submit-listens   – "playing_now" when a song starts, "single"/"import" once it counts as played
// The current song is a single row in D1 (table nowplaying), every played song a row in listens.
// Both tables are created on first use.

import { sameSecret } from "./presence.js";

const MAX_BODY = 64 * 1024;
const MAX_LISTENS = 100;
// A song without a known length counts as playing for this long after it started.
const UNKNOWN_LENGTH_MS = 8 * 60 * 1000;
// Slack after the end of a song (short pauses, slow apps) before it no longer counts as playing.
const GRACE_MS = 60 * 1000;
const WEEK_MS = 7 * 86_400_000;
// Name the apps show for the account after checking the token.
const USER_NAME = "mikubeam";

const SETUP = [
  "CREATE TABLE IF NOT EXISTS nowplaying (id INTEGER PRIMARY KEY CHECK (id = 1), artist TEXT NOT NULL, track TEXT NOT NULL, album TEXT, duration INTEGER, url TEXT, started INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS listens (played INTEGER NOT NULL, artist TEXT NOT NULL, track TEXT NOT NULL, album TEXT, duration INTEGER, url TEXT, PRIMARY KEY (played, artist, track))",
];
const READ_NOW = "SELECT artist, track, album, duration, url, started FROM nowplaying WHERE id = 1";
const WRITE_NOW = "INSERT INTO nowplaying (id, artist, track, album, duration, url, started) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(id) DO UPDATE SET artist = excluded.artist, track = excluded.track, album = excluded.album, duration = excluded.duration, url = excluded.url, started = excluded.started";
// The same listen sent twice (retry, both apps) is stored once.
const ADD_LISTEN = "INSERT OR IGNORE INTO listens (played, artist, track, album, duration, url) VALUES (?1, ?2, ?3, ?4, ?5, ?6)";
const LAST_LISTEN = "SELECT artist, track, album, duration, url, played FROM listens ORDER BY played DESC LIMIT 1";
// Spellings of a song are counted together; artist, track and link then come from its latest
// listen (SQLite takes bare columns from the row that MAX() picked).
const TOP = "SELECT artist, track, url, COUNT(*) AS plays, MAX(played) AS last FROM listens WHERE played >= ?1 GROUP BY lower(artist), lower(track) ORDER BY plays DESC, last DESC LIMIT ?2";

async function withTables(db, query) {
  try {
    return await query();
  } catch (err) {
    if (!/no such table/i.test(err.message)) throw err;
    await db.batch(SETUP.map((sql) => db.prepare(sql)));
    return query();
  }
}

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
const reply = (status, body) => Response.json(body, { status, headers: { ...CORS, "cache-control": "no-store" } });
const error = (status, message) => reply(status, { code: status, error: message });

// Web Scrobbler sends "Authorization: Token …", Pano Scrobbler "token …"; old clients use ?token=.
async function validToken(request, env) {
  const auth = request.headers.get("authorization") || "";
  const match = auth.match(/^(?:token|bearer)\s+(.+)$/i);
  const token = match?.[1].trim() || new URL(request.url).searchParams.get("token") || "";
  return Boolean(token) && sameSecret(token, env.SCROBBLE_TOKEN);
}

const text = (value, max = 256) => {
  const s = String(value ?? "").replace(/\s+/g, " ").trim();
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

function song(item) {
  const meta = item?.track_metadata;
  const artist = text(meta?.artist_name);
  const track = text(meta?.track_name);
  if (!artist || !track) return null;
  const info = meta?.additional_info;
  return { artist, track, album: text(meta?.release_name), duration: length(info), url: youtubeUrl(info?.origin_url) };
}

// The stored current song, with whether it is still playing.
const asNow = (row, now) => row && {
  ...row,
  playing: now < row.started + (row.duration || UNKNOWN_LENGTH_MS) + GRACE_MS,
};

// /1/... requests from the scrobbler apps. onNowPlaying(artist, track, url) is told about a new song,
// so its cover can be looked up before the first visitor asks.
export async function listenBrainz(request, env, { onNowPlaying } = {}) {
  const { pathname } = new URL(request.url);
  if (!env.SCROBBLE_TOKEN || !env.DB) return new Response("Not Found", { status: 404 });
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  if (pathname === "/1/validate-token" && request.method === "GET") {
    return (await validToken(request, env))
      ? reply(200, { code: 200, message: "Token valid.", valid: true, user_name: USER_NAME })
      : reply(401, { code: 401, message: "Token invalid.", valid: false });
  }
  if (pathname !== "/1/submit-listens") return error(404, "Not found");
  if (request.method !== "POST") return error(405, "Method not allowed");
  if (!(await validToken(request, env))) return error(401, "Invalid authorization token.");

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

  if (type === "playing_now") {
    const current = song(items[0]);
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
    .map((item) => ({ ...song(item), played: time(item?.listened_at, now) }))
    .filter((l) => l.artist && l.played);
  if (!listens.length) return error(400, "Missing artist_name, track_name or listened_at");
  await withTables(db, () => db.batch(listens.map((l) =>
    db.prepare(ADD_LISTEN).bind(l.played, l.artist, l.track, l.album, l.duration, l.url))));
  return reply(200, { status: "ok" });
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
