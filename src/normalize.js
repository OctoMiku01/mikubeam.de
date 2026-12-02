// How a scrobbled song is counted: the same song by the same artist should count as one, however
// the app spelled it. Used by the worker for every new scrobble and by scripts/listens.mjs to apply
// the rules to the stored history again (the original names are kept, see music.js).
//
// 1. Automatic rules:
//    - guest artists are left out of the artist: "d0tc0mmie & Kasane Teto", "livetune feat. 初音ミク"
//      and "kz,八王子P,栗山夕璃" count for "d0tc0mmie", "livetune" and "kz";
//    - "(feat. …)" is left out of the title: "Yoyo2 (feat. Rei Adachi)" counts as "Yoyo2"; so is
//      "(mit …)" / "(with …)", which YouTube Music on the phone adds in German;
//    - the phone also sends many Japanese songs as "original title - English title", the browser
//      only the English one: "ロンリーバグ - Lonely Bug" counts as "Lonely Bug". Only when the left part
//      is Japanese and the right part a real title, not a version ("夏に透明 - EasyPop Remix" stays).
// 2. Own corrections (D1 table aliases, managed with scripts/listens.mjs): an artist, or one song of
//    an artist, gets another name, e.g. "林田匠" → "Takumi Hayashida". A correction for the name as
//    sent wins over the automatic rules (a band really called "Earth, Wind & Fire"); otherwise it is
//    looked up for the name after the rules.

// "feat." / "ft." / "featuring" with or without a space after the dot ("feat.初音ミク").
const FEAT = String.raw`(?:feat\.|ft\.|feat\s|featuring\s)`;
// Where the guest artists start in an artist name.
const ARTIST_GUESTS = new RegExp(String.raw`\s+${FEAT}|\s+&\s+|\s*,\s*|\s+×\s+`, "i");
// "(feat. …)", "[feat. …]", "（feat. …）", "【feat. …】", also "(mit …)" / "(with …)", anywhere in a
// title, or " feat. …" at the end of it.
const TITLE_FEAT_BRACKETS = new RegExp(String.raw`\s*[(\[（【]\s*(?:${FEAT}|mit\s|with\s)[^)\]）】]*[)\]）】]`, "gi");
const TITLE_FEAT_END = new RegExp(String.raw`\s+${FEAT}.*$`, "i");

const tidy = (s) => s.replace(/\s+/g, " ").trim();

export function mainArtist(artist) {
  const main = tidy(artist.split(ARTIST_GUESTS)[0] ?? "");
  return main || tidy(artist);
}

// Hiragana, katakana (also half-width) and kanji.
const JAPANESE = /[぀-ヿ㐀-鿿豈-﫿ｦ-ﾟ]/;
// A right part that only names a version ("EasyPop Remix", "Short ver."), not the song.
const VERSION_ONLY = /\b(?:remix|mix|ver\.?|version|edit|live|cover|inst\.?|instrumental|acoustic|arrange|short|full)\s*$/i;

// "ロンリーバグ - Lonely Bug" → "Lonely Bug"; anything else stays as it is.
function englishTitle(title) {
  const i = title.indexOf(" - ");
  if (i < 0) return title;
  const original = title.slice(0, i);
  const english = title.slice(i + 3).trim();
  if (!JAPANESE.test(original) || JAPANESE.test(english) || !/[a-z]/i.test(english) || /-$/.test(english)) return title;
  if (VERSION_ONLY.test(english.replace(/\s*[(\[][^)\]]*[)\]]/g, ""))) return title;
  return english;
}

export function plainTitle(track) {
  const plain = tidy(englishTitle(tidy(track.replace(TITLE_FEAT_BRACKETS, "").replace(TITLE_FEAT_END, ""))));
  return plain || tidy(track);
}

// The key a correction is stored under: artist and title in lower case; "" for "every song".
export const aliasKey = (artist, track = "") => `${artist.toLowerCase()}\u001f${track.toLowerCase()}`;

// Corrections as rows of the aliases table → lookup map.
export const aliasMap = (rows) =>
  new Map(rows.map((r) => [aliasKey(r.artist, r.track ?? ""), { artist: r.new_artist ?? null, track: r.new_track ?? null }]));

// { artist, track } as it is counted. aliases: a Map from aliasMap().
export function cleanSong(artist, track, aliases = new Map()) {
  const find = (a, t) => aliases.get(aliasKey(a, t)) ?? aliases.get(aliasKey(a));
  const sent = find(artist, track);
  let a = sent?.artist || mainArtist(artist);
  let t = sent?.track || plainTitle(track);
  if (!sent) {
    const own = find(a, t);
    if (own) {
      a = own.artist || a;
      t = own.track || t;
    }
  }
  return { artist: a, track: t };
}
