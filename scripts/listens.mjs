// Corrects the website's listening history: find scrobbles, delete wrong ones, give an artist or a
// song another name (also for future scrobbles), and apply the spelling rules of src/normalize.js
// to everything stored. Every listen keeps the name it was sent with, so all of this can be
// changed again or undone (unalias, then clean).
//
//   $env:SCROBBLE_TOKEN = "…"          (PowerShell; the same token as in the scrobbler apps)
//   node scripts/listens.mjs find <text>                       listens whose artist or title contains <text>
//   node scripts/listens.mjs delete <id> [<id> …] [--yes]      delete listens (id from "find"); without --yes only shows them
//   node scripts/listens.mjs rename-artist <artist> <new name> an artist gets another name, e.g. "林田匠" "Takumi Hayashida"
//   node scripts/listens.mjs rename-song <artist> <title> <new title> [--artist <new artist>]
//   node scripts/listens.mjs aliases                           list the corrections
//   node scripts/listens.mjs unalias <artist> [<title>]        remove a correction
//   node scripts/listens.mjs clean [--dry-run]                 apply rules and corrections to the whole history
//   node scripts/listens.mjs suspicious [--all]                songs that look split wrongly from a video title, with a fix
// Options: --url https://mikubeam.de (another server). The pages show changes once their cache runs
// out (up to an hour; a past year in review up to a day).

import { aliasMap, cleanSong } from "../src/normalize.js";

const DUPLICATE_MS = 120_000; // the same song within ±2 minutes counts once, as on the website

const argv = process.argv.slice(2);
const flags = new Map();
const args = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--url" || argv[i] === "--artist") flags.set(argv[i], argv[++i]);
  else if (argv[i].startsWith("--")) flags.set(argv[i], true);
  else args.push(argv[i]);
}
const site = String(flags.get("--url") ?? "https://mikubeam.de").replace(/\/+$/, "");
const token = process.env.SCROBBLE_TOKEN;
const [command, ...rest] = args;

const USAGE = `Usage: node scripts/listens.mjs <command>
  find <text>
  delete <id> [<id> …] [--yes]
  rename-artist <artist> <new name>
  rename-song <artist> <title> <new title> [--artist <new artist>]
  aliases
  unalias <artist> [<title>]
  clean [--dry-run]
  suspicious [--all]
  (--url <site> for another server)`;
if (!command) {
  console.error(USAGE);
  process.exit(1);
}
if (!token) {
  console.error("Set SCROBBLE_TOKEN first (the token from the scrobbler apps).");
  process.exit(1);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function api(path, body) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${site}/1/admin/${path}`, {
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

// Every stored listen, oldest first: { played, artist, track, sentArtist, sentTrack }.
async function allListens() {
  const listens = [];
  let after = [-1, "", ""];
  for (;;) {
    const page = (await api(`listens?count=1000&after=${encodeURIComponent(JSON.stringify(after))}`)).listens;
    for (const [played, artist, track, rawArtist, rawTrack] of page) {
      listens.push({ played, artist, track, sentArtist: rawArtist ?? artist, sentTrack: rawTrack ?? track });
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
  for (let i = 0; i < items.length; i += 100) {
    changed += (await api(path, { [key]: items.slice(i, i + 100) })).changed ?? 0;
    await sleep(100);
  }
  return changed;
}

const pad = (n) => String(n).padStart(2, "0");
const when = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const describe = (l) => {
  const sent = l.sentArtist !== l.artist || l.sentTrack !== l.track ? `   (sent as: ${l.sentArtist} – ${l.sentTrack})` : "";
  return `${when(l.played)}  id ${l.played}  ${l.artist} – ${l.track}${sent}`;
};

// Applies the rules and corrections to every listen; removes listens that turn out to be the
// same song twice within ±2 minutes (e.g. both apps scrobbled it under different spellings).
async function clean({ dryRun = false } = {}) {
  const [listens, rows] = await Promise.all([allListens(), aliasRows()]);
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
    renamed.set(label, (renamed.get(label) ?? 0) + 1);
  }
  console.log(`${listens.length} listens checked: ${changes.length} to rename (${renamed.size} songs), ${duplicates.length} duplicates to remove.`);
  for (const [label, n] of [...renamed].slice(0, 25)) console.log(`  ${label}${n > 1 ? `  (${n}×)` : ""}`);
  if (renamed.size > 25) console.log(`  … and ${renamed.size - 25} more`);
  for (const l of duplicates.slice(0, 10)) console.log(`  duplicate: ${describe(l)}`);
  if (dryRun || (!changes.length && !duplicates.length)) return;
  if (duplicates.length) await inChunks("delete", "listens", duplicates.map(({ played, artist, track }) => ({ played, artist, track })));
  const changed = await inChunks("update", "changes", changes);
  console.log(`Done: ${changed} listens renamed${duplicates.length ? `, ${duplicates.length} duplicates removed` : ""}.`);
}

// Songs that look split wrongly: for plain YouTube videos the scrobblers often take a part of the
// video title as the artist ("新時代 / Ado – 初音ミクV6 カバー｜やすたんげ") or keep the video's tags in the
// title ("[60fps Full風] World is Mine … English lyrics Romaji").

const UNKNOWN_ARTIST = "<real artist>";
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

function fixCommand(a, t, fix) {
  if (fix.renameArtist) return `node scripts/listens.mjs rename-artist ${quote(a)} ${quote(fix.renameArtist)}`;
  if (fix.title === t && (fix.artist === null || fix.artist === a)) return null;
  const artist = fix.artist !== null && fix.artist !== a ? ` --artist ${quote(fix.artist)}` : "";
  return `node scripts/listens.mjs rename-song ${quote(a)} ${quote(t)} ${quote(fix.title)}${artist}`;
}

// The stored songs ({ artist, track, listens }) that look misparsed, with { reasons, command }.
function findSuspicious(songs) {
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
    for (const h of matched) {
      if ((command = fixCommand(s.artist, s.track, h.fix(s.artist, s.track, history)))) break;
    }
    found.push({ ...s, reasons: matched.map((h) => h.reason), command });
  }
  return found;
}

async function suspicious({ all = false } = {}) {
  const songs = new Map();
  for (const l of await allListens()) {
    const key = `${l.artist}\u001f${l.track}`.toLowerCase();
    const song = songs.get(key) ?? { artist: l.artist, track: l.track, listens: 0, last: l, sentTracks: new Set() };
    song.listens++;
    song.last = l; // oldest first, so the latest wins
    song.artist = l.artist;
    song.track = l.track;
    song.sentTracks.add(l.sentTrack);
    songs.set(key, song);
  }
  const list = [...songs.values()].map((s) => ({ ...s, sentTracks: [...s.sentTracks] }));
  const found = findSuspicious(list).sort((a, b) => b.listens - a.listens || b.last.played - a.last.played);
  const listens = found.reduce((sum, s) => sum + s.listens, 0);
  console.log(`${found.length} of ${list.length} songs (${listens} listens) look split wrongly from a video title:`);
  const shown = all ? found : found.slice(0, 40);
  for (const s of shown) {
    const l = s.last;
    const sent = l.sentArtist !== l.artist || l.sentTrack !== l.track ? `   (sent as: ${l.sentArtist} – ${l.sentTrack})` : "";
    console.log(`\n  ${s.listens}×  last ${when(l.played)}  ${s.artist} – ${s.track}${sent}`);
    console.log(`      ${s.reasons.join("; ")}`);
    if (s.command) console.log(`      ${s.command}`);
  }
  if (found.length > shown.length) console.log(`\n  … and ${found.length - shown.length} more (--all shows every one)`);
  if (found.length) {
    console.log(`\nFix a song with rename-song (fill in what is in <…>; it also applies to future scrobbles) or, in`);
    console.log(`the browser, correct it before it is scrobbled with Web Scrobbler's edit button.`);
    console.log(`"node scripts/listens.mjs aliases" lists the corrections.`);
  }
}

if (command === "find" && rest[0]) {
  const needle = rest.join(" ").toLowerCase();
  const found = (await allListens()).filter((l) =>
    [l.artist, l.track, l.sentArtist, l.sentTrack].some((s) => s.toLowerCase().includes(needle)));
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
  const doomed = (await allListens()).filter((l) => ids.has(l.played));
  if (!doomed.length) {
    console.log("No listens with these ids.");
  } else {
    for (const l of doomed) console.log(`  ${describe(l)}`);
    if (flags.has("--yes")) {
      const changed = await inChunks("delete", "listens", doomed.map(({ played, artist, track }) => ({ played, artist, track })));
      console.log(`Deleted ${changed} listens.`);
    } else {
      console.log(`Would delete ${doomed.length} listens. Run again with --yes to delete them.`);
    }
  }
} else if (command === "rename-artist" && rest.length === 2) {
  await api("aliases", { set: [{ artist: rest[0], track: "", newArtist: rest[1] }] });
  console.log(`"${rest[0]}" now counts as "${rest[1]}" (also for future scrobbles).`);
  await clean();
} else if (command === "rename-song" && rest.length === 3) {
  const newArtist = typeof flags.get("--artist") === "string" ? flags.get("--artist") : null;
  await api("aliases", { set: [{ artist: rest[0], track: rest[1], newArtist, newTrack: rest[2] }] });
  console.log(`"${rest[0]} – ${rest[1]}" now counts as "${newArtist ?? rest[0]} – ${rest[2]}" (also for future scrobbles).`);
  await clean();
} else if (command === "aliases") {
  const rows = await aliasRows();
  if (!rows.length) console.log("No corrections yet.");
  for (const r of rows) {
    console.log(`  ${r.artist}${r.track ? ` – ${r.track}` : " (every song)"}  →  ${r.new_artist ?? r.artist}${r.new_track ? ` – ${r.new_track}` : ""}`);
  }
} else if (command === "unalias" && (rest.length === 1 || rest.length === 2)) {
  const result = await api("aliases", { remove: [{ artist: rest[0], track: rest[1] ?? "" }] });
  if (!result.changed) {
    console.log("No such correction (see: node scripts/listens.mjs aliases).");
  } else {
    console.log("Correction removed.");
    await clean();
  }
} else if (command === "clean") {
  await clean({ dryRun: flags.has("--dry-run") });
} else if (command === "suspicious") {
  await suspicious({ all: flags.has("--all") });
} else {
  console.error(USAGE);
  process.exit(1);
}
