// "A year ago": the most played songs of the same period one year earlier, for the weekly and the
// monthly Discord recap (weekly.js, monthly.js) and for /music on the 7- and 30-day ranges
// (music.js, rendered in worker.js). One query per use, run inside the caller's D1 batch: the top
// songs plus the period's total plays (a window function over the groups, so no second query).
//
// Periods: a week is the same Monday–Sunday 52 weeks earlier, so the weekdays line up; a month is
// the same calendar month of the year before; the /music ranges are the same rolling window
// shifted by 52 weeks. All in Berlin time like the rest (localOffset from music.js).

import { localOffset, songUrl } from "./music.js";

const DAY_MS = 86_400_000;
const SHIFT_DAYS = 364; // 52 weeks
const SHIFT_MS = SHIFT_DAYS * DAY_MS;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

// ?1 / ?2 = range (ms), ?3 = how many songs; total = all plays in the range (computed before LIMIT).
const YEAR_AGO_TOP = `SELECT artist, track, url, COUNT(*) AS plays, MAX(played) AS last, SUM(COUNT(*)) OVER () AS total
  FROM listens WHERE played >= ?1 AND played < ?2
  GROUP BY lower(artist), lower(track) ORDER BY plays DESC, last DESC LIMIT ?3`;

// UTC ms of local (Berlin) midnight at the start of a local day number.
const dayStart = (day) => day * DAY_MS - localOffset(day * DAY_MS);
const localDay = (ms) => Math.floor((ms + localOffset(ms)) / DAY_MS);

// "23 – 29 Nov 2025", "30 Nov – 6 Dec 2025", "29 Dec 2025 – 4 Jan 2026" for two local day numbers.
export function daysLabel(first, last) {
  const a = new Date(first * DAY_MS);
  const b = new Date(last * DAY_MS);
  const sameYear = a.getUTCFullYear() === b.getUTCFullYear();
  const sameMonth = sameYear && a.getUTCMonth() === b.getUTCMonth();
  const from = sameMonth ? `${a.getUTCDate()}` : `${a.getUTCDate()} ${MONTHS[a.getUTCMonth()]}${sameYear ? "" : ` ${a.getUTCFullYear()}`}`;
  return `${from} – ${b.getUTCDate()} ${MONTHS[b.getUTCMonth()]} ${b.getUTCFullYear()}`;
}

// The week 52 weeks before a recap week (weekly.js recapWeek: monday = local day number), whole
// Monday 00:00 to Monday 00:00: { start, end, label }.
export function weekAgo(week) {
  const monday = week.monday - SHIFT_DAYS;
  return { start: dayStart(monday), end: dayStart(monday + 7), label: daysLabel(monday, monday + 6) };
}

// The same calendar month a year before a recap month (monthly.js recapMonth: year, month 0–11).
export function monthAgo(m) {
  const start = Date.UTC(m.year - 1, m.month, 1);
  const end = Date.UTC(m.year - 1, m.month + 1, 1);
  return { start: start - localOffset(start), end: end - localOffset(end), label: `${MONTH_NAMES[m.month]} ${m.year - 1}` };
}

// The /music window [since, to) shifted by 52 weeks, for the 7- and 30-day ranges only; else null.
export function rangeAgo(rangeName, since, to) {
  if (rangeName !== "week" && rangeName !== "month") return null;
  const start = since - SHIFT_MS;
  const end = to - SHIFT_MS;
  return { start, end, label: daysLabel(localDay(start), localDay(end - 1)) };
}

// The query for a period, to put into a D1 batch.
export const yearAgoStatement = (db, period, limit) => db.prepare(YEAR_AGO_TOP).bind(period.start, period.end, limit);

// A batch result → { label, plays, songs: [{ name, artist, url, plays }] } (songs shaped like the
// /music lists), or null without plays.
export function yearAgoResult(result, period) {
  const rows = result?.results ?? [];
  if (!rows.length) return null;
  return {
    label: period.label,
    plays: rows[0].total ?? 0,
    songs: rows.map((r) => ({ name: r.track, artist: r.artist, url: songUrl(r.artist, r.track, r.url), plays: r.plays })),
  };
}

// The Discord embed field "📅 A year ago", or null without plays then. `name` escapes song names
// for Discord, `plays` writes "n plays" (both from weekly.js, passed in because weekly.js imports
// this module).
export function yearAgoField(ago, { name, plays }) {
  if (!ago?.plays) return null;
  const lines = [`${ago.label} · **${plays(ago.plays)}**`];
  ago.songs.forEach((s, i) => lines.push(`${i + 1}. **${name(s.name)}** – ${name(s.artist)} (${s.plays})`));
  let value = "";
  for (const line of lines) {
    const next = value ? `${value}\n${line}` : line;
    if (next.length > 1024) break;
    value = next;
  }
  return { name: "📅 A year ago", value: value || lines[0].slice(0, 1024) };
}
