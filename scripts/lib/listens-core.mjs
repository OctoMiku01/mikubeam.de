// The logic behind correcting the listening history, shared by the terminal tool
// (scripts/listens.mjs) and the browser page (scripts/fix-ui.mjs): talking to the worker's
// /1/admin/… API, applying the spelling rules of src/normalize.js to the whole history, and the
// heuristics that spot songs the scrobblers split wrongly from a video title. Nothing here prints;
// the callers decide how to show the results.

import { aliasMap, cleanSong } from "../../src/normalize.js";

export const DUPLICATE_MS = 120_000; // the same song within ±2 minutes counts once, as on the website
const ADMIN_MAX = 100; // the worker takes at most this many changes per request

// The video id of a stored song link (the worker keeps YouTube links in this form; see videoId()
// in src/music.js), or null.
const videoIdOf = (url) => /^https:\/\/(?:music|www)\.youtube\.com\/watch\?v=([\w-]{11})$/.exec(url ?? "")?.[1] ?? null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Validates that remote API URLs use HTTPS so tokens are never sent in plaintext (HTTP allowed only for loopback).
export function assertSafeSiteUrl(site) {
  let u;
  try { u = new URL(String(site)); } catch { throw new Error(`Invalid site URL: ${site}`); }
  const loopback = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1" || u.hostname === "[::1]";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) {
    throw new Error(`Refusing to send token over insecure URL (${site}); use https:// or localhost.`);
  }
  return u.origin + u.pathname.replace(/\/+$/, "");
}

// A connection to the worker's admin API. The token stays in here; nothing returned contains it.
// Without a token (the owner's page /admin/music in the browser) the login cookie is sent instead.
export function createClient({ site, token = null }) {
  const base = token ? assertSafeSiteUrl(site) : String(site).replace(/\/+$/, "");

  // Retries server errors and rate limits a few times; anything else fails at once.
  async function api(path, body) {
    for (let attempt = 1; ; attempt++) {
      const res = await fetch(`${base}/1/admin/${path}`, {
        method: body ? "POST" : "GET",
        headers: { ...(token ? { authorization: `Token ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (res.ok) return res.json();
      const text = await res.text().catch(() => "");
      if (attempt >= 3 || (res.status < 500 && res.status !== 429)) throw new Error(`HTTP ${res.status} ${text}`.trim());
      await sleep(2000 * attempt);
    }
  }

  // Every stored listen, oldest first: { played, artist, track, sentArtist, sentTrack, url }
  // (url: YouTube link or null; an older worker doesn't send it).
  async function allListens() {
    const listens = [];
    let after = [-1, "", ""];
    for (;;) {
      const page = (await api(`listens?count=1000&after=${encodeURIComponent(JSON.stringify(after))}`)).listens;
      for (const [played, artist, track, rawArtist, rawTrack, url = null] of page) {
        listens.push({ played, artist, track, sentArtist: rawArtist ?? artist, sentTrack: rawTrack ?? track, url });
      }
      if (page.length < 1000) return listens;
      const last = page.at(-1);
      after = [last[0], last[1], last[2]];
    }
  }

  const aliasRows = async () => (await api("aliases")).aliases;
  // Songs marked as right ([{ artist, track }], lower case); none from a worker without the list yet.
  const reviewedRows = async () => {
    try {
      return (await api("reviewed")).reviewed;
    } catch (err) {
      if (/^HTTP 404/.test(err.message)) return [];
      throw err;
    }
  };
  // What scripts/vocadb-sync.mjs stored: [{ artist, track, vocadb_id, checked }] (keys in SQLite's
  // lower case, vocadb_id null = looked up but not found).
  const metaRows = async () => (await api("meta")).meta;

  // Sends changes in packages the worker accepts (at most 100).
  async function inChunks(path, key, items) {
    let changed = 0;
    for (let i = 0; i < items.length; i += ADMIN_MAX) {
      changed += (await api(path, { [key]: items.slice(i, i + ADMIN_MAX) })).changed ?? 0;
      await sleep(100);
    }
    return changed;
  }

  return { site: base, api, allListens, aliasRows, reviewedRows, metaRows, inChunks };
}

const pad = (n) => String(n).padStart(2, "0");
export const when = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
export const describe = (l) => {
  const sent = l.sentArtist !== l.artist || l.sentTrack !== l.track ? `   (sent as: ${l.sentArtist} – ${l.sentTrack})` : "";
  return `${when(l.played)}  id ${l.played}  ${l.artist} – ${l.track}${sent}`;
};

// ---------- Corrections ----------

// "<artist> – <title>" counts as another song from now on (artist null = stays). Like every
// correction it only becomes visible in the stored history after cleanHistory().
export const setSongAlias = (client, { artist, track, newArtist = null, newTrack }) =>
  client.api("aliases", { set: [{ artist, track, newArtist, newTrack }] });

// Every song of <artist> counts under <newArtist> from now on.
export const setArtistAlias = (client, { artist, newArtist }) =>
  client.api("aliases", { set: [{ artist, track: "", newArtist }] });

// Removes a correction (track "" = the one for every song); { changed: 0 } if there was none.
export const removeAlias = (client, { artist, track = "" }) =>
  client.api("aliases", { remove: [{ artist, track }] });

// Deletes exactly these listens ({ played, artist, track }); returns how many went.
// A song that looks misparsed but is right ("ByTheWay Sato – Adachi Rei"): left out of
// "suspicious" and the weekly recap from now on, until unmarked.
export const markReviewed = (client, { artist, track }) => client.api("reviewed", { set: [{ artist, track }] });
export const unmarkReviewed = (client, { artist, track }) => client.api("reviewed", { remove: [{ artist, track }] });

export const deleteListens = (client, listens) =>
  client.inChunks("delete", "listens", listens.map(({ played, artist, track }) => ({ played, artist, track })));

// ---------- Applying the rules to the whole history ----------

// What applying the rules and corrections to every listen would change: listens to rename, and
// listens that turn out to be the same song twice within ±2 minutes (e.g. both apps scrobbled it
// under different spellings). renamed: [label, count] per song, in the order first seen.
export function planClean(listens, rows) {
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
    const entry = renamed.get(label) ?? { label, from: { artist: c.artist, track: c.track }, to: { artist: c.newArtist, track: c.newTrack }, count: 0 };
    entry.count++;
    renamed.set(label, entry);
  }
  return { checked: listens.length, changes, duplicates, renamed: [...renamed.values()] };
}

// Carries out a plan: duplicates first (so a rename cannot collide with them), then the renames.
// Returns { renamed, removed } (renamed as counted by the worker).
export async function applyClean(client, plan) {
  if (plan.duplicates.length) await deleteListens(client, plan.duplicates);
  const renamed = plan.changes.length ? await client.inChunks("update", "changes", plan.changes) : 0;
  return { renamed, removed: plan.duplicates.length };
}

// Fetches everything and works out the plan.
export async function planCleanFor(client) {
  const [listens, rows] = await Promise.all([client.allListens(), client.aliasRows()]);
  return planClean(listens, rows);
}

// ---------- Searching ----------

// Listens whose artist or title (also as sent) contains the text, oldest first.
export function matchListens(listens, text) {
  const needle = text.toLowerCase();
  return listens.filter((l) => [l.artist, l.track, l.sentArtist, l.sentTrack].some((s) => s.toLowerCase().includes(needle)));
}

// ---------- Suspicious songs ----------
// The checks live in src/suspicious.js, as the worker's weekly recap uses them too.
import { UNKNOWN_ARTIST, findSuspicious } from "../../src/suspicious.js";
export { UNKNOWN_ARTIST, findSuspicious, fixCommand } from "../../src/suspicious.js";

// The listens grouped into songs by their stored name: { artist, track, listens (count), last
// (the latest listen), sentTracks, sent (distinct [sentArtist, sentTrack] pairs), videos (YouTube
// video ids it was played from, latest first) }.
export function songsOf(listens) {
  const songs = new Map();
  for (const l of listens) {
    const key = `${l.artist}\u001f${l.track}`.toLowerCase();
    const song = songs.get(key) ?? { artist: l.artist, track: l.track, listens: 0, last: l, sentTracks: new Set(), sent: new Map(), videos: new Set() };
    const video = videoIdOf(l.url);
    if (video) {
      song.videos.delete(video);
      song.videos.add(video);
    }
    song.listens++;
    song.last = l; // oldest first, so the latest wins
    song.artist = l.artist;
    song.track = l.track;
    song.sentTracks.add(l.sentTrack);
    song.sent.set(`${l.sentArtist}\u001f${l.sentTrack}`, [l.sentArtist, l.sentTrack]);
    songs.set(key, song);
  }
  return [...songs.values()].map((s) => ({ ...s, sentTracks: [...s.sentTracks], sent: [...s.sent.values()], videos: [...s.videos].reverse() }));
}

// The suspicious songs of a history, most played first, without the ones marked as right:
// { found, songs (how many songs in all), reviewed (how many were left out as marked) }.
export function suspiciousSongs(listens, reviewedRows = []) {
  const list = songsOf(listens);
  const marked = new Set(reviewedRows.map((r) => `${r.artist}\u001f${r.track}`));
  const all = findSuspicious(list).sort((a, b) => b.listens - a.listens || b.last.played - a.last.played);
  const found = all.filter((s) => !marked.has(`${s.artist}\u001f${s.track}`.toLowerCase()));
  return { found, songs: list.length, reviewed: all.length - found.length };
}

// ---------- Not found on VocaDB ----------
// SQLite's lower() only knows A–Z; the keys in song_meta are made that way (as in vocadb-sync.mjs).
const sqlLower = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

// The songs scripts/vocadb-sync.mjs looked up but VocaDB didn't know (a song_meta row without
// vocadb_id), most played first, without the ones marked as right: { found (songs as songsOf(),
// plus checked: when they were looked up), looked (how many songs were looked up in all),
// reviewed (how many were left out as marked) }. A song renamed since has no row under its new
// name yet, so it waits for the next sync instead of showing up here.
export function notFoundSongs(listens, metaRows, reviewedRows = []) {
  const meta = new Map(metaRows.map((m) => [`${m.artist}\u001f${m.track}`, m]));
  const marked = new Set(reviewedRows.map((r) => `${r.artist}\u001f${r.track}`));
  let looked = 0;
  const all = [];
  for (const s of songsOf(listens)) {
    const m = meta.get(sqlLower(`${s.artist}\u001f${s.track}`));
    if (!m) continue;
    looked++;
    if (m.vocadb_id == null) all.push({ ...s, checked: m.checked });
  }
  all.sort((a, b) => b.listens - a.listens || b.last.played - a.last.played);
  const found = all.filter((s) => !marked.has(`${s.artist}\u001f${s.track}`.toLowerCase()));
  return { found, looked, reviewed: all.length - found.length };
}

// What the fix of a suspicious song means for a form: the new artist and title, whether the
// artist is unknown (to be filled in), and whether it is a rename of the artist for every song.
export function suggestion(s) {
  const fix = s.fix;
  if (fix?.renameArtist) return { artist: fix.renameArtist, title: s.track, unknownArtist: false, everySong: true };
  if (!fix) return { artist: s.artist, title: s.track, unknownArtist: false, everySong: false };
  const unknownArtist = fix.artist === UNKNOWN_ARTIST;
  return { artist: unknownArtist ? "" : fix.artist ?? s.artist, title: fix.title, unknownArtist, everySong: false };
}

// What to look up for a song in VocaDB / MusicBrainz (scripts/lib/song-lookup.mjs): the titles to
// search for (the suggested fix first), the artist if known, and its videos.
export function lookupQuery(s, start = suggestion(s)) {
  const artist = start.unknownArtist ? null : start.artist || null;
  return { titles: [start.title, s.track], artist, videos: s.videos ?? [] };
}
