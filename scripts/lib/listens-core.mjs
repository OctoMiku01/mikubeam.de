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

// A connection to the worker's admin API. The token stays in here; nothing returned contains it.
export function createClient({ site, token }) {
  const base = String(site).replace(/\/+$/, "");

  // Retries server errors and rate limits a few times; anything else fails at once.
  async function api(path, body) {
    for (let attempt = 1; ; attempt++) {
      const res = await fetch(`${base}/1/admin/${path}`, {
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

  // Sends changes in packages the worker accepts (at most 100).
  async function inChunks(path, key, items) {
    let changed = 0;
    for (let i = 0; i < items.length; i += ADMIN_MAX) {
      changed += (await api(path, { [key]: items.slice(i, i + ADMIN_MAX) })).changed ?? 0;
      await sleep(100);
    }
    return changed;
  }

  return { site: base, api, allListens, aliasRows, inChunks };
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

// Songs that look split wrongly: for plain YouTube videos the scrobblers often take a part of the
// video title as the artist ("新時代 / Ado – 初音ミクV6 カバー｜やすたんげ") or keep the video's tags in the
// title ("[60fps Full風] World is Mine … English lyrics Romaji").

export const UNKNOWN_ARTIST = "<real artist>";
// Voice synthesizer singers as video titles name them, also with "V6", "SV", "NT" … after it.
// Names that are also common words ("flower", "IA", "ONE", "ROSE") are left out.
const SINGER = String.raw`(?:初音ミク|Hatsune Miku|Miku Hatsune|重音テト|Kasane Teto|歌愛ユキ|Kaai Yuki|鏡音リン|鏡音レン|Kagamine (?:Rin|Len)|巡音ルカ|Megurine Luka|GUMI|Megpoid|メグッポイド|可不|KAFU|足立レイ|Adachi Rei|音街ウナ|Otomachi Una|結月ゆかり|Yuzuki Yukari|KAITO|MEIKO|知声|星界|裏命|ずんだもん|Zundamon|琴葉茜|琴葉葵|小春六花|夢ノ結唱)(?:\s*(?:V\d\w*|SV|NT|AI)\b)*`;
const SINGER_ONLY = new RegExp(String.raw`^${SINGER}(?:\s+(?:for|with)\s.+)?$`, "i"); // also "初音ミク for LamazeP"
const SINGER_ANY = new RegExp(SINGER, "gi");
const SINGER_AT_END = new RegExp(String.raw`\s*${SINGER}\s*$`, "i");
// Words that only describe the video, not the song.
const NOTE_WORDS = /cover(?:ed)?|カバー|歌ってみた|弾いてみた|踊ってみた|オリジナル曲?|original(?:\s+song)?|official|M\/?V|PV|music\s+video|lyrics?|full|short|ver\.?|version/gi;
// Tags of a video title: "[60fps Full風]", "1080P", "MV", "English lyrics Romaji", "Project DIVA",
// "歌ってみた", "【初音ミク】…【オリジナル】", "(A Kasane Teto Original Song)", "… / 重音テトSV".
const VIDEO_TAG = new RegExp([
  String.raw`\b\d{2,3}\s?fps\b`, String.raw`\b(?:480|720|1080|1440|2160)p\b`, String.raw`\b4K\b`, "Full風",
  String.raw`\blyrics?\b`, String.raw`\bromaji\b`, String.raw`\b(?:english|eng)\s+sub`, String.raw`\bsub(?:s|bed|titles?)\b`,
  String.raw`project\s*diva`, String.raw`dreamy\s*theater`, String.raw`future\s*tone`, String.raw`\bPDFT\b`,
  String.raw`\bofficial\s+(?:music\s+)?(?:video|audio|mv)\b`, "歌ってみた", "弾いてみた", "踊ってみた", "中文字幕",
  String.raw`【[^】]*(?:${SINGER}|オリジナル|MV|PV|歌ってみた)[^】]*】`,
  String.raw`[(（\[][^)）\]]*original\s+song[^)）\]]*[)）\]]`,
  String.raw`[/／]\s*${SINGER}\s*$`,
].join("|"), "i");
// "MV" / "PV" as a word or glued to the end ("Still AliveMV"); upper case only.
const VIDEO_TAG_MV = /(?:^|[\s\[(【「])(?:MV|PV|M\/V)(?:$|[\s\])】」])|(?<=[a-z])(?:MV|PV)$/;
// The tags that also show up in the artist field; "Hatsune Miku -Project DIVA- OST" is fine there.
const ARTIST_TAG = /\b\d{2,3}\s?fps\b|\b(?:480|720|1080|1440|2160)p\b|\b4K\b|Full風|\blyrics?\b|\bromaji\b|歌ってみた|【/i;
const hasTags = (s) => VIDEO_TAG.test(s) || VIDEO_TAG_MV.test(s);
// Where the tags start that run to the end of a title ("… DIVA Dreamy theater English Romaji").
const TAGS_TO_END = new RegExp(String.raw`(?:^|\s+)(?:-\s*)?(?:(?:Project\s+)?DIVA\b|(?:english|romaji|lyrics?)\b)|(?<=[a-z])(?:MV|PV)$|\s*(?:歌ってみた|弾いてみた|踊ってみた)|\s*[/／]\s*${SINGER}`, "i");
const SEPARATORS_AT_ENDS = /^[\s\-–—~～/／|｜:・]+|[\s\-–—~～/／|｜:・]+$/g;

// The title without the video's tags; "" if nothing else is left.
function withoutTags(s) {
  let r = s.replace(/[\[【「(（][^\]】」)）]*[\]】」)）]/g, (group) =>
    hasTags(group) || SINGER_AT_END.test(group.slice(1, -1)) || /オリジナル|Full風/.test(group) ? " " : group);
  const cut = r.search(TAGS_TO_END);
  if (cut >= 0) r = r.slice(0, cut);
  for (let before = ""; before !== r; ) {
    before = r;
    r = r.replace(SEPARATORS_AT_ENDS, "").replace(SINGER_AT_END, "");
  }
  return r.replace(/\s+/g, " ").trim();
}

// The title only says what kind of video it is: "VOCALOID6カバー", "初音ミクV6 カバー｜やすたんげ" (after
// "｜" comes the channel), "オリジナル", "MV", "(feat. …)".
function onlyNote(t) {
  if (/^[(\[（【]?\s*(?:feat\.|ft\.)/i.test(t)) return true;
  const rest = t.replace(/\s*[｜|].*$/, "").replace(SINGER_ANY, " ").replace(/vocaloid\s*\d*|\bV\d\b/gi, " ");
  const left = rest.replace(NOTE_WORDS, " ");
  return left !== rest && !/[\p{L}\p{N}]/u.test(left);
}

// "新時代 / Ado" → ["新時代", "Ado"]; null without such a separator.
function splitPair(s) {
  const parts = s.split(/\s+[/|]\s+|\s*[／｜]\s*/);
  return parts.length === 2 && parts[0] && parts[1] ? parts : null;
}

// The title names the artist or the cover singer instead of the song: "Vaundy covered by 明透",
// "M!LK / 町田ちま(Cover)", "藤井風 (Cover) / VESPERBELL ヨミ", "緑仙×甲斐田晴 Cover". The song title
// is then usually in the artist field.
const coverCredit = (t) =>
  /\scovered by\s/i.test(t) ||
  (!/歌ってみた/.test(t) && /[/／].*(?:cover|カバー)|(?:cover|カバー).*[/／]/i.test(t)) ||
  /[×&、].*\s(?:cover|カバー)$/i.test(t);
// The original artist in such a credit, if it can be seen: "Vaundy", "M!LK", "藤井風".
function creditedArtist(t) {
  const by = t.match(/^(.+?)\s+covered by\s/i);
  if (by) return by[1].trim();
  const pair = t.split(/\s*[/／]\s*/);
  if (pair.length < 2) return null;
  const artist = pair[0].replace(/[(（]?\s*(?:cover|カバー)\s*[)）]?/gi, "").trim();
  return artist || null;
}

// The song title is in the artist field: "新時代 / Ado" → "新時代" by "Ado", otherwise the whole
// artist field becomes the title and the real artist has to be filled in.
function titleFromArtist(a, artist = UNKNOWN_ARTIST) {
  const pair = splitPair(a);
  return pair ? { title: pair[0], artist: pair[1] } : { title: a, artist };
}

// The title is a producer credit: "HSP(鼻そうめんP)", "加賀(ネギシャワーP)".
const PRODUCER = /^[^\s()（）]+\s*[(（][^)）]*P[)）]$/;

// Looks like a YouTube channel, not an artist. "Official髭男dism" is a band.
const CHANNEL = /\s-\sTopic$|\bofficial\b(?!\s*(?:髭|hige))|公式|\bchannel\b|チャンネル|vocaloid\s*\d|\bvevo$|\s(?:music|records|entertainment)$/i;

// Letters and digits only, for comparing names however they are written.
const loose = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

// The heuristics, in order: a song is listed if any matches; the first one with a fix suggests the
// command. test(artist, title, history) and fix(…) get the stored names; history (only for the ones
// with usesHistory) knows the songs no other heuristic matches, see findSuspicious(). A fix returns
// { title, artist } for rename-song (artist null = stays) or { renameArtist } for rename-artist.
const SUSPICIOUS = [
  {
    reason: "artist is the title of another song",
    usesHistory: true,
    test: (a, t, history) => history.songByTitle(a) !== undefined,
    fix: (a, t, history) => ({ title: history.songByTitle(a).track, artist: history.songByTitle(a).artist }),
  },
  {
    reason: "title is only a note (cover/original/MV)",
    test: (a, t) => onlyNote(t),
    fix: (a, t) => titleFromArtist(a),
  },
  {
    reason: "title names the artist or cover singer, not the song",
    test: (a, t) => coverCredit(t),
    fix: (a, t) => titleFromArtist(a, creditedArtist(t) ?? UNKNOWN_ARTIST),
  },
  {
    reason: "title is only a singer (Vocaloid) name",
    test: (a, t) => SINGER_ONLY.test(t),
    fix: (a, t) => titleFromArtist(a),
  },
  {
    reason: "title is a producer name",
    test: (a, t) => PRODUCER.test(t),
    fix: (a, t, history) => titleFromArtist(a, history.artistNamed(t, a) ?? t),
  },
  {
    reason: "title starts with another artist's name",
    usesHistory: true,
    test: (a, t, history) => history.artistNamed(t, a) !== undefined,
    fix: (a, t, history) => titleFromArtist(a, history.artistNamed(t, a)),
  },
  {
    reason: "artist looks like a channel",
    test: (a) => CHANNEL.test(a),
    fix: (a, t) => (/\s-\sTopic$/.test(a) ? { renameArtist: a.replace(/\s-\sTopic$/, "") } : { title: t, artist: UNKNOWN_ARTIST }),
  },
  {
    reason: "artist contains ' / ' or '｜'",
    test: (a) => splitPair(a) !== null,
    fix: (a, t) => ({ title: t, artist: UNKNOWN_ARTIST }),
  },
  {
    reason: "title has video tags like [60fps]/MV/lyrics/歌ってみた",
    test: (a, t) => hasTags(t),
    fix: (a, t) => {
      const title = withoutTags(t);
      if (!title) return { title: withoutTags(a) || a, artist: UNKNOWN_ARTIST };
      return { title, artist: ARTIST_TAG.test(a) ? withoutTags(a) || UNKNOWN_ARTIST : null };
    },
  },
  {
    reason: "artist has video tags like [4K 60fps]",
    test: (a) => ARTIST_TAG.test(a) || VIDEO_TAG_MV.test(a),
    fix: (a, t) => (withoutTags(t) ? { title: t, artist: withoutTags(a) || UNKNOWN_ARTIST } : { title: withoutTags(a) || a, artist: UNKNOWN_ARTIST }),
  },
];

// A double-quoted argument for PowerShell: `, " (also “ ” „) and $ get a backtick before them.
const quote = (s) => '"' + s.replace(/[`"$“”„]/g, "`$&") + '"';

// The listens.mjs command that applies a fix; null if the fix changes nothing.
export function fixCommand(a, t, fix) {
  if (fix.renameArtist) return `node scripts/listens.mjs rename-artist ${quote(a)} ${quote(fix.renameArtist)}`;
  if (fix.title === t && (fix.artist === null || fix.artist === a)) return null;
  const artist = fix.artist !== null && fix.artist !== a ? ` --artist ${quote(fix.artist)}` : "";
  return `node scripts/listens.mjs rename-song ${quote(a)} ${quote(t)} ${quote(fix.title)}${artist}`;
}

// The stored songs ({ artist, track, listens, sentTracks }) that look misparsed, with { reasons,
// command, fix } (fix: the one the command comes from, or null).
export function findSuspicious(songs) {
  const SINGER_NAME = new RegExp(String.raw`^${SINGER}$`, "i");
  const normal = songs.filter((s) => !SUSPICIOUS.some((h) => !h.usesHistory && h.test(s.artist, s.track)));
  // Titles of the unsuspicious songs (also as sent and the original part of "ロンリーバグ - Lonely Bug")
  // and their artists, to see names that are in the wrong field.
  const titles = new Map();
  const artists = new Map();
  for (const s of normal) {
    for (const name of [s.track, ...s.sentTracks.flatMap((sent) => [sent, ...sent.split(" - ")])]) {
      if (!titles.has(name.toLowerCase())) titles.set(name.toLowerCase(), s);
      // Written differently ("MIDI MASTER!!-NT ver." / "MIDI MASTER!!-NT ver.-") only for longer names.
      if (loose(name).length >= 8 && !titles.has(loose(name))) titles.set(loose(name), s);
    }
    if (!SINGER_NAME.test(s.artist)) artists.set(s.artist.toLowerCase(), s.artist);
  }
  // Artists with more than one song are real artists, even if one is named like a song ("Karma").
  const songCount = new Map();
  for (const s of songs) songCount.set(s.artist.toLowerCase(), (songCount.get(s.artist.toLowerCase()) ?? 0) + 1);
  const history = {
    // The song whose title the artist field holds, unless it is the same artist (a self-titled song).
    songByTitle: (a) => {
      if (SINGER_NAME.test(a) || songCount.get(a.toLowerCase()) > 1) return undefined;
      const song = titles.get(a.toLowerCase()) ?? (loose(a).length >= 8 ? titles.get(loose(a)) : undefined);
      return song && song.artist.toLowerCase() !== a.toLowerCase() ? song : undefined;
    },
    // The artist a title starts with, not the song's own: "HSP(鼻そうめんP)" → "HSP", "めろくる with
    // ナルミヤキャラクターズ" → "めろくる". A title that is just an artist's name can be a real song ("Karma").
    artistNamed: (t, a) => {
      const start = t.match(/^(.+?)(?:\s*[(（][^)）]*P[)）]|\s+(?:with|feat\.|ft\.|×|x)\s.+)$/i)?.[1];
      const name = start && artists.get(start.toLowerCase());
      return name && name.toLowerCase() !== a.toLowerCase() ? name : undefined;
    },
  };
  const found = [];
  for (const s of songs) {
    const matched = SUSPICIOUS.filter((h) => h.test(s.artist, s.track, history));
    if (!matched.length) continue;
    let command = null;
    let fix = null;
    for (const h of matched) {
      const candidate = h.fix(s.artist, s.track, history);
      if ((command = fixCommand(s.artist, s.track, candidate))) {
        fix = candidate;
        break;
      }
    }
    found.push({ ...s, reasons: matched.map((h) => h.reason), command, fix });
  }
  return found;
}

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

// The suspicious songs of a history, most played first: { found, songs (how many songs in all) }.
export function suspiciousSongs(listens) {
  const list = songsOf(listens);
  const found = findSuspicious(list).sort((a, b) => b.listens - a.listens || b.last.played - a.last.played);
  return { found, songs: list.length };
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
