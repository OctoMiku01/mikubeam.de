// "Watching" row in the "right now" box: the video the owner is watching on the PC (later also the
// phone). The program pc-presence reads it from Windows' media controls (title, channel, thumbnail)
// and sends it here (POST /api/watching, secret PRESENCE_TOKEN) every minute while it plays. Like the
// games, anything older than 3 minutes counts as "not watching"; the last video that stopped is kept
// for "Last watched · 2 h ago".
//
// Windows doesn't say which website a browser video comes from, so a music video that the scrobbler
// apps already report as a song (Web Scrobbler) would show up twice. Such a video is marked as music
// here – checked against the current song on every update – and is neither shown nor remembered.

import { getMusic } from "./music.js";

const STALE_MS = 3 * 60 * 1000;
const MIN_LAST_MS = 60 * 1000;
// Base64 of a small JPEG thumbnail (the program shrinks it to 320 px) plus the rest of the update.
const MAX_BODY = 200 * 1024;
const MAX_THUMB = 150 * 1024;
const THUMB_KEEP_MS = 60 * 86_400_000;
const DEVICES = new Set(["pc", "phone"]);
const THUMB_TYPES = { "/9j/": "image/jpeg", iVBORw0KGgo: "image/png" };

const SETUP = [
  "CREATE TABLE IF NOT EXISTS watching (device TEXT PRIMARY KEY, data TEXT NOT NULL, updated INTEGER NOT NULL)",
  // Thumbnails by content hash, so an image is sent and stored once and can be cached for good.
  "CREATE TABLE IF NOT EXISTS watching_thumbs (hash TEXT PRIMARY KEY, data TEXT NOT NULL, added INTEGER NOT NULL)",
];
const READ = "SELECT data, updated FROM watching WHERE device = ?1";
const READ_ALL = "SELECT device, data, updated FROM watching";
const WRITE = "INSERT INTO watching (device, data, updated) VALUES (?1, ?2, ?3) ON CONFLICT(device) DO UPDATE SET data = excluded.data, updated = excluded.updated";
const ADD_THUMB = "INSERT OR IGNORE INTO watching_thumbs (hash, data, added) VALUES (?1, ?2, ?3)";
const READ_THUMB = "SELECT data FROM watching_thumbs WHERE hash = ?1";

async function withTables(db, query) {
  try {
    return await query();
  } catch (err) {
    if (!/no such table/i.test(err.message)) throw err;
    await db.batch(SETUP.map((sql) => db.prepare(sql)));
    return query();
  }
}

const text = (value, max = 160) => {
  const s = String(value ?? "").replace(/\s+/g, " ").trim();
  return s ? s.slice(0, max) : null;
};

// Lower case letters and digits only (any script), for comparing a video title with a song.
const plain = (s) => String(s ?? "").toLowerCase().normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, "");

// Whether the video is the song the scrobbler apps report right now: its title holds the song's
// name, and the title or channel the artist (or the artist's name holds the channel, "DECO*27 - Topic").
export function isSong(item, music) {
  if (!music?.playing || !music.name) return false;
  const title = plain(item.title);
  const channel = plain(item.channel);
  const track = plain(music.name);
  const artist = plain(music.artist);
  if (!track || !title.includes(track)) return false;
  if (!artist) return true;
  return title.includes(artist) || channel.includes(artist) || (channel.length >= 3 && artist.includes(channel.replace(/topic$/, "")));
}

const sha = async (s) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))]
  .slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");

// The thumbnail sent along (base64 JPEG/PNG) → its hash, stored once; or the hash of one sent before.
async function thumbOf(db, item, now) {
  const data = typeof item?.thumb === "string" ? item.thumb.replace(/\s+/g, "") : "";
  if (data && data.length <= MAX_THUMB && Object.keys(THUMB_TYPES).some((p) => data.startsWith(p)) && /^[A-Za-z0-9+/]+=*$/.test(data)) {
    const hash = await sha(data);
    await withTables(db, () => db.prepare(ADD_THUMB).bind(hash, data, now).run());
    return hash;
  }
  return /^[0-9a-f]{16}$/.test(item?.thumbHash ?? "") ? item.thumbHash : null;
}

const MAX_LENGTH_MS = 24 * 3_600_000;
const ms = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= MAX_LENGTH_MS ? Math.round(n) : null;
};

// Keeps only the fields the page shows, in the expected types and lengths. The position in the video
// (if the program knows it) is the one at the time of the update (posAt, the server's clock), so it
// can be carried forward until the next one; length 0 or none = a live stream or unknown.
function clean(item, thumb, now) {
  const title = text(item?.title);
  if (!title) return null;
  const start = Number(item?.start);
  const duration = ms(item?.duration) || null;
  const position = ms(item?.position);
  return {
    title,
    channel: text(item?.channel, 100),
    thumb,
    start: Number.isFinite(start) && start > now - 7 * 86_400_000 && start <= now + 60_000 ? start : now,
    duration,
    position: position == null ? null : duration ? Math.min(position, duration) : position,
    posAt: now,
    paused: item?.paused === true,
  };
}

// Where the video is now: the reported position plus the time since, unless paused.
export function positionNow(item, now = Date.now()) {
  if (item?.position == null) return null;
  const pos = item.paused ? item.position : item.position + Math.max(0, now - (item.posAt ?? now));
  return item.duration ? Math.min(pos, item.duration) : pos;
}

const sameVideo = (a, b) => Boolean(a && b && a.title === b.title && a.channel === b.channel);
const isStale = (updated, now) => now - updated > STALE_MS;
const asLast = (item, device, endedAt) => ({ title: item.title, channel: item.channel, thumb: item.thumb, device, endedAt });

// Picks the winning live item between devices: playing beats paused, then newer start wins.
function pickLive(rows, now) {
  const active = [];
  for (const row of rows) {
    const data = JSON.parse(row.data);
    const live = data.item && !data.item.music ? { ...data.item, device: row.device } : null;
    if (live && !isStale(row.updated, now)) active.push(live);
  }
  active.sort((a, b) => {
    if (Boolean(a.paused) !== Boolean(b.paused)) return a.paused ? 1 : -1;
    return (b.start ?? 0) - (a.start ?? 0);
  });
  return { item: active[0] ?? null, secondary: active[1] ?? null };
}

// POST /api/watching from pc-presence / phone-presence:
// { device: "pc" | "phone", item: { title, channel, start, thumb | thumbHash, position, duration, paused } | null }.
// Answers { thumb: "<hash>" | null } so the program knows the thumbnail arrived.
export async function saveWatching(request, env, fromDesktopProgram) {
  if (!env.PRESENCE_TOKEN || !env.DB) return new Response("Not Found", { status: 404 });
  if (!(await fromDesktopProgram(request, env))) return new Response("Unauthorized", { status: 401 });
  const raw = await request.text();
  if (raw.length > MAX_BODY) return new Response("Payload Too Large", { status: 413 });
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return new Response("Bad Request", { status: 400 });
  }
  const device = DEVICES.has(body?.device) ? body.device : "pc";
  const db = env.DB;
  const now = Date.now();
  const [prevRow, thumb] = await Promise.all([
    withTables(db, () => db.prepare(READ).bind(device).first()),
    body?.item ? thumbOf(db, body.item, now) : null,
  ]);
  const prev = prevRow ? JSON.parse(prevRow.data) : {};
  const prevItem = prevRow && !isStale(prevRow.updated, now) ? prev.item : null;
  const item = body?.item ? clean(body.item, thumb, now) : null;
  if (item) {
    // The same video as before keeps its start (the program's clock may differ) and its music mark.
    if (sameVideo(item, prevItem)) {
      item.start = Math.min(item.start, prevItem.start ?? item.start);
      item.music = Boolean(prevItem.music);
    }
    if (!item.music) item.music = isSong(item, await getMusic(env).catch(() => null));
  }
  // The last video that stopped: the previous one if it changed or stopped, or one that went stale.
  // Only after a minute of watching: a skipped ad or a quick look doesn't replace the last video.
  let last = prev.last ?? null;
  const stopped = prevRow && prev.item && !prev.item.music && !sameVideo(item, prev.item);
  const endedAt = prevRow && (isStale(prevRow.updated, now) ? prevRow.updated : now);
  if (stopped && endedAt - (prev.item.start ?? endedAt) >= MIN_LAST_MS) last = asLast(prev.item, device, endedAt);
  await withTables(db, () => db.prepare(WRITE).bind(device, JSON.stringify({ item, last }), now).run());
  const { results } = await withTables(db, () => db.prepare(READ_ALL).all());
  const { item: active } = pickLive(results, now);
  return Response.json({
    thumb: item?.thumb ?? null,
    activeDevice: active?.device ?? null,
    activePaused: active ? Boolean(active.paused) : null,
  }, { headers: { "cache-control": "no-store" } });
}

const thumbPath = (hash) => (hash ? `/watching/${hash}.jpg` : null);

// { item: { title, channel, thumb, start, duration, position, paused, device, now } | null (watching right now),
//   secondary: { title, channel, thumb, start, duration, position, paused, device, now } | null,
//   last: { title, channel, thumb, device, endedAt } | null }
export async function getWatching(env) {
  if (!env.PRESENCE_TOKEN || !env.DB) return null;
  const { results } = await withTables(env.DB, () => env.DB.prepare(READ_ALL).all());
  const now = Date.now();
  const { item, secondary } = pickLive(results, now);
  let last = null;
  const later = (a, b) => (!b || a.endedAt > b.endedAt ? a : b);
  for (const row of results) {
    const data = JSON.parse(row.data);
    const live = data.item && !data.item.music ? data.item : null;
    if ((!live || isStale(row.updated, now)) && live && row.updated - (live.start ?? row.updated) >= MIN_LAST_MS) {
      last = later(asLast(live, row.device, row.updated), last);
    }
    if (data.last) last = later({ ...data.last, device: data.last.device ?? row.device }, last);
  }
  const withThumb = (v) => v && { ...v, thumb: thumbPath(v.thumb) };
  const enrich = (v) => v && { ...withThumb(v), position: positionNow(v, now), now };
  return { item: enrich(item), secondary: enrich(secondary), last: withThumb(last) };
}

// GET /watching/<hash>.jpg: a stored thumbnail. Its address changes with the image, so it is cached for good.
export async function serveThumb(pathname, env, ctx) {
  const hash = /^\/watching\/([0-9a-f]{16})\.jpg$/.exec(pathname)?.[1];
  if (!hash || !env.DB) return new Response("Not Found", { status: 404 });
  const cache = caches.default;
  const key = new Request(`https://cache.mikubeam.internal/watching/${hash}`);
  const hit = await cache.match(key);
  if (hit) return hit;
  const row = await withTables(env.DB, () => env.DB.prepare(READ_THUMB).bind(hash).first());
  if (!row) return new Response("Not Found", { status: 404 });
  const type = Object.entries(THUMB_TYPES).find(([p]) => row.data.startsWith(p))?.[1] ?? "image/jpeg";
  const bytes = Uint8Array.from(atob(row.data), (c) => c.charCodeAt(0));
  const res = new Response(bytes, {
    headers: { "content-type": type, "cache-control": "public, max-age=31536000, immutable", "x-content-type-options": "nosniff" },
  });
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

// Thumbnails no update has used for 60 days are removed (from the cron run, at most once a day).
export async function pruneThumbs(env) {
  if (!env.DB) return;
  const { results } = await withTables(env.DB, () => env.DB.prepare(READ_ALL).all());
  const used = new Set();
  for (const row of results) {
    const data = JSON.parse(row.data);
    for (const v of [data.item, data.last]) if (v?.thumb) used.add(v.thumb);
  }
  const keep = [...used];
  const marks = keep.map((_, i) => `?${i + 2}`).join(", ");
  const sql = `DELETE FROM watching_thumbs WHERE added < ?1${keep.length ? ` AND hash NOT IN (${marks})` : ""}`;
  await env.DB.prepare(sql).bind(Date.now() - THUMB_KEEP_MS, ...keep).run();
}
