// Looks a song up in public music databases to suggest its real artist and title, for the songs
// the scrobblers split wrongly from a video title (listens.mjs suspicious --lookup, fix-ui.mjs):
//   1. VocaDB (vocadb.net, made for Vocaloid and other voice synthesizer music) by the YouTube video
//      the song was played from – an exact match, as VocaDB links songs to their videos. A video
//      that is only a PV or a cover leads to the original song, as the history counts covers under
//      the original artist.
//   2. VocaDB by title, ranked by how well title and (known) artist fit.
//   3. MusicBrainz (musicbrainz.org) by title, only when VocaDB knows nothing – it covers everything
//      else (Ado, Vaundy …), but rarely Vocaloid songs.
// Neither needs an account. Both ask clients to name themselves with a contact in the User-Agent and
// to send at most about one request per second, which getJson() keeps to (per site, also when the
// page asks for many songs at once); a busy answer (503) is retried a little later. Answers are
// cached in scripts/.cache/song-lookup.json (not in git): found songs 30 days, nothing found 7 days.
// The same code runs in the browser on the site's /admin/music: there the cache sits in
// localStorage, and the browser's own User-Agent is sent (it can't be replaced).

// node:fs only in Node (no import statement, so the module also loads in a browser).
const fs = globalThis.process?.getBuiltinModule?.("node:fs") ?? null;
const BROWSER_CACHE_KEY = "song-lookup-cache";
const BROWSER_CACHE_MAX = 3000; // entries; localStorage only holds a few MB

const USER_AGENT = "mikubeam-listens/1.0 ( https://github.com/OctoMiku01/mikubeam.de )";
const GAP_MS = { "vocadb.net": 1000, "musicbrainz.org": 1100 };
const TIMEOUT_MS = 15_000;
const ATTEMPTS = 3;
const HIT_DAYS = 30;
const MISS_DAYS = 7;
const MAX_CANDIDATES = 3;
const CACHE_DIR = new URL("../.cache/", import.meta.url);
const CACHE_FILE = new URL("song-lookup.json", CACHE_DIR);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const loose = (s) => String(s ?? "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

// ---- cache ----
let cache = null;
function loadCache() {
  if (cache) return cache;
  try {
    const text = fs ? fs.readFileSync(CACHE_FILE, "utf8") : globalThis.localStorage?.getItem(BROWSER_CACHE_KEY);
    cache = new Map(Object.entries(JSON.parse(text || "{}")));
  } catch {
    cache = new Map();
  }
  return cache;
}
function cached(url) {
  const entry = loadCache().get(url);
  if (!entry) return undefined;
  const days = entry.data == null ? MISS_DAYS : HIT_DAYS;
  return Date.now() - entry.at < days * 86_400_000 ? entry.data : undefined;
}
const safeIntId = (v) => (Number.isSafeInteger(Number(v)) && Number(v) > 0 && String(Number(v)) === String(v) ? Number(v) : null);
const MB_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function pruneExpired(map) {
  const now = Date.now();
  for (const [k, v] of map) {
    const days = v?.data == null ? MISS_DAYS : HIT_DAYS;
    if (!v || now - v.at >= days * 86_400_000) map.delete(k);
  }
}

function remember(url, data) {
  const map = loadCache();
  map.set(url, { at: Date.now(), data });
  pruneExpired(map);
  try {
    if (fs) {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      const tmp = new URL(`song-lookup.json.${process.pid}.tmp`, CACHE_DIR);
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(map)));
      fs.renameSync(tmp, CACHE_FILE);
    } else if (globalThis.localStorage) {
      // Oldest entries go first (a Map keeps the order they were added in).
      while (map.size > BROWSER_CACHE_MAX) map.delete(map.keys().next().value);
      globalThis.localStorage.setItem(BROWSER_CACHE_KEY, JSON.stringify(Object.fromEntries(map)));
    }
  } catch {
    // Without a cache file every lookup just asks again.
  }
}

// ---- polite requests: one at a time per site, at least GAP_MS apart ----
const queues = new Map();
function inQueue(host, task) {
  const run = (queues.get(host) ?? Promise.resolve()).then(task);
  queues.set(host, run.then(() => sleep(GAP_MS[host] ?? 1000), () => sleep(GAP_MS[host] ?? 1000)));
  return run;
}

// The parsed JSON answer, or null for "nothing there" (204/404 or an empty body).
async function getJson(url) {
  const hit = cached(url);
  if (hit !== undefined) return hit;
  const host = new URL(url).hostname;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const res = await inQueue(host, () =>
      fetch(url, { headers: { ...(fs ? { "user-agent": USER_AGENT } : {}), accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) }));
    if (res.status === 204 || res.status === 404) {
      remember(url, null);
      return null;
    }
    if (res.ok) {
      const text = await res.text();
      const data = text.trim() && text.trim() !== "null" ? JSON.parse(text) : null;
      remember(url, data);
      return data;
    }
    if (res.status !== 429 && res.status < 500) throw new Error(`${host} answered HTTP ${res.status}`);
    await sleep(2000 * attempt * attempt);
  }
  throw new Error(`${host} is busy, try again later`);
}

// ---- VocaDB ----
const VOCADB = "https://vocadb.net/api/songs";
// Names in English, like VocaDB's display language "English": English titles and artist names
// ("HSP – Returning" instead of "鼻そうめんP – 還ル"); VocaDB falls back to the romanized or original
// name where there is no English one. The original title is offered as well.
const VOCADB_FIELDS = "fields=Artists,Names&lang=English";
// Versions counted under the original song.
const FOLLOW_ORIGINAL = new Set(["MusicPV", "Cover"]);

// The producer: the first credited producer (not a support role), else the part of "X feat. Y"
// before "feat.".
const producerCredit = (song) => (song.artists ?? []).find((a) => /\bProducer\b/.test(a.categories ?? "") && !a.isSupport) ?? null;
function producerOf(song) {
  const producer = producerCredit(song);
  if (producer) return producer.artist?.name ?? producer.name;
  return String(song.artistString ?? "").split(/\s+feat\.\s+/i)[0].split(/,\s*/)[0].trim() || null;
}

const allNames = (song) => [song.defaultName, song.name, ...(song.names ?? []).map((n) => n.value)].filter(Boolean);

async function vocadbOriginal(song) {
  for (let depth = 0; song && FOLLOW_ORIGINAL.has(song.songType) && safeIntId(song.originalVersionId) && depth < 2; depth++) {
    const origId = safeIntId(song.originalVersionId);
    const original = await getJson(`${VOCADB}/${origId}?${VOCADB_FIELDS}`);
    if (!original) break;
    song = { ...original, followedFrom: song.songType };
  }
  return song;
}

// Every name of a credited artist: shown name, credited name and the other names VocaDB knows
// ("HSP" also as "鼻そうめんP", "HanasoumenP").
const artistNames = (a) => [a.name, a.artist?.name, ...String(a.artist?.additionalNames ?? "").split(/,\s*/)].filter(Boolean);

// knownArtist: the artist already given to the song. If VocaDB credits them too (e.g. Ado as the
// singer of a song composed by Yasutaka Nakata), they stay the artist – under VocaDB's English
// name – and the producer is only noted.
function vocadbCandidate(song, how, knownArtist = null) {
  const producer = producerOf(song);
  const credited = knownArtist && (song.artists ?? []).find((a) => artistNames(a).some((n) => loose(n) === loose(knownArtist)));
  const artist = credited ? credited.artist?.name ?? credited.name : producer;
  const title = song.name ?? song.defaultName;
  if (!artist || !title) return null;
  const original = song.defaultName && loose(song.defaultName) !== loose(title) ? song.defaultName : null;
  const notes = [];
  if (song.followedFrom) notes.push(`original of the ${song.followedFrom === "MusicPV" ? "PV" : "cover"}`);
  if (credited && producer && loose(producer) !== loose(artist)) notes.push(`producer: ${producer}`);
  if (original) notes.push(`original title: ${original}`);
  // Every name of the artist and the song, to find the spelling the site already uses (siteNames).
  const chosen = credited || producerCredit(song);
  const songId = safeIntId(song.id);
  return {
    source: "VocaDB", how, artist, title, original, url: songId ? `https://vocadb.net/S/${songId}` : null, note: notes.join(" · "),
    artistAliases: [artist, ...(chosen ? artistNames(chosen) : [])], titleAliases: [title, ...allNames(song)],
  };
}

// ---- MusicBrainz ----
const phrase = (s) => `"${String(s).replace(/["\\]/g, "\\$&")}"`;
async function musicbrainz(title, artist) {
  const query = `recording:${phrase(title)}${artist ? ` AND artist:${phrase(artist)}` : ""}`;
  const data = await getJson(`https://musicbrainz.org/ws/2/recording?query=${encodeURIComponent(query)}&fmt=json&limit=5`);
  return (data?.recordings ?? [])
    .filter((r) => r.score >= 80 && r["artist-credit"]?.length && MB_UUID.test(String(r.id ?? "")))
    .map((r) => ({
      source: "MusicBrainz",
      how: artist ? "title + artist" : "title",
      artist: r["artist-credit"][0].name,
      title: r.title,
      url: `https://musicbrainz.org/recording/${r.id}`,
      note: r.releases?.[0]?.title ? `on “${r.releases[0].title}”` : "",
      fit: (loose(r.title) === loose(title) ? 2 : 0) + (r.score >= 95 ? 1 : 0),
    }));
}

// ---- ranking of search results ----
// 2 = a name is the title, 1 = a name contains it (or the other way round), 0 = neither.
function titleFit(names, title) {
  const t = loose(title);
  if (!t) return 0;
  let best = 0;
  for (const name of names.map(loose)) {
    if (name === t) return 2;
    if (name && (name.includes(t) || (name.length >= 3 && t.includes(name)))) best = 1;
  }
  return best;
}
// The known artist is one of the song's artists: the suggested artist, a name in VocaDB's artist
// line ("40mP feat. Hatsune Miku") or any name of a credited artist – compared as whole names, as
// one name can be part of another ("40mP" in "1640mP"). A known artist with guests ("40mP feat.
// 初音ミク") counts by its whole name or its first name.
const splitArtists = (s) => String(s ?? "").split(/\s+(?:feat\.?|ft\.?)\s+|\s*,\s*|\s+[&×]\s+/i);
function artistFit(candidateArtist, song, artist) {
  const known = [artist, splitArtists(artist)[0]].filter((n) => loose(n));
  if (!known.length) return 0;
  const wanted = new Set([...known.map(loose), ...known.map(wordKey)]);
  const names = [candidateArtist, ...splitArtists(song.artistString), ...(song.artists ?? []).flatMap(artistNames)];
  return names.some((n) => wanted.has(loose(n)) || wanted.has(wordKey(n))) ? 2 : 0;
}

function dedupe(candidates) {
  const seen = new Set();
  return candidates.filter((c) => {
    // By the original title too: a remaster can have another English name ("Rollin' Girl" /
    // "Rolling Girl") for the same song; the better ranked one stays.
    const key = `${loose(c.artist)}\u001f${loose(c.original ?? c.title)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ---- the spelling the site already uses ----
// VocaDB and MusicBrainz often write an artist differently from the history ("Kanzaki Iori" for
// "Iori Kanzaki", "ryo" for "ryo (supercell)"); taking their name would split the artist in two on
// the site. So a suggestion takes over an artist name already in the history when it is
//   3. one of the artist's names (VocaDB knows "カンザキイオリ" too), apart from case and punctuation,
//   2. the same words in another order ("Kanzaki Iori" / "Iori Kanzaki"),
//   1. the history's name without its part in brackets ("ryo (supercell)" → "ryo"),
// the best kind first, then the most played. The title is taken over the same way when that artist
// already has the song under one of its names (e.g. "命に嫌われている。" for "Hated By Life.").
const wordKey = (s) => String(s ?? "").normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).sort().join(" ");
const withoutBrackets = (s) => String(s ?? "").replace(/\s*[(（【\[][^)）】\]]*[)）】\]]\s*/g, " ").trim();

// songs: [{ artist, track, listens }] of the history → what siteNames() needs.
function siteIndex(songs) {
  const artists = new Map(); // loose(artist) → { name, listens, tracks: Map(loose(track) → track) }
  for (const s of songs ?? []) {
    const key = loose(s.artist);
    if (!key) continue;
    const a = artists.get(key) ?? { name: s.artist, listens: 0, top: 0, tracks: new Map(), loose: key, words: wordKey(s.artist), bare: loose(withoutBrackets(s.artist)) };
    a.listens += s.listens ?? 1;
    // The spelling of the most played song wins when the history has several (case only).
    if ((s.listens ?? 1) > a.top) { a.top = s.listens ?? 1; a.name = s.artist; }
    a.tracks.set(loose(s.track), s.track);
    artists.set(key, a);
  }
  return [...artists.values()];
}

function siteNames(candidate, site) {
  if (!site?.length) return candidate;
  const names = [...new Set((candidate.artistAliases ?? [candidate.artist]).filter(Boolean))];
  const kind = (a) => {
    if (names.some((n) => loose(n) === a.loose)) return 3;
    if (names.some((n) => wordKey(n) === a.words)) return 2;
    if (a.bare && a.bare !== a.loose && names.some((n) => loose(n) === a.bare)) return 1;
    return 0;
  };
  const best = site.map((a) => ({ a, kind: kind(a) })).filter((m) => m.kind)
    .sort((x, y) => y.kind - x.kind || y.a.listens - x.a.listens)[0]?.a;
  if (!best) return candidate;
  const titles = (candidate.titleAliases ?? [candidate.title]).map(loose).filter(Boolean);
  const track = titles.map((t) => best.tracks.get(t)).find(Boolean) ?? null;
  const artist = best.name;
  const title = track ?? candidate.title;
  if (artist === candidate.artist && title === candidate.title) return { ...candidate, onSite: true };
  const on = track ? `on your site as ${artist} – ${track}` : `artist on your site as ${artist}`;
  const original = candidate.original && loose(candidate.original) !== loose(title) ? candidate.original : null;
  const notes = String(candidate.note ?? "").split(" · ").filter((n) => n && (original || !n.startsWith("original title:")));
  return {
    ...candidate,
    artist,
    title,
    original,
    note: [`${on} (${candidate.source}: ${candidate.artist} – ${candidate.title})`, ...notes].join(" · "),
    onSite: true,
  };
}

// The ways a stored title may be written on VocaDB: as is, without the part in brackets, the part in
// brackets ("Rolling Girl (ローリンガール)" → "Rolling Girl", "ローリンガール"), and each side of " / ".
function titleVariants(titles) {
  const out = [];
  for (const t of titles) {
    const title = String(t ?? "").trim();
    if (!title) continue;
    out.push(title);
    const outside = title.replace(/\s*[(（【\[][^)）】\]]*[)）】\]]\s*/g, " ").trim();
    if (outside) out.push(outside);
    for (const m of title.matchAll(/[(（【\[]([^)）】\]]+)[)）】\]]/g)) out.push(m[1].trim());
    out.push(...title.split(/\s+[/／]\s+/).map((p) => p.trim()));
  }
  const seen = new Set();
  return out.filter((t) => t.length >= 2 && !seen.has(loose(t)) && seen.add(loose(t)));
}

// Suggestions for a song: { candidates: [{ source, how, artist, title, url, note }], errors }.
//   titles: titles to search for, best first (e.g. the suggested fix, then the stored title)
//   artist: the artist if known (helps ranking and MusicBrainz), else null
//   videos: YouTube video ids the song was played from, latest first
//   siteSongs: the history's songs [{ artist, track, listens }] (without the one being fixed): a
//     suggestion then uses the artist and title spelling the site already has (siteNames)
export async function lookupSong({ titles = [], artist = null, videos = [], siteSongs = [] }) {
  const errors = [];
  const site = siteIndex(siteSongs);
  const finish = (list) => list.map(({ fit, byArtist, byTitle, onSite, artistAliases, titleAliases, ...c }) => c);
  const attempt = async (task) => {
    try {
      return await task();
    } catch (err) {
      if (!errors.includes(err.message)) errors.push(err.message);
      return null;
    }
  };

  // 1. By video: exact, so it is the only suggestion.
  for (const id of videos.slice(0, 2)) {
    const song = await attempt(() => getJson(`${VOCADB}/byPv?pvService=Youtube&pvId=${encodeURIComponent(id)}&${VOCADB_FIELDS}`));
    const candidate = song && vocadbCandidate(await attempt(() => vocadbOriginal(song)) ?? song, "video", artist);
    if (candidate) return { candidates: finish([siteNames(candidate, site)]), errors };
  }

  const wanted = titleVariants(titles).slice(0, 4);
  // 2. VocaDB by title.
  const found = [];
  for (const title of wanted) {
    const params = `query=${encodeURIComponent(title)}&maxResults=10&nameMatchMode=Auto&sort=RatingScore&${VOCADB_FIELDS}`;
    const data = await attempt(() => getJson(`${VOCADB}?${params}`));
    const fitting = (data?.items ?? []).map((raw, rank) => ({ raw, rank, fitTitle: titleFit(allNames(raw), title) })).filter((r) => r.fitTitle);
    // Covers and PVs are versions of a song that is usually among the results itself; only when
    // none is, the first two lead to their original (one more request each).
    const originals = fitting.filter((r) => !FOLLOW_ORIGINAL.has(r.raw.songType));
    for (const { raw, rank, fitTitle } of originals.length ? originals : fitting.slice(0, 2)) {
      const song = FOLLOW_ORIGINAL.has(raw.songType) ? (await attempt(() => vocadbOriginal(raw))) ?? raw : raw;
      const candidate = vocadbCandidate(song, "title", artist);
      if (!candidate) continue;
      const byArtist = artistFit(candidate.artist, raw, artist);
      found.push({ ...candidate, byArtist, byTitle: fitTitle, fit: fitTitle + byArtist + (song.songType === "Original" ? 0.5 : 0) - rank / 100 });
    }
    if (found.some((c) => c.fit >= 2)) break;
  }
  // With an exact title, songs that only contain it (remixes, "… 風林火山編") are noise; with one
  // that fits the known artist, songs of the same name by others are.
  const keep = (test) => found.some(test) && found.splice(0, found.length, ...found.filter(test));
  keep((c) => c.byTitle === 2);
  keep((c) => c.byArtist);
  // 3. MusicBrainz, only when VocaDB had nothing fitting.
  if (!found.length) {
    for (const title of wanted.slice(0, 2)) {
      let results = artist ? await attempt(() => musicbrainz(title, artist)) : null;
      if (!results?.length) results = await attempt(() => musicbrainz(title, null));
      found.push(...(results ?? []));
      if (found.length) break;
    }
  }
  // An artist already on the site goes first among equally fitting suggestions.
  const rank = (c) => c.fit + (c.onSite ? 0.3 : 0);
  const named = found.map((c) => siteNames(c, site)).sort((a, b) => rank(b) - rank(a));
  const candidates = finish(dedupe(named).slice(0, MAX_CANDIDATES));
  return { candidates, errors };
}

// ---- Facts for the statistics (scripts/vocadb-sync.mjs) ----
// Voice synthesizers, by VocaDB's artist types; human singers (Utaite, OtherVocalist …) don't count
// as a "voice" here, nor do chorus parts (isSupport).
const SYNTH_TYPE = /^(?:Vocaloid|UTAU|CeVIO|SynthesizerV|NewType|VoiSona|Voiceroid|VOICEVOX|ACEVirtualSinger|AIVOICE|NEUTRINO|OtherVoiceSynthesizer)$/i;
// Voicebank editions count as one voice: "Kasane Teto SV2", "Adachi Rei AI", "Hatsune Miku V4X",
// "Hatsune Miku Append (Dark)", "Hatsune Miku NT (Unknown)" → the plain name. The edition can also
// come first: "Synthesizer V 2 AI Otomachi Una", "V3 GUMI (English)", "v4 flower".
const EDITION = /\s+(?:V\d\w*|SV\d*|AI\d*|NT\d*|NEO|X|Append|English|EN|Original|Soft|Sweet|Dark|Light|Solid|Vivid|Whisper|Power|Natural|Cute|Lovely|Calm|Unknown)\b.*$|\s*[(（][^)）]*[)）]\s*$/i;
const EDITION_FIRST = /^(?:Synthesizer\s+V(?:\s+\d+)?(?:\s+(?:AI|Studio))?|AI|v\d*x?)\s+/i;
// The same voice under another name.
const SAME_VOICE = new Map([["megpoid", "GUMI"], ["初音ミク", "Hatsune Miku"], ["重音テト", "Kasane Teto"], ["鏡音リン", "Kagamine Rin"], ["鏡音レン", "Kagamine Len"], ["巡音ルカ", "Megurine Luka"]]);
export const voiceName = (name) => {
  const original = String(name ?? "").trim();
  let plain = original;
  for (let previous; previous !== plain; ) {
    previous = plain;
    plain = plain.replace(EDITION_FIRST, "").replace(EDITION, "").trim();
  }
  plain ||= original;
  return SAME_VOICE.get(plain.toLowerCase()) ?? plain;
};
const voicesOf = (song) => [...new Set((song?.artists ?? [])
  .filter((a) => /\bVocalist\b/.test(a.categories ?? "") && !a.isSupport && SYNTH_TYPE.test(a.artist?.artistType ?? ""))
  .map((a) => voiceName(a.artist?.name ?? a.name)))];

// The VocaDB artist id of the stored artist: a credited artist with that name (any role, also
// VocaDB's other names for them), else null.
function artistIdOf(song, artist) {
  const credited = (song?.artists ?? []).find((a) => a.artist?.id && artistNames(a).some((n) => loose(n) === loose(artist)));
  return credited?.artist.id ?? null;
}

// What VocaDB knows about a stored song, for the statistics: { vocadbId, artistId, voices } or null.
// Stricter than lookupSong(), as nobody checks these by hand: by one of its videos (the voices of
// that very upload – a cover sung by another voice counts for that voice; the original's when the
// upload names none), or by title only when a title of the entry is exactly the stored one AND the
// stored artist is credited on it.
// The year a song came out (VocaDB's publish date; of the original for a cover), or null.
const releaseYear = (song) => {
  const year = Number(String(song?.publishDate ?? "").slice(0, 4));
  return year >= 1950 && year <= new Date().getFullYear() + 1 ? year : null;
};

// The song's genres: VocaDB's tags of the category "Genres", the GENRES most voted for ("rock",
// "J-rock" for Rollin' Girl). One more request per song found, as search results carry no tags.
const GENRES = 2;
async function genresOf(id) {
  const safeId = safeIntId(id);
  if (!safeId) return [];
  const song = await getJson(`${VOCADB}/${safeId}?fields=Tags&lang=English`);
  return (song?.tags ?? [])
    .filter((t) => t.tag?.categoryName === "Genres" && t.tag.name && t.count > 0)
    .sort((a, b) => b.count - a.count)
    .slice(0, GENRES)
    .map((t) => t.tag.name);
}

export async function vocadbFacts({ artist, track, videos = [] }) {
  const facts = async (song, original, how) => {
    const voices = voicesOf(song).length ? voicesOf(song) : voicesOf(original);
    const id = original.id ?? song.id;
    return {
      vocadbId: id,
      artistId: artistIdOf(original, artist) ?? artistIdOf(song, artist),
      voices,
      year: releaseYear(original) ?? releaseYear(song),
      genres: await genresOf(id),
      how,
    };
  };
  for (const id of videos.slice(0, 2)) {
    const song = await getJson(`${VOCADB}/byPv?pvService=Youtube&pvId=${encodeURIComponent(id)}&${VOCADB_FIELDS}`);
    if (!song) continue;
    const original = FOLLOW_ORIGINAL.has(song.songType) ? (await vocadbOriginal(song)) ?? song : song;
    return facts(song, original, "video");
  }
  for (const title of titleVariants([track]).slice(0, 2)) {
    const params = `query=${encodeURIComponent(title)}&maxResults=10&nameMatchMode=Auto&sort=RatingScore&${VOCADB_FIELDS}`;
    const data = await getJson(`${VOCADB}?${params}`);
    const hit = (data?.items ?? []).find((s) => titleFit(allNames(s), title) === 2 && artistIdOf(s, artist));
    if (hit) return facts(hit, hit, "title");
  }
  return null;
}
