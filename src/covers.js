// Album art search results, kept for good in D1 (table covers) so every song is searched only once
// – not again per Cloudflare location or whenever the Cloudflare cache drops an entry. "No cover
// found" is searched again after 30 days; every entry is removed after a year (a song played
// again then gets one new search). When the YouTube quota runs out, YouTube is left alone until
// it resets (table flags). Both tables are created on first use.

const RECHECK_MS = 30 * 86_400_000;
const KEEP_MS = 365 * 86_400_000;
// "checked" of a cover set by hand on /admin/covers: never searched again, never pruned, and no
// automatic result (video thumbnail, desktop program) replaces it.
export const MANUAL = Number.MAX_SAFE_INTEGER;

const SETUP = [
  "CREATE TABLE IF NOT EXISTS covers (song TEXT PRIMARY KEY, url TEXT, wide INTEGER NOT NULL DEFAULT 0, checked INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS flags (name TEXT PRIMARY KEY, until INTEGER NOT NULL)",
];
const READ = "SELECT url, wide, checked FROM covers WHERE song = ?1";
const WRITE = "INSERT INTO covers (song, url, wide, checked) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(song) DO UPDATE SET url = excluded.url, wide = excluded.wide, checked = excluded.checked";
const PRUNE = "DELETE FROM covers WHERE checked < ?1";
const READ_FLAG = "SELECT until FROM flags WHERE name = ?1";
const WRITE_FLAG = "INSERT INTO flags (name, until) VALUES (?1, ?2) ON CONFLICT(name) DO UPDATE SET until = excluded.until";
const YOUTUBE_QUOTA = "youtube-quota";

async function withTables(db, query) {
  try {
    return await query();
  } catch (err) {
    if (!/no such table/i.test(err.message)) throw err;
    await db.batch(SETUP.map((sql) => db.prepare(sql)));
    return query();
  }
}

// The stored result for a song ("artist|title" in lower case): { url, wide, manual } – url null
// for "no cover" – or null when the song still has to be searched.
export async function storedCover(env, song) {
  if (!env.DB) return null;
  const row = await withTables(env.DB, () => env.DB.prepare(READ).bind(song).first());
  if (!row || (!row.url && row.checked < Date.now() - RECHECK_MS)) return null;
  return { url: row.url, wide: Boolean(row.wide), manual: row.checked === MANUAL };
}

// /admin/covers: a cover set by hand ({ url, wide }; url null = "no cover"), or remove = true to
// forget the song's result so it is searched again.
export async function setCoverByHand(env, song, { url = null, wide = false, remove = false }) {
  const db = env.DB;
  await withTables(db, () => (remove
    ? db.prepare("DELETE FROM covers WHERE song = ?1").bind(song)
    : db.prepare(WRITE).bind(song, url, wide ? 1 : 0, MANUAL)).run());
}

// Saves a search result. New entries are rare (a song heard for the first time), so year-old
// entries are cleared out at the same time.
export async function storeCover(env, song, { url, wide }) {
  if (!env.DB) return;
  const db = env.DB;
  const now = Date.now();
  await withTables(db, () => db.batch([
    db.prepare(WRITE).bind(song, url ?? null, wide ? 1 : 0, now),
    db.prepare(PRUNE).bind(now - KEEP_MS),
  ]));
}

// Whether the YouTube quota ran out and hasn't reset yet.
export async function youtubeBlocked(env) {
  if (!env.DB) return false;
  try {
    const row = await withTables(env.DB, () => env.DB.prepare(READ_FLAG).bind(YOUTUBE_QUOTA).first());
    return Boolean(row && row.until > Date.now());
  } catch {
    return false;
  }
}

// The YouTube quota resets at midnight Pacific time; one minute later YouTube is asked again.
export function nextQuotaReset(now = Date.now()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles", hourCycle: "h23", hour: "numeric", minute: "numeric", second: "numeric",
  }).formatToParts(new Date(now));
  const get = (type) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const sinceMidnight = ((get("hour") * 60 + get("minute")) * 60 + get("second")) * 1000;
  return now - sinceMidnight - (now % 1000) + 86_400_000 + 60_000;
}

export async function blockYoutube(env) {
  if (!env.DB) return;
  await withTables(env.DB, () => env.DB.prepare(WRITE_FLAG).bind(YOUTUBE_QUOTA, nextQuotaReset()).run());
}

// The key a song's cover is stored under.
export const songKey = (artist, name) => `${artist}|${name}`.toLowerCase().slice(0, 400);

// ---- Which search result belongs to the song ----
// iTunes and Deezer return whatever matches the words best, which can be another artist's song
// (searching "Tak ミラーミラー (mit Hatsune Miku & Kasane Teto)" gave Satsuki's "Mesmerizer", also
// sung by Miku and Teto). So a result only counts when its artist matches one of the song's
// artists and its title is the same – the artist alone isn't enough either, it gave other songs
// of the same artist ("PPPP" for "ミラーミラー"). A song the shops list only under another title
// (iTunes has "mirror mirror") then gets no shop cover; the video thumbnail or YouTube steps in.
// Names compared without case, width, punctuation and additions in brackets ("(feat. …)", "【MV】").
const plainName = (s) => String(s ?? "")
  .normalize("NFKC")
  .toLowerCase()
  .replace(/[(\[（【].*?[)\]）】]/g, "")
  .replace(/[^\p{L}\p{N}]+/gu, "");
const artistParts = (artist) => String(artist ?? "")
  .split(/\s*(?:&|,|、|\/|×|\bx\b|\bfeat\.?|\bft\.?|\bwith\b|\bmit\b)\s*/i)
  .map(plainName)
  .filter(Boolean);

// Same artist: one name part equal, or one containing the other when both are at least 4
// characters ("tak" must not match "takamatt" or "TAK THE CODONA").
export function sameArtist(ours, theirs) {
  const a = artistParts(ours);
  const b = artistParts(theirs);
  return a.some((x) => b.some((y) => x === y || (Math.min(x.length, y.length) >= 4 && (x.includes(y) || y.includes(x)))));
}

// The first of a service's results that is the song (same title, same artist), or null. A title
// sent in two languages ("ミステリー - Mystery") matches either half.
export function pickResult(results, artist, name, artistOf, titleOf) {
  const titles = new Set([name, ...String(name ?? "").split(/\s+[-–]\s+/)].map(plainName).filter(Boolean));
  if (!titles.size) return null;
  return (results ?? []).find((r) => titles.has(plainName(titleOf(r))) && sameArtist(artist, artistOf(r))) ?? null;
}

// Stored results for many songs in one query (pages with long lists): Map key → { url, wide }.
// Songs not in the map still have to be searched ("no cover" older than 30 days counts as missing).
export async function storedCovers(env, keys) {
  const found = new Map();
  const unique = [...new Set(keys)].slice(0, 90);
  if (!env.DB || !unique.length) return found;
  const sql = `SELECT song, url, wide, checked FROM covers WHERE song IN (${unique.map((_, i) => `?${i + 1}`).join(", ")})`;
  const { results } = await withTables(env.DB, () => env.DB.prepare(sql).bind(...unique).all());
  const recheck = Date.now() - RECHECK_MS;
  for (const row of results) {
    if (row.url || row.checked >= recheck) found.set(row.song, { url: row.url, wide: Boolean(row.wide) });
  }
  return found;
}
