// Monthly recap: on the 1st of every month one Discord message sums up the previous calendar month
// (Berlin time): plays, listening time, songs, artists, the change against the month before, top 5
// songs and artists, new finds, the top voices, the days with music and the longest streak in the
// month, with a link to /music. In January it also links the finished year in review. "📅 A year
// ago" shows the top songs and plays of the same month a year earlier (yearago.js), left out
// without plays then. Same channel and secret as the weekly recap (weekly.js), whose queries and
// helpers it reuses.
//
// The cron trigger runs every 5 minutes and calls sendMonthlyRecap(). Outside the 1st from 10:00
// (Berlin time) on it returns after a date check, without touching D1. On the 1st it reads one flag
// ("monthly-recap" in table flags = month key of the month it was sent for, e.g. 202611), so the
// recap goes out once; a failed webhook call isn't remembered, so the next run tries again.
// Everything is counted in SQL in one D1 batch (plus the voices on their own, see weekly.js), so the
// worker only maps a few dozen rows – no patterns compiled, unlike the weekly "To check".

import { localOffset } from "./music.js";
import { postToDiscord, webhookUrl } from "./watchdog.js";
import {
  COLOR, NEW_ARTISTS, SITE, TOP_ARTISTS, TOP_SONGS, TOTALS, WRITE_FLAG, newFindsField, overview,
  name, plays, readFlag, topArtistsField, topSongsField, topVoices, voicesField,
} from "./weekly.js";
import { monthAgo, yearAgoField, yearAgoResult, yearAgoStatement } from "./yearago.js";

export const SEND_HOUR = 10;
const FLAG = "monthly-recap";
const TOP = 5;
const AGO_TOP = 3; // "A year ago" stays short, as in the weekly recap
const DAY_MS = 86_400_000;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

// Only the number of new songs here (weekly.js needs their names for its check).
const NEW_SONGS = "SELECT COUNT(*) AS n FROM song_totals WHERE first >= ?1 AND first < ?2";
// Local days (days since 1970, Berlin time) with music. Same rule in SQL as LOCAL in music.js: UTC
// +1 h, +2 h from April to September.
const LOCAL = "(played + 3600000 + CASE WHEN CAST(strftime('%m', played / 1000, 'unixepoch') AS INTEGER) BETWEEN 4 AND 9 THEN 3600000 ELSE 0 END)";
const ACTIVE_DAYS = `SELECT DISTINCT CAST(${LOCAL} / 86400000 AS INTEGER) AS day FROM listens WHERE played >= ?1 AND played < ?2 ORDER BY day`;

// Local (Berlin) midnight on the 1st of a month (0–11; -1 / 12 roll over into the next year) as
// UTC milliseconds.
const monthStart = (year, month) => {
  const utc = Date.UTC(year, month, 1);
  return utc - localOffset(utc);
};

// The month to sum up at `now`, or null on other days than the 1st and before `fromMinute`
// (minutes after midnight, Berlin time). year / month (0–11) of the previous month, key (e.g.
// 202611, stored in the flag), start / end of it and of the month before (ms), firstDay = its
// first local day number, days = its length in days.
export function recapMonth(now, fromMinute = SEND_HOUR * 60) {
  const d = new Date(now + localOffset(now));
  if (d.getUTCDate() !== 1 || d.getUTCHours() * 60 + d.getUTCMinutes() < fromMinute) return null;
  const first = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1));
  const year = first.getUTCFullYear();
  const month = first.getUTCMonth();
  return {
    year,
    month,
    key: year * 100 + month + 1,
    start: monthStart(year, month),
    end: monthStart(year, month + 1),
    previousStart: monthStart(year, month - 1),
    firstDay: Math.floor(first.getTime() / DAY_MS),
    days: new Date(Date.UTC(year, month + 1, 0)).getUTCDate(),
    now,
  };
}

// Longest run of consecutive local day numbers in `days` (sorted).
function longestStreak(days) {
  let best = 0;
  let run = 0;
  let prev = null;
  for (const day of days) {
    run = prev !== null && day === prev + 1 ? run + 1 : 1;
    best = Math.max(best, run);
    prev = day;
  }
  return best;
}

// The Discord message (embed) for a month's numbers; pure, so it can be tested without D1.
export function monthMessage(m, stats) {
  const { totals, previous, topSongs, topArtists, newSongs, newArtists, activeDays, streak } = stats;
  const embed = {
    title: `📅 ${MONTHS[m.month]} ${m.year} in music`,
    // /music has no calendar months; "last 30 days" is the closest view on the 1st.
    url: `${SITE}/music?range=month`,
    color: COLOR,
    timestamp: new Date(m.now).toISOString(),
    footer: { text: "mikubeam.de/music" },
  };
  // In January the month just summed up is December: its year is finished.
  const review = m.month === 11 && { name: `✦ ${m.year} in review`, value: `${SITE}/music/${m.year}` };
  const ago = yearAgoField(stats.yearAgo, { name, plays });
  if (!totals.plays) {
    embed.description = "No music this month. 😴";
    const fields = [ago, review].filter(Boolean);
    if (fields.length) embed.fields = fields;
    return { embeds: [embed] };
  }
  const lines = overview(totals, previous, "last month");
  const days = [];
  if (activeDays) days.push(`🗓️ Music on ${activeDays} of ${m.days} days`);
  if (streak >= 2) days.push(`🔥 longest streak ${streak} days`);
  if (days.length) lines.push(days.join(" · "));
  embed.description = lines.join("\n");
  embed.fields = [topSongsField(topSongs), topArtistsField(topArtists)];
  const finds = newFindsField(newSongs, newArtists);
  if (finds) embed.fields.push(finds);
  const voices = voicesField(stats.voices);
  if (voices) embed.fields.push(voices);
  if (ago) embed.fields.push(ago);
  if (review) embed.fields.push(review);
  return { embeds: [embed] };
}

// The month's numbers in one D1 batch, or null while there is no listens table yet.
async function monthStats(db, m) {
  const range = [m.start, m.end];
  const ago = monthAgo(m);
  let rows;
  try {
    rows = await db.batch([
      db.prepare(TOTALS).bind(...range),
      db.prepare(TOTALS).bind(m.previousStart, m.start),
      db.prepare(TOP_SONGS).bind(...range, TOP),
      db.prepare(TOP_ARTISTS).bind(...range, TOP),
      db.prepare(NEW_SONGS).bind(...range),
      db.prepare(NEW_ARTISTS).bind(...range),
      db.prepare(ACTIVE_DAYS).bind(...range),
      yearAgoStatement(db, ago, AGO_TOP),
    ]);
  } catch (err) {
    if (/no such table/i.test(err.message)) return null;
    throw err;
  }
  const [totals, previous, topSongs, topArtists, newSongs, newArtists, days] = rows.map((r) => r.results);
  const played = Boolean(totals[0]?.plays);
  // Only days inside the month: the SQL day can be an hour off around the switch to summer time
  // and spill into the month before or after.
  const dayNumbers = days.map((r) => r.day).filter((day) => day >= m.firstDay && day < m.firstDay + m.days);
  return {
    totals: totals[0] ?? { plays: 0 },
    previous: previous[0] ?? { plays: 0 },
    topSongs,
    topArtists,
    newSongs: newSongs[0]?.n ?? 0,
    newArtists: newArtists[0]?.n ?? 0,
    activeDays: dayNumbers.length,
    streak: longestStreak(dayNumbers),
    voices: played ? await topVoices(db, ...range) : [],
    yearAgo: yearAgoResult(rows[7], ago),
  };
}

// Called by the cron trigger. Never throws; problems end up in Workers Logs.
export async function sendMonthlyRecap(env, now = Date.now()) {
  const month = recapMonth(now);
  const url = month && webhookUrl(env);
  if (!url || !env.DB) return;
  const db = env.DB;
  try {
    if ((await readFlag(db, FLAG)) === month.key) return;
    const stats = await monthStats(db, month);
    if (!stats) return;
    if (await postToDiscord(url, monthMessage(month, stats), "Monthly recap")) {
      await db.prepare(WRITE_FLAG).bind(FLAG, month.key).run();
      console.log(`Monthly recap sent (${stats.totals.plays} plays)`);
    }
  } catch (err) {
    console.warn(`Monthly recap: ${err.message}`);
  }
}

// ---------- by hand (/admin/recaps) ----------

// The recap for `which` = "current" (the 1st until now) or "last" (the previous month), built like
// the one on the 1st; a running month counts its days so far. sent: whether the automatic recap
// already went out for that month.
export async function monthlyRecapFor(db, which, now = Date.now()) {
  const d = new Date(now + localOffset(now));
  const first = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - (which === "last" ? 1 : 0), 1));
  const year = first.getUTCFullYear();
  const month = first.getUTCMonth();
  const end = monthStart(year, month + 1);
  const firstDay = Math.floor(first.getTime() / DAY_MS);
  const full = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const today = Math.floor((now + localOffset(now)) / DAY_MS);
  const m = {
    year,
    month,
    key: year * 100 + month + 1,
    start: monthStart(year, month),
    end: Math.min(now, end),
    previousStart: monthStart(year, month - 1),
    firstDay,
    days: now >= end ? full : Math.min(full, today - firstDay + 1),
    now: Math.min(now, end),
  };
  const stats = await monthStats(db, m);
  if (!stats) return null;
  return { month: m, message: monthMessage(m, stats), sent: (await readFlag(db, FLAG)) === m.key, complete: now >= end };
}

// Sends it now; for a finished month this also sets the flag (no second automatic one).
export async function sendMonthlyRecapNow(env, which, now = Date.now()) {
  const url = webhookUrl(env);
  if (!url) throw new Error("Kein DISCORD_WEBHOOK_URL gesetzt.");
  const recap = await monthlyRecapFor(env.DB, which, now);
  if (!recap) throw new Error("Noch keine Wiedergaben gespeichert.");
  if (!(await postToDiscord(url, recap.message, "Monthly recap (by hand)"))) throw new Error("Discord hat die Nachricht nicht angenommen.");
  if (recap.complete) await env.DB.prepare(WRITE_FLAG).bind(FLAG, recap.month.key).run();
  return recap;
}
