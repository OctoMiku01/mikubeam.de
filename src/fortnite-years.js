// Years of the Fortnite stats, shared by the pages (worker.js) and the build script that draws a
// recap image per year for link previews (scripts/fortnite-years.mjs). Both must count the same
// way, or the image's hash wouldn't match the page and the worker falls back to the stats card.
//
// Every finished season counts towards the year most of its days fell in – a chapter starting
// early in December counts towards the next year. fortnite-seasons.json has each season's first and
// last day; an archived season (fortnite.js) starts when it was first seen, or else where the one
// before it ended. The running
// season is left out until it ends and is archived (owner's wish: a year only shows finished
// seasons).

// Berlin time as in music.js (summer time April–September), kept here so the build script can load
// this file without the worker's modules.
const localOffset = (ms) => {
  const month = new Date(ms).getUTCMonth() + 1;
  return (month >= 4 && month <= 9 ? 2 : 1) * 3_600_000;
};
const isoDay = (ms) => new Date(ms + localOffset(ms)).toISOString().slice(0, 10);

// All finished seasons, newest first: the ones the cron run archived and the ones in
// fortnite-seasons.json (Fortnite Tracker, or the in-game career screen: "ingame").
export function pastSeasonList(archive, copied) {
  return [
    ...(archive ?? []).map((a) => ({ ...a, source: "archive" })),
    ...(copied ?? []).map((s) => ({ ...s, source: s.source ?? "tracker" })),
  ];
}

function majorityYear(start, end) {
  const [a, b] = [Number(start.slice(0, 4)), Number(end.slice(0, 4))];
  if (a === b) return a;
  const days = (from, to) => (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
  return days(start, `${a}-12-31`) > days(`${b}-01-01`, end) ? a : b;
}

// Fortnite Tracker and the career screen give K/D but no deaths: worked back from the K/D, or one
// per match without a win.
const deathsOf = (s) => s.deaths ?? (s.kd > 0 ? Math.round(s.kills / s.kd) : Math.max(0, s.matches - s.wins));
function addStats(into, s) {
  into.matches += s.matches ?? 0;
  into.wins += s.wins ?? 0;
  into.kills += s.kills ?? 0;
  into.deaths += deathsOf(s);
}

// [{ id: "2025", year, name, seasons, overall, untimed, modes }], newest first. past: pastSeasonList().
export function fortniteYears(past) {
  const endOf = (s) => s?.end ?? (s?.ended ? isoDay(s.ended) : null);
  const years = new Map();
  past.forEach((season, i) => {
    const start = season.start ?? (season.started ? isoDay(season.started) : endOf(past[i + 1]));
    const end = endOf(season);
    if (!start || !end) return;
    const year = majorityYear(start, end);
    let y = years.get(year);
    if (!y) {
      y = { id: String(year), year, name: String(year), seasons: [], overall: { matches: 0, wins: 0, kills: 0, deaths: 0, minutes: 0 }, untimed: 0, modes: {} };
      years.set(year, y);
    }
    y.seasons.push({ id: season.id, name: season.name, title: season.title ?? null, start, end, matches: season.overall.matches });
    addStats(y.overall, season.overall);
    if (season.overall.minutes != null) y.overall.minutes += season.overall.minutes;
    else y.untimed++;
    for (const [key, m] of Object.entries(season.modes ?? {})) {
      addStats((y.modes[key] ??= { matches: 0, wins: 0, kills: 0, deaths: 0 }), m);
    }
  });
  return [...years.values()].sort((a, b) => b.year - a.year);
}

// Everything the recap image shows, as a short hash: the image file carries it in its name, and the
// worker only links an image whose hash matches the year it would show now.
export function yearHash(year, owner) {
  const o = year.overall;
  const text = JSON.stringify([IMAGE_VERSION, owner, year.id, o.matches, o.wins, o.kills, o.minutes, year.untimed,
    year.seasons.map((s) => [s.id, s.name, s.title, s.matches, s.end])]);
  let h = 2166136261;
  for (const ch of text) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return (h >>> 0).toString(36);
}
// Raise when the image's look changes, so link previews load the new one.
const IMAGE_VERSION = 1;

// "Ch.7 Mini Season 1" → { chapter: "7", label: "Chapter 7 · Mini season 1", mark: "7.M1", short: "Mini season 1" }.
export function seasonParts(name) {
  const m = /^Ch\.(\d+) (Mini )?Season (Mini |MS)?(\S+)$/.exec(name);
  if (!m) return { chapter: null, label: name, mark: "", short: name };
  const mini = Boolean(m[2] || m[3]);
  const num = m[4];
  return { chapter: m[1], label: `Chapter ${m[1]} · ${mini ? "Mini season" : "Season"} ${num}`, mark: `${m[1]}.${mini ? "M" : ""}${num}`, short: `${mini ? "Mini season" : "Season"} ${num}` };
}

// The card color of a season, from its id, so a season keeps its color everywhere.
const CARD_HUES = [45, 330, 265, 175, 215, 20, 140, 0, 195];
export function seasonHue(id) {
  let hash = 0;
  for (const ch of id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return CARD_HUES[hash % CARD_HUES.length];
}

// The up to five seasons with the most matches, with their share of the year's matches ("55%").
export function topSeasons(year) {
  const total = Math.max(1, year.overall.matches);
  return [...year.seasons].filter((s) => s.matches > 0).sort((a, b) => b.matches - a.matches).slice(0, 5).map((s) => {
    const share = (s.matches / total) * 100;
    return { ...s, parts: seasonParts(s.name), hue: seasonHue(s.id), pct: share < 1 ? "<1%" : `${Math.round(share)}%` };
  });
}
