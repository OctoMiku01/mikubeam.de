// Weekly recap: every Sunday evening one Discord message sums up the week's music (plays, listening
// time, top songs and artists, new finds, the streak) with a link to /music. It goes to the same
// channel as the scrobble watchdog (secret DISCORD_WEBHOOK_URL, see watchdog.js); without the
// secret nothing is sent. In the first week of a year it also links the finished year in review.
// "🔍 To check" says how many of the week's new songs look split wrongly from a video title, as a
// hint to open the correction page (scripts/fix-ui.mjs). "🎤 Top voice" names the week's most
// played voice synthesizers (table song_voices, filled by the VocaDB sync); it is left out while
// nothing is known, and a missing table only costs that field. "📅 A year ago" shows the top songs
// and plays of the same Monday–Sunday 52 weeks earlier (yearago.js), left out without plays then.
// The monthly recap (monthly.js) builds on the queries and helpers exported here.
//
// The cron trigger runs every 5 minutes and calls sendWeeklyRecap(). Outside Sunday from 19:50
// (Berlin time) on and Monday morning (catching up a missed recap, see recapWeek) it returns
// without touching D1. On Sunday evening it reads one flag
// ("weekly-recap" in table flags = local day number of the Monday it was sent for), so the recap
// goes out once; a failed webhook call isn't remembered, so the next run tries again.
// The check for "To check" runs in an earlier run of its own (from 19:50 on) and stores its
// number in the flag "weekly-check:<Monday>": compiling the checks' patterns costs about 5 ms of
// the worker's 10 ms CPU, and a run over the limit is stopped as a whole. The flag is set to -1
// before checking, so a check that is stopped isn't tried again and the recap goes out without
// the line.

import { getListeningStreak, localOffset, READ_REVIEWED } from "./music.js";
import { findSuspicious } from "./suspicious.js";
import { postToDiscord, webhookUrl } from "./watchdog.js";
import { weekAgo, yearAgoField, yearAgoResult, yearAgoStatement } from "./yearago.js";

export const SEND_HOUR = 20;
export const CHECK_MINUTE = SEND_HOUR * 60 - 10; // 19:50: the check gets the two runs before sending
const FLAG = "weekly-recap";
const CHECK_FLAG = "weekly-check:"; // + local day number of the Monday
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const DEFAULT_LENGTH_MS = 210_000; // as in music.js, for songs sent without a length
export const SITE = "https://mikubeam.de";
export const COLOR = 0x39c5bb;
const TOP = 3;
const MAX_CHECKED = 300; // new songs checked at most (CPU), far more than a usual week has

const SETUP_FLAGS = "CREATE TABLE IF NOT EXISTS flags (name TEXT PRIMARY KEY, until INTEGER NOT NULL)";
const READ_FLAG = "SELECT until FROM flags WHERE name = ?1";
export const WRITE_FLAG = "INSERT INTO flags (name, until) VALUES (?1, ?2) ON CONFLICT(name) DO UPDATE SET until = excluded.until";
// Earlier weeks' check flags (one row per week otherwise).
const CLEAR_OLD_CHECKS = "DELETE FROM flags WHERE name LIKE 'weekly-check:%' AND name <> ?1";

// Shared with the monthly recap: ?1 / ?2 = range (ms), ?3 = how many top entries.
const IN_RANGE = "played >= ?1 AND played < ?2";
export const TOTALS = `SELECT COUNT(*) AS plays, COALESCE(SUM(duration), 0) AS ms, COUNT(duration) AS timed,
  COUNT(DISTINCT lower(artist) || char(31) || lower(track)) AS songs, COUNT(DISTINCT lower(artist)) AS artists
  FROM listens WHERE ${IN_RANGE}`;
export const TOP_SONGS = `SELECT artist, track, COUNT(*) AS plays, MAX(played) AS last FROM listens WHERE ${IN_RANGE}
  GROUP BY lower(artist), lower(track) ORDER BY plays DESC, last DESC LIMIT ?3`;
export const TOP_ARTISTS = `SELECT artist, COUNT(*) AS plays, MAX(played) AS last FROM listens WHERE ${IN_RANGE}
  GROUP BY lower(artist) ORDER BY plays DESC, last DESC LIMIT ?3`;
// Songs / artists whose very first listen falls into the range (the songs with their names as last
// played, for the check below). From the running totals (song_totals, see music.js): one row per
// song instead of the whole history.
const NEW_SONGS = "SELECT name_artist AS artist, name_track AS track FROM song_totals WHERE first >= ?1 AND first < ?2";
export const NEW_ARTISTS = "SELECT COUNT(*) AS n FROM (SELECT MIN(first) AS first FROM song_totals GROUP BY artist) WHERE first >= ?1 AND first < ?2";
// Plays per voice synthesizer, counted like on /music (music.js): song_voices holds lower() of the
// stored names, and a duet counts for each of its voices.
const TOP_VOICES = `SELECT v.voice, COUNT(*) AS plays, MAX(l.played) AS last FROM listens l
  JOIN song_voices v ON v.artist = lower(l.artist) AND v.track = lower(l.track)
  WHERE l.played >= ?1 AND l.played < ?2 GROUP BY v.voice ORDER BY plays DESC, last DESC LIMIT ${TOP}`;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// The week to sum up at `now`, or null before `fromMinute` (minutes after midnight) on Sunday
// (Berlin time) and on other days. Weeks run from Monday 00:00 to the moment of sending.
// monday / sunday = local day numbers (days since 1970); send = whether it is time to send.
// A recap that didn't go out on Sunday evening (D1 or Discord down, 06.12.2026: D1's daily limit)
// is sent on Monday morning until CATCH_UP_UNTIL, for the whole week up to Sunday midnight; the
// flag keeps it from going out twice. The check ("To check") runs first there as well.
export const CATCH_UP_UNTIL = 12 * 60; // Monday 12:00
export function recapWeek(now, fromMinute = SEND_HOUR * 60) {
  const local = now + localOffset(now);
  const d = new Date(local);
  const minute = d.getUTCHours() * 60 + d.getUTCMinutes();
  const today = Math.floor(local / DAY_MS);
  let sunday, end, send;
  if (d.getUTCDay() === 0 && minute >= fromMinute) {
    [sunday, end, send] = [today, now, minute >= SEND_HOUR * 60];
  } else if (d.getUTCDay() === 1 && minute < CATCH_UP_UNTIL) {
    [sunday, end, send] = [today - 1, today * DAY_MS - localOffset(today * DAY_MS), true];
  } else {
    return null;
  }
  const monday = sunday - 6;
  const start = monday * DAY_MS - localOffset(monday * DAY_MS);
  return { monday, sunday, start, end, send };
}

// Estimated listening time: known lengths, plus the average length for songs sent without one.
export function listeningMs(t) {
  const untimed = (t.plays ?? 0) - (t.timed ?? 0);
  const average = t.timed ? t.ms / t.timed : DEFAULT_LENGTH_MS;
  return { ms: Math.round((t.ms ?? 0) + untimed * average), estimated: untimed > 0 };
}

export const hoursText = (ms) => {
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

// Song and artist names come from video titles: keep them short, defang bare URLs, and make
// Discord show them as typed instead of reading * _ ~ ` | [ ] or leading > as formatting.
export const name = (s) => {
  const text = String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  const short = text.length > 80 ? `${text.slice(0, 79)}…` : text;
  return short
    .replace(/:\/\//g, ":\u200b//")
    .replace(/[\\*_~`|[\]]/g, "\\$&")
    .replace(/^>/, "\\>");
};
// Discord rejects embed fields over 1024 characters with HTTP 400; trim cleanly at line/char boundary.
export const capField = (value, max = 1024) => {
  const s = String(value ?? "");
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const nl = cut.lastIndexOf("\n");
  return `${nl > max * 0.6 ? cut.slice(0, nl) : cut}…`;
};
export const plays = (n) => `${n} play${n === 1 ? "" : "s"}`;
const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// The first lines of a recap: plays, listening time, songs, artists, and the change against the
// period before (`than`: "last week" / "last month"), when that had any plays.
export function overview(totals, previous, than) {
  const time = listeningMs(totals);
  const lines = [
    `**${plays(totals.plays)}** · ${time.estimated ? "≈ " : ""}${hoursText(time.ms)} · ${count(totals.songs, "song")} · ${count(totals.artists, "artist")}`,
  ];
  if (previous.plays) {
    const change = Math.round(((totals.plays - previous.plays) / previous.plays) * 100);
    lines.push(change > 0 ? `▲ ${change} % more than ${than}` : change < 0 ? `▼ ${-change} % less than ${than}` : `Same as ${than}`);
  }
  return lines;
}

// Embed fields shared by the weekly and the monthly recap.
export const topSongsField = (songs) => ({
  name: "Top songs",
  value: capField(songs.map((s, i) => `${i + 1}. **${name(s.track)}** – ${name(s.artist)} (${s.plays})`).join("\n")),
});
export const topArtistsField = (artists) => ({
  name: "Top artists",
  value: capField(artists.map((a, i) => `${i + 1}. **${name(a.artist)}** (${a.plays})`).join("\n")),
  inline: true,
});
export function newFindsField(newSongs, newArtists) {
  if (!newSongs && !newArtists) return null;
  const parts = [];
  if (newSongs) parts.push(count(newSongs, "new song"));
  if (newArtists) parts.push(count(newArtists, "new artist"));
  return { name: "New finds", value: parts.join("\n"), inline: true };
}
// "🎤 Top voice": "**Kasane Teto** (42 plays)", or with more voices "**Kasane Teto** 42 · Hatsune
// Miku 30 · GUMI 9"; null while no voice is known.
export function voicesField(voices) {
  if (!voices?.length) return null;
  const value = capField(voices.length === 1
    ? `**${name(voices[0].voice)}** (${plays(voices[0].plays)})`
    : voices.map((v, i) => (i ? `${name(v.voice)} ${v.plays}` : `**${name(v.voice)}** ${v.plays}`)).join(" · "));
  return { name: voices.length === 1 ? "🎤 Top voice" : "🎤 Top voices", value };
}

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
  const ago = yearAgoField(stats.yearAgo, { name, plays });
  if (!totals.plays) {
    embed.description = "No music this week. 😴";
    const fields = [ago, review].filter(Boolean);
    if (fields.length) embed.fields = fields;
    return { embeds: [embed] };
  }
  const lines = overview(totals, previous, "last week");
  if (streak >= 2) lines.push(`🔥 ${streak} days in a row`);
  embed.description = lines.join("\n");
  embed.fields = [topSongsField(topSongs), topArtistsField(topArtists)];
  const finds = newFindsField(newSongs, newArtists);
  if (finds) embed.fields.push(finds);
  const voices = voicesField(stats.voices);
  if (voices) embed.fields.push(voices);
  if (ago) embed.fields.push(ago);
  if (stats.toCheck) {
    const n = stats.toCheck;
    embed.fields.push({ name: "🔍 To check", value: `${n} new song${n === 1 ? "" : "s"} look${n === 1 ? "s" : ""} split wrongly from a video title – ${SITE}/admin/music` });
  }
  if (review) embed.fields.push(review);
  return { embeds: [embed] };
}

// A flag's value (FLAG: the Monday the last recap was sent for), or null; creates the flags table
// on first use. Also used by the monthly recap.
export async function readFlag(db, flag) {
  try {
    return (await db.prepare(READ_FLAG).bind(flag).first())?.until ?? null;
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
  const ago = weekAgo(week);
  let rows;
  try {
    rows = await db.batch([
      db.prepare(TOTALS).bind(...range),
      db.prepare(TOTALS).bind(week.start - WEEK_MS, week.start),
      db.prepare(TOP_SONGS).bind(...range, TOP),
      db.prepare(TOP_ARTISTS).bind(...range, TOP),
      db.prepare(NEW_SONGS).bind(...range),
      db.prepare(NEW_ARTISTS).bind(...range),
      yearAgoStatement(db, ago, TOP),
    ]);
  } catch (err) {
    if (/no such table/i.test(err.message)) return null;
    throw err;
  }
  const [totals, previous, topSongs, topArtists, newSongs, newArtists] = rows.map((r) => r.results);
  const played = Boolean(totals[0]?.plays);
  const streak = played ? (await getListeningStreak(env)).days : 0;
  return {
    totals: totals[0] ?? { plays: 0 },
    previous: previous[0] ?? { plays: 0 },
    topSongs,
    topArtists,
    newSongs: newSongs.length,
    newArtists: newArtists[0]?.n ?? 0,
    streak,
    voices: played ? await topVoices(db, ...range) : [],
    yearAgo: yearAgoResult(rows[6], ago),
  };
}

// The range's most played voices ({ voice, plays }, most first), or [] when none is known. A query
// of its own, outside the recap's batch: song_voices is written by the VocaDB sync and may not
// exist yet, which must only cost the field, never the recap.
export async function topVoices(db, from, to) {
  try {
    return (await db.prepare(TOP_VOICES).bind(from, to).all()).results ?? [];
  } catch (err) {
    if (!/no such table/i.test(err.message)) console.warn(`Top voices: ${err.message}`);
    return [];
  }
}

// How many of the week's new songs look split wrongly from a video title (src/suspicious.js, as
// "listens.mjs suspicious"), without the ones marked as right. Only the per-song checks run: the
// ones comparing with the whole history would cost more CPU than the worker has (about 6 ms for
// 750 songs on a PC), so the number can be a little lower than the script's.
async function countSuspicious(db, week) {
  const { results: songs } = await db.prepare(NEW_SONGS).bind(week.start, week.end).all();
  if (!songs.length) return 0;
  let marked = new Set();
  try {
    const { results } = await db.prepare(READ_REVIEWED).all();
    marked = new Set(results.map((r) => `${r.artist}\u001f${r.track}`));
  } catch {
    // No reviewed table yet: nothing marked.
  }
  const open = songs.slice(0, MAX_CHECKED).filter((s) => !marked.has(`${s.artist}\u001f${s.track}`.toLowerCase()));
  return findSuspicious(open, { history: [] }).length;
}

// Called by the cron trigger. Never throws; problems end up in Workers Logs.
// Each run does one of the two steps: first the check (stored), in a later run the recap.
export async function sendWeeklyRecap(env, now = Date.now()) {
  const week = recapWeek(now, CHECK_MINUTE);
  const url = week && webhookUrl(env);
  if (!url || !env.DB) return;
  const db = env.DB;
  try {
    if ((await readFlag(db, FLAG)) === week.monday) return;
    const checkFlag = CHECK_FLAG + week.monday;
    const checked = await readFlag(db, checkFlag);
    if (checked === null) {
      await db.batch([db.prepare(WRITE_FLAG).bind(checkFlag, -1), db.prepare(CLEAR_OLD_CHECKS).bind(checkFlag)]);
      const count = await countSuspicious(db, week).catch((err) => (console.warn(`Weekly recap check: ${err.message}`), -1));
      await db.prepare(WRITE_FLAG).bind(checkFlag, count).run();
      return;
    }
    if (!week.send) return;
    const stats = await weekStats(env, week);
    if (!stats) return;
    stats.toCheck = Math.max(0, checked);
    if (await postToDiscord(url, recapMessage(week, stats), "Weekly recap")) {
      await env.DB.prepare(WRITE_FLAG).bind(FLAG, week.monday).run();
      console.log(`Weekly recap sent (${stats.totals.plays} plays)`);
    }
  } catch (err) {
    console.warn(`Weekly recap: ${err.message}`);
  }
}

// ---------- by hand (/admin/recaps) ----------

// The recap for `which` = "current" (Monday 00:00 until now) or "last" (the previous full week),
// built like the Sunday one. "To check" is the count the Sunday check stored for that week, if any
// (counting it here would cost too much CPU next to the rest). auto: whether the automatic recap
// already went out for this week (only known for "last" and on Sunday evening for "current").
export async function weeklyRecapFor(env, which, now = Date.now()) {
  const local = now + localOffset(now);
  const today = Math.floor(local / DAY_MS);
  let monday = today - ((new Date(local).getUTCDay() + 6) % 7);
  if (which === "last") monday -= 7;
  const sunday = monday + 6;
  const start = monday * DAY_MS - localOffset(monday * DAY_MS);
  const after = (sunday + 1) * DAY_MS - localOffset((sunday + 1) * DAY_MS);
  const week = { monday, sunday, start, end: Math.min(now, after), send: true };
  const stats = await weekStats(env, week);
  if (!stats) return null;
  const [checked, sent] = await Promise.all([readFlag(env.DB, CHECK_FLAG + monday), readFlag(env.DB, FLAG)]);
  stats.toCheck = Math.max(0, checked ?? 0);
  return { week, message: recapMessage(week, stats), sent: sent === monday, complete: week.end === after };
}

// Sends it now. For the last full week this also sets the flag, so the Monday catch-up doesn't send
// it a second time; a running week's recap leaves the flag alone (Sunday's still goes out).
export async function sendWeeklyRecapNow(env, which, now = Date.now()) {
  const url = webhookUrl(env);
  if (!url) throw new Error("Kein DISCORD_WEBHOOK_URL gesetzt.");
  const recap = await weeklyRecapFor(env, which, now);
  if (!recap) throw new Error("Noch keine Wiedergaben gespeichert.");
  if (!(await postToDiscord(url, recap.message, "Weekly recap (by hand)"))) throw new Error("Discord hat die Nachricht nicht angenommen.");
  if (recap.complete) await env.DB.prepare(WRITE_FLAG).bind(FLAG, recap.week.monday).run();
  return recap;
}
