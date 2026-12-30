// "Right now" box: live status from Twitch, the current song from the owner's scrobbler apps
// (see music.js) and the games from the owner's Discord status (see presence.js). Twitch is cached
// briefly in the Cloudflare cache; a source without credentials is simply skipped.

import { getGames, getTopGames as topGamesFromDb } from "./presence.js";
import { getWatching } from "./watching.js";
import { getArtist, getListeningStreak, getMusic, getMusicStats, getRecentListens, getRecentSongs, getSong, getSongPlays, getTopListens, getVoice, getYearReview, RANGES, songRank, videoId } from "./music.js";
import { blockYoutube, pickResult, songKey, storedCover, storedCovers, storeCover, youtubeBlocked } from "./covers.js";

const CACHE = "https://cache.mikubeam.internal/now/";
const TWITCH_TTL_S = 60;
// Song lookup in D1 plus at most 1 s artwork search for a new song must fit in here.
const TIMEOUT_MS = 2500;

async function cached(key, ttl, load) {
  const cache = caches.default;
  const request = new Request(CACHE + key);
  const hit = await cache.match(request);
  if (hit) return hit.json();
  const value = await load();
  await cache.put(request, new Response(JSON.stringify(value), {
    headers: { "content-type": "application/json", "cache-control": `max-age=${ttl}` },
  }));
  return value;
}

// App access token (client credentials), kept until shortly before it expires.
async function twitchToken(env) {
  return cached("twitch-token", 24 * 60 * 60, async () => {
    const params = new URLSearchParams({
      client_id: env.TWITCH_CLIENT_ID,
      client_secret: env.TWITCH_CLIENT_SECRET,
      grant_type: "client_credentials",
    });
    const res = await fetch("https://id.twitch.tv/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: params,
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`Twitch token: HTTP ${res.status}`);
    return (await res.json()).access_token;
  });
}

async function twitchStatus(login, env) {
  if (!login || !env.TWITCH_CLIENT_ID || !env.TWITCH_CLIENT_SECRET) return null;
  return cached(`twitch-${login.toLowerCase()}`, TWITCH_TTL_S, async () => {
    const res = await fetch(`https://api.twitch.tv/helix/streams?user_login=${encodeURIComponent(login)}`, {
      headers: { "client-id": env.TWITCH_CLIENT_ID, authorization: `Bearer ${await twitchToken(env)}` },
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 401) {
      // Token revoked or expired early: forget it, the next request fetches a new one.
      await caches.default.delete(new Request(CACHE + "twitch-token"));
    }
    if (!res.ok) throw new Error(`Twitch streams: HTTP ${res.status}`);
    const stream = (await res.json()).data?.[0];
    return stream
      ? { live: true, title: stream.title, game: stream.game_name, viewers: stream.viewer_count, url: `https://www.twitch.tv/${login}` }
      : { live: false };
  });
}

// Album art and game icons may only come from these image servers and path prefixes.
const ALBUM_COVER_RULES = [
  { host: /^is\d+-ssl\.mzstatic\.com$/, path: /^\/image\// }, // iTunes
  { host: /^(?:cdn-images|e-cdns-images)\.dzcdn\.net$/, path: /^\/images\// }, // Deezer
  { host: /^i\.ytimg\.com$/, path: /^\/vi\// }, // YouTube thumbnails
];
const COVER_RULES = [
  ...ALBUM_COVER_RULES,
  { host: /^(?:cdn\.discordapp\.com|media\.discordapp\.net)$/, path: /^\/(?:app-icons|app-assets)\// }, // Discord game icons only
];
const matchesCoverRules = (url, rules) => {
  try {
    const raw = String(url ?? "");
    if (/%2e|%2f|%5c/i.test(raw)) return false;
    const u = new URL(raw);
    if (u.protocol !== "https:" || u.port !== "" || u.username || u.password) return false;
    const rule = rules.find((r) => r.host.test(u.hostname) && r.path.test(u.pathname));
    if (!rule) return false;
    if (u.search && !/^\?size=\d{2,4}$/.test(u.search)) return false;
    return true;
  } catch {
    return false;
  }
};
export const isCoverUrl = (url) => matchesCoverRules(url, COVER_RULES);
const SAFE_COVER_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"]);
const MAX_COVER_BYTES = 2 * 1024 * 1024;
const COVER_TTL_S = 7 * 24 * 60 * 60;
const COVER_TIMEOUT_MS = 1000;

// Artwork for a song (the scrobbler apps send none): iTunes and Deezer; if neither knows the song,
// the thumbnail of the YouTube video it was played from (Web Scrobbler sends that link, so no
// search is needed); and only without one, a YouTube search. Every result is kept in D1 (see
// covers.js), so a song is searched only once; the Cloudflare cache in front of it saves the
// database lookup on repeated visits. video = YouTube video ID or null.
// Returns { url, wide } – wide marks a 16:9 YouTube thumbnail – and throws if the search failed
// for now (a service unreachable, YouTube quota used up); that is retried after 10 minutes.
const RETRY_CACHE_S = 10 * 60;

// Bumped by a cover change on /admin/covers (site settings, auth.js); serve() passes it in on every
// request. Part of the cache key, so every Cloudflare location reads the songs from D1 again
// instead of showing its cached cover for up to a week.
let coverEpoch = 0;
export function setCoverEpoch(value) {
  coverEpoch = Number(value) || 0;
}

const coverCacheRequest = (artist, name) =>
  // cover5: since results must be by the song's artist (pickResult); older keys may hold wrong ones.
  new Request(`${CACHE}cover5-${coverEpoch ? `${coverEpoch}-` : ""}${encodeURIComponent(`${artist}|${name}`.toLowerCase().slice(0, 150))}`);

async function findCover(artist, name, env, video = null) {
  const request = coverCacheRequest(artist, name);
  const hit = await caches.default.match(request);
  let result = hit ? await hit.json() : null;
  // A song that had no cover so far gets its video's thumbnail once it comes with a video.
  if (result && !result.url && video) result = null;
  // After a failed search, the cover may have come in since – from the cron job or the desktop
  // program, maybe through another Cloudflare location whose cache this one doesn't see.
  if (result?.retry) {
    const stored = await storedCover(env, songKey(artist, name)).catch(() => null);
    if (stored?.url) result = null;
  }
  const fresh = !result;
  if (fresh) result = await loadCover(songKey(artist, name), artist, name, env, video);
  if (fresh) {
    await caches.default.put(request, new Response(JSON.stringify(result), {
      headers: { "content-type": "application/json", "cache-control": `max-age=${result.retry ? RETRY_CACHE_S : COVER_TTL_S}` },
    }));
  }
  // After an error the thumbnail still shows (it just isn't kept); without one, it's a failure.
  if (result.retry && !result.url) throw new Error("cover search failed");
  return { url: result.url ?? null, wide: Boolean(result.wide) };
}

async function loadCover(song, artist, name, env, video) {
  const stored = await storedCover(env, song).catch((err) => {
    console.warn(`Stored cover: ${err.message}`);
    return null;
  });
  if (stored && (stored.url || !video || stored.manual)) return stored;
  const result = await searchCover(artist, name, env, video);
  if (!result.retry) await storeCover(env, song, result).catch((err) => console.warn(`Store cover: ${err.message}`));
  return result;
}

// { url, wide } (url null = no service knows the song) or { retry: true } (with the video's
// thumbnail as url if there is one).
async function searchCover(artist, name, env, video) {
  // iTunes and Deezer are asked at the same time; iTunes wins if both know the song.
  // null = "service answered, no cover", undefined = "request failed".
  const [itunes, deezer] = await Promise.all([itunesCover(artist, name), deezerCover(artist, name)]);
  if (itunes || deezer) return { url: itunes || deezer, wide: false };
  // The video's own thumbnail ("medium", 320×180, like the search below) needs no request.
  const thumbnail = video ? `https://i.ytimg.com/vi/${video}/mqdefault.jpg` : null;
  // After an error, iTunes and Deezer are asked again later; meanwhile the thumbnail shows.
  if (thumbnail) return itunes === undefined || deezer === undefined ? { retry: true, url: thumbnail, wide: true } : { url: thumbnail, wide: true };
  if (deezer === undefined) return { retry: true };
  // A YouTube search only when Deezer really answered and doesn't know the song – and iTunes either
  // doesn't know it either or failed. iTunes nearly always fails for the worker (HTTP 429/403:
  // Cloudflare's addresses are shared with many others), so waiting for it could take forever.
  // YouTube's daily quota is small (100 searches), but its answer is kept like any other (a found
  // picture, or "no cover", searched again after 30 days), so each song costs one search at most.
  const youtube = await youtubeCover(artist, name, env);
  if (youtube === undefined) return { retry: true };
  return { url: youtube, wide: Boolean(youtube) };
}

// YouTube Data API search in the Music category. "Artist - Topic" channels (auto-generated by
// YouTube) use the official album art as thumbnail, so their videos are preferred.
async function youtubeCover(artist, name, env) {
  if (!env.YOUTUBE_API_KEY) return null;
  if (await youtubeBlocked(env)) return undefined;
  try {
    const params = new URLSearchParams({
      part: "snippet", type: "video", videoCategoryId: "10", maxResults: "5",
      q: `${artist} ${name}`,
    });
    const res = await fetch(`https://www.googleapis.com/youtube/v3/search?${params}`, {
      headers: { "x-goog-api-key": env.YOUTUBE_API_KEY },
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      // Quota used up: leave YouTube alone until it resets instead of asking on every visit.
      const reason = (await res.json().catch(() => null))?.error?.errors?.[0]?.reason ?? "";
      if (res.status === 403 && /quotaExceeded|dailyLimitExceeded/.test(reason)) {
        await blockYoutube(env).catch((err) => console.warn(`YouTube block: ${err.message}`));
      }
      throw new Error(`HTTP ${res.status}${reason ? ` (${reason})` : ""}`);
    }
    const items = (await res.json()).items ?? [];
    const pick = items.find((i) => / - Topic$/.test(i.snippet?.channelTitle ?? "")) ?? items[0];
    // "medium" is the 16:9 thumbnail (320×180) without black bars; the page crops it to the
    // center square, where a Topic upload has its album art.
    const url = pick?.snippet?.thumbnails?.medium?.url;
    return url && isCoverUrl(url) ? url : null;
  } catch (err) {
    console.warn(`YouTube cover: ${err.message}`);
    return undefined;
  }
}

async function itunesCover(artist, name) {
  try {
    const params = new URLSearchParams({ term: `${artist} ${name}`, entity: "song", limit: "10", country: "JP" });
    const res = await fetch(`https://itunes.apple.com/search?${params}`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // Only a result by the song's artist (see pickResult in covers.js).
    const art = pickResult((await res.json()).results, artist, name, (r) => r.artistName, (r) => r.trackName)?.artworkUrl100;
    // artworkUrl100 is 100×100; the same URL with a different size gives a sharper image.
    return art && isCoverUrl(art) ? art.replace(/\/100x100bb\./, "/300x300bb.") : null;
  } catch (err) {
    console.warn(`iTunes cover: ${err.message}`);
    return undefined;
  }
}

async function deezerCover(artist, name) {
  try {
    const res = await fetch(`https://api.deezer.com/search?limit=10&q=${encodeURIComponent(`${artist} ${name}`)}`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    // Deezer reports errors (e.g. "Quota limit exceeded") with status 200: a failure, not "no cover".
    if (body.error) throw new Error(body.error.message || body.error.type || "error");
    const art = pickResult(body.data, artist, name, (r) => r.artist?.name, (r) => r.title)?.album?.cover_medium; // 250×250
    return art && isCoverUrl(art) ? art : null;
  } catch (err) {
    console.warn(`Deezer cover: ${err.message}`);
    return undefined;
  }
}

// Cover for the desktop program's Discord status (GET /api/cover): the same search and cache as
// the "right now" box, so Discord and the site show the same picture. Returns the image server's
// own URL, since Discord loads it itself. { url: null } = nothing found.
export const lookupCover = (artist, name, env, video = null) => findCover(artist, name, env, video);

// A cover the desktop program found itself (POST /api/cover). Its iTunes search runs from a home
// connection, which iTunes doesn't throttle like Cloudflare's shared addresses (HTTP 403/429 in
// the logs). Kept like a search result – in D1 and the cache, so the page shows it right away –
// unless the song already has a cover. Only iTunes and Deezer images are taken.
// Returns whether it was kept.
export async function rememberCover(artist, name, url, env) {
  if (!isCoverUrl(url) || !/^is\d+-ssl\.mzstatic\.com$|\.dzcdn\.net$/.test(new URL(url).hostname)) return false;
  const song = songKey(artist, name);
  const stored = await storedCover(env, song).catch(() => null);
  if (stored?.url || stored?.manual) return false;
  const result = { url, wide: false };
  await storeCover(env, song, result);
  await caches.default.put(coverCacheRequest(artist, name), new Response(JSON.stringify(result), {
    headers: { "content-type": "application/json", "cache-control": `max-age=${COVER_TTL_S}` },
  }));
  return true;
}

// Cron job (every 5 minutes, see wrangler.jsonc): songs without a stored result – their search
// failed, mostly because iTunes and Deezer throttled the worker, and nobody (e.g. the desktop
// program, when the computer is off) filled in the cover since – are searched again: first the song
// playing right now, then the most recently played ones of the last 3 days. Only a few per run, with
// a pause in between to stay under iTunes' limit. Only recent songs: older ones (like an imported
// history) show up only in the top lists, which search for themselves, and searching them all here
// could use up the small YouTube quota.
const CATCH_UP_DAYS = 3;
const CATCH_UP_PER_RUN = 3;
const CATCH_UP_PAUSE_MS = 3000;

export async function catchUpCovers(env) {
  if (!env.DB) return;
  const [current, recent] = await Promise.all([
    getMusic(env).catch(() => null),
    getRecentSongs(env, Date.now() - CATCH_UP_DAYS * 86_400_000, 89),
  ]);
  // A song is scrobbled only once it counts as played; the one playing now isn't in listens yet.
  const songs = [...(current?.playing ? [{ artist: current.artist, name: current.name, url: current.url }] : []), ...recent];
  const stored = await storedCovers(env, songs.map((s) => songKey(s.artist, s.name)));
  const seen = new Set();
  const missing = songs.filter((s) => {
    const key = songKey(s.artist, s.name);
    if (stored.has(key) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (!missing.length) return;
  const picked = missing.slice(0, CATCH_UP_PER_RUN);
  const results = [];
  for (const [i, s] of picked.entries()) {
    if (i) await new Promise((resolve) => setTimeout(resolve, CATCH_UP_PAUSE_MS));
    const result = await loadCover(songKey(s.artist, s.name), s.artist, s.name, env, videoId(s.url)).catch(() => ({ retry: true }));
    results.push(result.retry ? "failed" : result.url ? "found" : "none");
  }
  console.log(`Cover catch-up: ${missing.length} songs without a result; tried ${picked.length}: ${results.join(", ")}`);
}

export const coverPath = (url) => (url ? `/cover?src=${encodeURIComponent(url)}` : null);

// What can be set by hand on /admin/covers: an image on one of the allowed servers (iTunes,
// Deezer, YouTube thumbnails – the ones /cover serves) or a YouTube link, which becomes the video's
// thumbnail as for songs played on YouTube. { url, wide } or null.
export function coverFromInput(input) {
  const s = String(input ?? "").trim();
  const yt = /^https:\/\/(?:(?:www\.|m\.|music\.)?youtube\.com\/(?:watch\?(?:[^#]*&)?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([\w-]{11})/.exec(s);
  if (yt) return { url: `https://i.ytimg.com/vi/${yt[1]}/mqdefault.jpg`, wide: true };
  if (!matchesCoverRules(s, ALBUM_COVER_RULES)) return null;
  return { url: s, wide: new URL(s).hostname === "i.ytimg.com" };
}

// A slow artwork search must not hold up the song itself. It still finishes in the background
// (waitUntil) and lands in the cache, so the next refresh shows the cover.
async function coverFor(artist, name, url, env, ctx) {
  const search = findCover(artist, name, env, videoId(url)).catch(() => null);
  ctx?.waitUntil(search);
  return (await Promise.race([search, timeout(COVER_TIMEOUT_MS)]))?.url ?? null;
}

async function musicTrack(env, ctx) {
  const track = await getMusic(env);
  if (!track) return null;
  return {
    playing: track.playing,
    playedAt: track.playedAt,
    name: track.name,
    artist: track.artist,
    url: track.url,
    cover: coverPath(await coverFor(track.artist, track.name, track.url, env, ctx)),
  };
}

// Top songs of the last 7 days, counted from the listens in D1 (a week of listens, so kept 5 minutes
// rather than read on every visit). Covers come from the same search as the "right now" box (cached
// per song); a slow one shows up on a later visit.
// skip(track) leaves songs out (the owner's block list for visitors, auth.js); `extra` more are
// read so the list still gets full.
export async function getTopSongs(config, env, ctx, { skip = null, extra = 0 } = {}) {
  const limit = Math.min(10, Math.max(0, Number(config.now?.topSongs ?? 0)));
  if (!config.now?.music || !limit) return null;
  try {
    const count = Math.min(30, limit + extra);
    let list = await Promise.race([cached(`music-top-${count}`, 300, () => getTopListens(env, count)), timeout(TIMEOUT_MS)]);
    if (!list) return null;
    list = (skip ? list.filter((t) => !skip(t)) : list).slice(0, limit);
    return Promise.all(list.map(async (track) => ({
      ...track,
      cover: coverPath(await coverFor(track.artist, track.name, track.url, env, ctx)),
    })));
  } catch (err) {
    console.warn(`Top songs: ${err.message}`);
    return null;
  }
}

// Days in a row with music for the start page ({ days, since }), cached for 10 minutes; null if
// music isn't set up or the lookup fails.
export async function getStreak(config, env) {
  if (!config.now?.music || !env.DB) return null;
  return safe(cached("music-streak", 600, () => getListeningStreak(env)), "Streak");
}

// ---------- /music ----------

// The numbers of a range are cached briefly (longer for the big ranges, which read the most rows).
const STATS_TTL_S = { week: 300, month: 600, year: 1800, all: 3600 };
// Cover searches started by one view of /music; the rest follow on later views. Keeps the page
// well inside the 50 subrequests a free Worker may make per request.
const MAX_SEARCHES_PER_VIEW = 6;
const RECENT_COUNT = 30;

// Covers for the songs of a page: all stored ones in one query; missing ones are searched only
// where asked (search = true), and at most MAX_SEARCHES_PER_VIEW per view.
// cover(song, search) → path or null; withCover(list, search, pick) adds .cover to each item.
async function pageCovers(env, ctx, songs) {
  const stored = await storedCovers(env, songs.map((s) => songKey(s.artist, s.name))).catch(() => new Map());
  const pending = new Map();
  let searches = 0;
  const cover = async (song, search) => {
    const key = songKey(song.artist, song.name);
    const known = stored.get(key);
    const video = videoId(song.url);
    if (known?.url) return coverPath(known.url);
    if (pending.has(key)) return pending.get(key);
    const thumbnail = video ? `https://i.ytimg.com/vi/${video}/mqdefault.jpg` : null;
    if (known || !search || searches >= MAX_SEARCHES_PER_VIEW) return coverPath(thumbnail);
    searches++;
    const lookup = coverFor(song.artist, song.name, song.url, env, ctx).then((url) => coverPath(url));
    pending.set(key, lookup);
    return lookup;
  };
  const withCover = (list, search, pick = (x) => x) => Promise.all(list.map(async (x) => ({ ...x, cover: await cover(pick(x), search) })));
  return { cover, withCover };
}

// { range, stats, recent, nowPlaying } for the /music page, with covers; null if not set up.
export async function getMusicPage(config, env, ctx, rangeName) {
  if (!config.now?.music || !env.DB) return null;
  const range = Object.hasOwn(RANGES, rangeName) ? rangeName : "week";
  try {
    const [stats, recent, current] = await Promise.all([
      cached(`music-stats3-${range}`, STATS_TTL_S[range], () => getMusicStats(env, range)),
      getRecentListens(env, RECENT_COUNT),
      getMusic(env).catch(() => null),
    ]);
    if (!stats) return null;
    const nowPlaying = current?.playing ? current : null;
    const { cover, withCover } = await pageCovers(env, ctx, [
      ...stats.topSongs, ...stats.topArtists.map((a) => a.coverSong), ...recent, ...(stats.yearAgo?.songs ?? []),
      ...(stats.discovered ?? []), ...(stats.forgotten ?? []),
      ...(nowPlaying ? [{ artist: nowPlaying.artist, name: nowPlaying.name, url: nowPlaying.url }] : []),
    ]);
    // Resolve search-enabled lists first so discovery/recent lists reuse any cover found in this request.
    const [topSongs, topArtists, nowCover, agoSongs] = await Promise.all([
      withCover(stats.topSongs, true),
      withCover(stats.topArtists, true, (a) => a.coverSong),
      nowPlaying ? cover({ artist: nowPlaying.artist, name: nowPlaying.name, url: nowPlaying.url }, true) : null,
      stats.yearAgo ? withCover(stats.yearAgo.songs, true) : null, // "A year ago" (yearago.js)
    ]);
    const [recentList, discoveredSongs, forgottenSongs] = await Promise.all([
      withCover(recent, false),
      stats.discovered?.length ? withCover(stats.discovered, false) : null,
      stats.forgotten?.length ? withCover(stats.forgotten, false) : null,
    ]);
    return {
      range,
      stats: {
        ...stats,
        topSongs,
        topArtists,
        yearAgo: stats.yearAgo && { ...stats.yearAgo, songs: agoSongs },
        discovered: discoveredSongs,
        forgotten: forgottenSongs,
      },
      recent: recentList,
      nowPlaying: nowPlaying && { ...nowPlaying, cover: nowCover },
    };
  } catch (err) {
    console.warn(`Music page: ${err.message}`);
    return null;
  }
}

// /music/<year>: the year in review with covers (see getYearReview); null if not set up.
// A past year no longer changes much, so it is kept a day; the current year an hour.
export async function getYearPage(config, env, ctx, year) {
  if (!config.now?.music || !env.DB) return null;
  try {
    const current = year === new Date(Date.now() + 3_600_000).getUTCFullYear();
    const review = await cached(`music-year3-${year}`, current ? 3600 : 86_400, () => getYearReview(env, year));
    if (!review) return null;
    const single = (x) => (x ? [x] : []);
    const { withCover } = await pageCovers(env, ctx, [
      ...review.topSongs, ...review.topArtists.map((a) => a.coverSong), ...review.monthSongs,
      ...single(review.onRepeat), ...single(review.first),
    ]);
    const [topSongs, topArtists, monthSongs, onRepeat, first] = await Promise.all([
      withCover(review.topSongs, true),
      withCover(review.topArtists, true, (a) => a.coverSong),
      withCover(review.monthSongs, true),
      withCover(single(review.onRepeat), true),
      withCover(single(review.first), false),
    ]);
    return { ...review, current, topSongs, topArtists, monthSongs, onRepeat: onRepeat[0] ?? null, first: first[0] ?? null };
  } catch (err) {
    console.warn(`Year in review: ${err.message}`);
    return null;
  }
}

// /music/artist/<name>: one artist's numbers with covers (see getArtist), kept an hour.
// { found: false } if the artist was never scrobbled (cached too, so probing random names doesn't
// hit D1 every time); null if music isn't set up or the lookup failed.
// The cache key uses the name lower-cased like SQLite's lower() (ASCII only), so every spelling
// that finds the same listens shares one entry.
export async function getArtistPage(config, env, ctx, name) {
  if (!config.now?.music || !env.DB) return null;
  try {
    const key = name.replace(/[A-Z]+/g, (s) => s.toLowerCase()).slice(0, 150);
    const artist = await cached(`music-artist2-${encodeURIComponent(key)}`, 3600, async () => (await getArtist(env, name)) ?? { found: false });
    if (artist.found === false) return artist;
    const { withCover } = await pageCovers(env, ctx, [...artist.songs, ...artist.recent]);
    const [songs, recent] = await Promise.all([withCover(artist.songs, true), withCover(artist.recent, false)]);
    return { ...artist, songs, recent };
  } catch (err) {
    console.warn(`Artist page: ${err.message}`);
    return null;
  }
}

// The same lower-casing as SQLite's lower() (ASCII only), for cache keys.
const asciiLower = (s) => s.replace(/[A-Z]+/g, (x) => x.toLowerCase());

// /music/song/<artist>/<track>: one song's numbers with its cover (see getSong), kept an hour.
// { found: false } for a song never scrobbled (cached as well); null if not set up or failed.
export async function getSongPage(config, env, ctx, artist, track) {
  if (!config.now?.music || !env.DB) return null;
  try {
    const key = encodeURIComponent(`${asciiLower(artist).slice(0, 80)}\u001f${asciiLower(track).slice(0, 80)}`);
    const song = await cached(`music-song-${key}`, 3600, async () => {
      const found = await getSong(env, artist, track);
      if (!found) return { found: false };
      // Every song's plays (all of listens) are read once an hour, not for each song page.
      const allPlays = await cached("music-song-plays", 3600, () => getSongPlays(env)).catch(() => null);
      return { ...found, rank: allPlays ? songRank(allPlays, found.totals.plays) : null };
    });
    if (song.found === false) return song;
    const { cover } = await pageCovers(env, ctx, [song]);
    return { ...song, cover: await cover(song, true) };
  } catch (err) {
    console.warn(`Song page: ${err.message}`);
    return null;
  }
}

// /music/voice/<name>: the songs and artists of one voice synthesizer with covers (see getVoice),
// kept an hour. { found: false } and null as for the song pages.
export async function getVoicePage(config, env, ctx, name) {
  if (!config.now?.music || !env.DB) return null;
  try {
    const voice = await cached(`music-voice-${encodeURIComponent(asciiLower(name).slice(0, 150))}`, 3600, async () => (await getVoice(env, name)) ?? { found: false });
    if (voice.found === false) return voice;
    const { withCover } = await pageCovers(env, ctx, [...voice.songs, ...voice.artists.map((a) => a.coverSong)]);
    const [songs, artists] = await Promise.all([withCover(voice.songs, true), withCover(voice.artists, true, (a) => a.coverSong)]);
    return { ...voice, songs, artists };
  } catch (err) {
    console.warn(`Voice page: ${err.message}`);
    return null;
  }
}

const timeout = (ms) => new Promise((resolve) => setTimeout(() => resolve(null), ms));
const safe = (promise, label) =>
  Promise.race([promise, timeout(TIMEOUT_MS)]).catch((err) => {
    console.warn(`${label}: ${err.message}`);
    return null;
  });

// "Top games this week": play time per game from the Discord status (counted in presence.js).
// skip(game) / extra: as for getTopSongs.
export async function getTopGames(config, env, { skip = null, extra = 0 } = {}) {
  const limit = Math.min(10, Math.max(0, Number(config.now?.topGames ?? 0)));
  if (!config.now?.discord || !limit) return null;
  const load = async () => (await topGamesFromDb(env, Math.min(30, limit + extra)))
    ?.filter((g) => !skip?.(g)).slice(0, limit).map((g) => ({ ...g, icon: coverPath(g.icon) })) ?? null;
  return safe(load(), "Top games");
}

// { games: [...], last: {...} | null } with icons served through /cover.
async function discordGames(env) {
  const result = await getGames(env);
  if (!result) return null;
  const withIcon = (g) => ({ ...g, icon: coverPath(g.icon) });
  return { games: result.games.map(withIcon), last: result.last && withIcon(result.last) };
}

// { twitch: {...} | null, music: {...} | null, games: { games: [...], last: {...} | null } | null,
//   watching: { item: {...} | null, last: {...} | null } | null }
export async function getNow(config, env, ctx) {
  const now = config.now ?? {};
  const [twitch, music, games, watching] = await Promise.all([
    safe(twitchStatus(now.twitch, env), "Twitch"),
    now.music ? safe(musicTrack(env, ctx), "Music") : null,
    now.discord ? safe(discordGames(env), "Discord") : null,
    now.watching ? safe(getWatching(env), "Watching") : null,
  ]);
  return { twitch, music, games, watching };
}

// /cover?src=<url>: album art served through the worker so visitors' browsers don't contact
// Apple, Deezer or YouTube themselves. Only the allowed image servers and raster image responses pass.
export async function serveCover(src) {
  if (!src || !isCoverUrl(src)) return new Response("Not Found", { status: 404 });
  let res;
  try {
    // Cloudflare Workers only supports "follow" and "manual" (not "error"); "manual" stops redirects
    // and any 3xx response is rejected below by !res.ok.
    res = await fetch(src, {
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
      cf: { cacheTtl: COVER_TTL_S, cacheEverything: true },
    });
  } catch {
    return new Response("Not Found", { status: 404 });
  }
  const mime = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const rawLen = res.headers.get("content-length");
  const len = rawLen == null ? 0 : Number(rawLen);
  if (!res.ok || !SAFE_COVER_TYPES.has(mime) || !Number.isFinite(len) || len < 0 || len > MAX_COVER_BYTES) {
    res.body?.cancel?.().catch(() => {});
    return new Response("Not Found", { status: 404 });
  }
  let body = res.body;
  if (body && typeof TransformStream === "function") {
    let seen = 0;
    body = body.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        seen += chunk?.byteLength ?? chunk?.length ?? 0;
        if (seen > MAX_COVER_BYTES) {
          controller.error(new Error("cover too large"));
          return;
        }
        controller.enqueue(chunk);
      },
    }));
  }
  return new Response(body, {
    headers: {
      "content-type": mime,
      "cache-control": "public, max-age=604800",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cross-origin-resource-policy": "same-origin",
    },
  });
}
