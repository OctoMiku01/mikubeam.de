// Weekly recap: every Sunday evening one Discord message sums up the week's music (plays, listening
// time, top songs and artists, new finds, the streak) with a link to /music. It goes to the same
// channel as the scrobble watchdog (secret DISCORD_WEBHOOK_URL, see watchdog.js); without the
// secret nothing is sent. In the first week of a year it also links the finished year in review.
//
// The cron trigger runs every 5 minutes and calls sendWeeklyRecap(). Outside Sunday from SEND_HOUR
// (Berlin time) on it returns without touching D1. On Sunday evening it reads one flag
// ("weekly-recap" in table flags = local day number of the Monday it was sent for), so the recap
// goes out once; a failed webhook call isn't remembered, so the next run tries again.

import { getListeningStreak, localOffset } from "./music.js";
import { postToDiscord, webhookUrl } from "./watchdog.js";

const SEND_HOUR = 20;
const FLAG = "weekly-recap";
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const DEFAULT_LENGTH_MS = 210_000; // as in music.js, for songs sent without a length
const SITE = "https://mikubeam.de";
const COLOR = 0x39c5bb;
const TOP = 3;

const SETUP_FLAGS = "CREATE TABLE IF NOT EXISTS flags (name TEXT PRIMARY KEY, until INTEGER NOT NULL)";
const READ_FLAG = "SELECT until FROM flags WHERE name = ?1";
const WRITE_FLAG = "INSERT INTO flags (name, until) VALUES (?1, ?2) ON CONFLICT(name) DO UPDATE SET until = excluded.until";

const IN_RANGE = "played >= ?1 AND played < ?2";
const TOTALS = `SELECT COUNT(*) AS plays, COALESCE(SUM(duration), 0) AS ms, COUNT(duration) AS timed,
  COUNT(DISTINCT lower(artist) || char(31) || lower(track)) AS songs, COUNT(DISTINCT lower(artist)) AS artists
  FROM listens WHERE ${IN_RANGE}`;
const TOP_SONGS = `SELECT artist, track, COUNT(*) AS plays, MAX(played) AS last FROM listens WHERE ${IN_RANGE}
  GROUP BY lower(artist), lower(track) ORDER BY plays DESC, last DESC LIMIT ${TOP}`;
const TOP_ARTISTS = `SELECT artist, COUNT(*) AS plays, MAX(played) AS last FROM listens WHERE ${IN_RANGE}
  GROUP BY lower(artist) ORDER BY plays DESC, last DESC LIMIT ${TOP}`;
// Songs / artists whose very first listen falls into the week.
const NEW_SONGS = `SELECT COUNT(*) AS n FROM (SELECT MIN(played) AS first FROM listens GROUP BY lower(artist), lower(track)) WHERE first >= ?1 AND first < ?2`;
const NEW_ARTISTS = `SELECT COUNT(*) AS n FROM (SELECT MIN(played) AS first FROM listens GROUP BY lower(artist)) WHERE first >= ?1 AND first < ?2`;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// The week to sum up at `now`, or null when it isn't Sunday evening (Berlin time). Weeks run from
// Monday 00:00 to the moment of sending. days = local day numbers (days since 1970) Monday…Sunday.
export function recapWeek(now) {
  const local = now + localOffset(now);
  const d = new Date(local);
  if (d.getUTCDay() !== 0 || d.getUTCHours() < SEND_HOUR) return null;
  const sunday = Math.floor(local / DAY_MS);
  const monday = sunday - 6;
  const start = monday * DAY_MS - localOffset(monday * DAY_MS);
  return { monday, sunday, start, end: now };
}

// Estimated listening time: known lengths, plus the average length for songs sent without one.
function listeningMs(t) {
  const untimed = (t.plays ?? 0) - (t.timed ?? 0);
  const average = t.timed ? t.ms / t.timed : DEFAULT_LENGTH_MS;
  return { ms: Math.round((t.ms ?? 0) + untimed * average), estimated: untimed > 0 };
}

const hoursText = (ms) => {
  const minutes = Math.round(ms / 60_000);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};

// "23 – 29 Nov", or "30 Nov – 6 Dec" across a month.
function rangeText(monday, sunday) {
  const a = new Date(monday * DAY_MS);
  const b = new Date(sunday * DAY_MS);
  const first = a.getUTCMonth() === b.getUTCMonth() ? `${a.getUTCDate()}` : `${a.getUTCDate()} ${MONTHS[a.getUTCMonth()]}`;
  return `${first} – ${b.getUTCDate()} ${MONTHS[b.getUTCMonth()]}`;
}

// The year that ended this week (the week contains 1 January), or null.
function finishedYear(monday, sunday) {
  for (let day = monday; day <= sunday; day++) {
    const d = new Date(day * DAY_MS);
    if (d.getUTCMonth() === 0 && d.getUTCDate() === 1) return d.getUTCFullYear() - 1;
  }
  return null;
}

// Song and artist names come from video titles: keep them short and make Discord show them as
// typed instead of reading * _ ~ ` | [ ] as formatting.
const name = (s) => {
  const text = String(s ?? "").trim();
  const short = text.length > 80 ? `${text.slice(0, 79)}…` : text;
  return short.replace(/[\\*_~`|[\]]/g, "\\$&");
};
const plays = (n) => `${n} play${n === 1 ? "" : "s"}`;

// The Discord message (embed) for a week's numbers; pure, so it can be tested without D1.
export function recapMessage(week, stats) {
  const { totals, previous, topSongs, topArtists, newSongs, newArtists, streak } = stats;
  const embed = {
    title: `🎧 Week in music · ${rangeText(week.monday, week.sunday)}`,
    url: `${SITE}/music`,
    color: COLOR,
    timestamp: new Date(week.end).toISOString(),
    footer: { text: "mikubeam.de/music" },
  };
  const year = finishedYear(week.monday, week.sunday);
  const review = year && { name: `✦ ${year} in review`, value: `${SITE}/music/${year}` };
  if (!totals.plays) {
    embed.description = "No music this week. 😴";
    if (review) embed.fields = [review];
    return { embeds: [embed] };
  }
  const time = listeningMs(totals);
  const lines = [
    `**${plays(totals.plays)}** · ${time.estimated ? "≈ " : ""}${hoursText(time.ms)} · ${totals.songs} song${totals.songs === 1 ? "" : "s"} · ${totals.artists} artist${totals.artists === 1 ? "" : "s"}`,
  ];
  if (previous.plays) {
    const change = Math.round(((totals.plays - previous.plays) / previous.plays) * 100);
    lines.push(change > 0 ? `▲ ${change} % more than last week` : change < 0 ? `▼ ${-change} % less than last week` : "Same as last week");
  }
  if (streak >= 2) lines.push(`🔥 ${streak} days in a row`);
  embed.description = lines.join("\n");
  embed.fields = [
    { name: "Top songs", value: topSongs.map((s, i) => `${i + 1}. **${name(s.track)}** – ${name(s.artist)} (${s.plays})`).join("\n") },
    { name: "Top artists", value: topArtists.map((a, i) => `${i + 1}. **${name(a.artist)}** (${a.plays})`).join("\n"), inline: true },
  ];
  if (newSongs || newArtists) {
    const parts = [];
    if (newSongs) parts.push(`${newSongs} new song${newSongs === 1 ? "" : "s"}`);
    if (newArtists) parts.push(`${newArtists} new artist${newArtists === 1 ? "" : "s"}`);
    embed.fields.push({ name: "New finds", value: parts.join("\n"), inline: true });
  }
  if (review) embed.fields.push(review);
  return { embeds: [embed] };
}

// The Monday the last recap was sent for, or null; creates the flags table on first use.
async function readFlag(db) {
  try {
    return (await db.prepare(READ_FLAG).bind(FLAG).first())?.until ?? null;
  } catch (err) {
    if (!/no such table/i.test(err.message)) throw err;
    await db.prepare(SETUP_FLAGS).run();
    return null;
  }
}

// The week's numbers in one D1 batch, or null while there is no listens table yet.
async function weekStats(env, week) {
  const db = env.DB;
  const range = [week.start, week.end];
  let rows;
  try {
    rows = await db.batch([
      db.prepare(TOTALS).bind(...range),
      db.prepare(TOTALS).bind(week.start - WEEK_MS, week.start),
      db.prepare(TOP_SONGS).bind(...range),
      db.prepare(TOP_ARTISTS).bind(...range),
      db.prepare(NEW_SONGS).bind(...range),
      db.prepare(NEW_ARTISTS).bind(...range),
    ]);
  } catch (err) {
    if (/no such table/i.test(err.message)) return null;
    throw err;
  }
  const [totals, previous, topSongs, topArtists, newSongs, newArtists] = rows.map((r) => r.results);
  const streak = totals[0]?.plays ? (await getListeningStreak(env)).days : 0;
  return {
    totals: totals[0] ?? { plays: 0 },
    previous: previous[0] ?? { plays: 0 },
    topSongs,
    topArtists,
    newSongs: newSongs[0]?.n ?? 0,
    newArtists: newArtists[0]?.n ?? 0,
    streak,
  };
}

// Called by the cron trigger. Never throws; problems end up in Workers Logs.
export async function sendWeeklyRecap(env, now = Date.now()) {
  const week = recapWeek(now);
  const url = week && webhookUrl(env);
  if (!url || !env.DB) return;
  try {
    if ((await readFlag(env.DB)) === week.monday) return;
    const stats = await weekStats(env, week);
    if (!stats) return;
    if (await postToDiscord(url, recapMessage(week, stats), "Weekly recap")) {
      await env.DB.prepare(WRITE_FLAG).bind(FLAG, week.monday).run();
      console.log(`Weekly recap sent (${stats.totals.plays} plays)`);
    }
  } catch (err) {
    console.warn(`Weekly recap: ${err.message}`);
  }
}
