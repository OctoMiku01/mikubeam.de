// Fortnite Battle Royale stats of the owner, from Fortnite-API (fortnite-api.com, secret
// FORTNITE_API_KEY). The account's stats must be public in Fortnite (Settings → Account and
// Privacy), otherwise the API answers 403.
//
// D1 budget: the cron run asks the API at most once an hour and keeps everything the pages show –
// lifetime, season, modes, input devices and the last 30 days – ready-made in ONE row
// (fortnite, id = 1). The start page box and /fortnite read only that row, so a page view costs a
// single row read. fortnite_days keeps the lifetime totals once per (Berlin) day for the history
// and is read by the cron run only, about 31 rows when the stats changed.
//
// Recent matches: the API has no match list, so they are worked out from the difference between
// two refreshes, per mode. While Fortnite shows up in the owner's Discord status (presence.js) –
// and for 20 minutes after – the cron run refreshes every 5 minutes instead of hourly, so mostly
// one match lands between two refreshes and its kills, time and placement are exact. Several
// matches of a mode between two refreshes become one grouped entry. Costs one more row read (the
// presence row) per cron run while the stats aren't due anyway.
// The same 5-minute checks can be switched on by hand (owner only, a switch on /fortnite) for
// playing without the Discord status, e.g. on a console: the column live holds the time of the
// owner's last activity on the site, and the checks stop 2 hours after it (0 = off).
// The column runs switches the Infinite run tracking (trackRuns) on and off (/admin).

import { localOffset } from "./music.js";
import { getGames } from "./presence.js";

const BASE = "https://fortnite-api.com";
const API = `${BASE}/v2/stats/br/v2`;
const NAME_RETRY_MS = 6 * 60 * 60 * 1000; // a season name not found yet: look again after 6 h
const REFRESH_MS = 55 * 60 * 1000; // a few minutes short of an hour, so the 5-minute cron hits it
const RETRY_MS = 15 * 60 * 1000; // after a failed call
const FAST_MS = 4 * 60 * 1000; // while playing: every cron run (5 minutes)
const AFTER_PLAY_MS = 20 * 60 * 1000; // the last match's stats can come in a few minutes late
const LIVE_IDLE_MS = 2 * 60 * 60 * 1000; // switch on by hand: off after 2 h without owner activity
const LIVE_TOUCH_MS = 10 * 60 * 1000; // owner activity is written at most every 10 min per instance
const RECENT_KEEP = 30;
// Placement thresholds per mode, best first (the API counts e.g. top3/top6 for squads only).
const TOPS = { solo: [10, 25], duo: [5, 12], squad: [3, 6], ltm: [] };
const HISTORY_DAYS = 30;
const MODES = ["solo", "duo", "squad", "ltm"];
const INPUTS = ["keyboardMouse", "gamepad", "touch"];

const SETUP = [
  "CREATE TABLE IF NOT EXISTS fortnite (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL, updated INTEGER NOT NULL, checked INTEGER NOT NULL, live INTEGER NOT NULL DEFAULT 0, runs INTEGER NOT NULL DEFAULT 1)",
  "CREATE TABLE IF NOT EXISTS fortnite_days (day INTEGER PRIMARY KEY, matches INTEGER NOT NULL, wins INTEGER NOT NULL, kills INTEGER NOT NULL, deaths INTEGER NOT NULL, minutes INTEGER NOT NULL)",
];
const READ = "SELECT data, updated, checked, live, runs FROM fortnite WHERE id = 1";
// Tables from before the switches get the columns on first use (withTables).
const ADD_COLUMNS = [
  "ALTER TABLE fortnite ADD COLUMN live INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE fortnite ADD COLUMN runs INTEGER NOT NULL DEFAULT 1",
];
const SET_RUNS = "UPDATE fortnite SET runs = ?1 WHERE id = 1";
const SET_LIVE = "UPDATE fortnite SET live = ?1 WHERE id = 1";
const TOUCH_LIVE = "UPDATE fortnite SET live = ?1 WHERE id = 1 AND live > ?2";
const READ_LIVE = "SELECT live FROM fortnite WHERE id = 1";
const WRITE = "INSERT INTO fortnite (id, data, updated, checked) VALUES (1, ?1, ?2, ?3) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated = excluded.updated, checked = excluded.checked";
const CHECKED = "UPDATE fortnite SET checked = ?1 WHERE id = 1";
const WRITE_DAY = "INSERT INTO fortnite_days (day, matches, wins, kills, deaths, minutes) VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(day) DO UPDATE SET matches = excluded.matches, wins = excluded.wins, kills = excluded.kills, deaths = excluded.deaths, minutes = excluded.minutes";
// One day more than shown: the day before the first bar is needed for its difference.
const READ_DAYS = "SELECT day, matches, wins, kills, deaths, minutes FROM fortnite_days WHERE day >= ?1 ORDER BY day";

// Local (Berlin) day number, days since 1970 – the same days as on /music.
const localDay = (ms) => Math.floor((ms + localOffset(ms)) / 86_400_000);

async function withTables(db, query) {
  try {
    return await query();
  } catch (err) {
    if (/no such table/i.test(err.message)) {
      for (const sql of SETUP) await db.exec(sql);
    } else if (/no such column/i.test(err.message)) {
      // One may be there already (or another instance just added it).
      for (const sql of ADD_COLUMNS) await db.exec(sql).catch(() => {});
    } else {
      throw err;
    }
    return query();
  }
}

// ---------- 5-minute checks switched on by hand ----------
const liveUntil = (live, now) => (live > 0 && now - live < LIVE_IDLE_MS ? live + LIVE_IDLE_MS : null);
let lastTouch = 0;

// The switch on /fortnite: { on: true/false } switches, { touch: true } counts as activity, {} only
// asks. Returns { on, until, playing } (until: when the switched-on checks stop without further
// activity; playing: Fortnite is in the Discord status or stopped less than 20 min ago – then the
// checks run anyway, and the switch shows it).
export async function fortniteLive(env, { on, touch = false } = {}, now = Date.now()) {
  const db = env.DB;
  if (typeof on === "boolean") await withTables(db, () => db.prepare(SET_LIVE).bind(on ? now : 0).run());
  else if (touch) await withTables(db, () => db.prepare(TOUCH_LIVE).bind(now, now - LIVE_IDLE_MS).run());
  if (on || touch) lastTouch = now;
  const row = await withTables(db, () => db.prepare(READ_LIVE).first());
  const until = liveUntil(row?.live ?? 0, now);
  return { on: Boolean(until), until, playing: await playingFortnite(env, now).catch(() => false) };
}

// The switch on /admin: Infinite run tracking on or off. While off, new matches neither add to
// the current run nor end it; the stored runs stay.
export async function setFortniteRuns(env, on) {
  await withTables(env.DB, () => env.DB.prepare(SET_RUNS).bind(on ? 1 : 0).run());
}

// A page the owner opened: keeps switched-on checks going (one write at most every 10 minutes per
// worker instance; nothing changes while they are off or already ran out).
export async function touchFortniteLive(env, now = Date.now()) {
  if (!env.DB || now - lastTouch < LIVE_TOUCH_MS) return;
  lastTouch = now;
  await withTables(env.DB, () => env.DB.prepare(TOUCH_LIVE).bind(now, now - LIVE_IDLE_MS).run())
    .catch((err) => console.warn(`Fortnite live: ${err.message}`));
}

const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);

// Only the numbers the pages show, from one block of the API answer (overall, solo, …).
function pick(block) {
  if (!block) return null;
  const matches = num(block.matches);
  if (!matches) return null;
  return {
    matches,
    wins: num(block.wins),
    kills: num(block.kills),
    deaths: num(block.deaths),
    minutes: num(block.minutesPlayed),
    outlived: num(block.playersOutlived),
    ...Object.fromEntries([3, 5, 6, 10, 12, 25].filter((n) => block[`top${n}`] != null).map((n) => [`top${n}`, num(block[`top${n}`])])),
    last: Date.parse(block.lastModified) || null,
  };
}

// overall + one entry per mode played, from stats.all (or another input device's block).
function pickWindow(stats) {
  const all = stats?.all;
  const overall = pick(all?.overall);
  if (!overall) return null;
  const modes = {};
  for (const mode of MODES) {
    const m = pick(all?.[mode]);
    if (m) modes[mode] = m;
  }
  // Matches and wins per input device (keyboard & mouse, controller, touch).
  const inputs = {};
  for (const input of INPUTS) {
    const o = pick(stats?.[input]?.overall);
    if (o) inputs[input] = { matches: o.matches, wins: o.wins, kills: o.kills };
  }
  return { overall, modes, inputs, lastModified: Date.parse(all?.overall?.lastModified) || null };
}

// Infinite runs: Victory Royales in a row (since December 2026 a win drops the player into the next
// running match – a "run"). The API knows nothing about them, so they are counted from the recent
// matches: a win adds to the current run, any other result ends it; pauses (even for days) don't.
// A grouped entry with only wins adds all of them; one with wins and other results ends the run
// (the order inside is unknown). All modes count – Infinite Royale First Person (and trios) show up
// as ltm; rounds outside Infinite are left out by pausing the tracking on /admin.
// State: { current, startedAt, best, bestAt, since }.
function trackRuns(state, entries) {
  let { current = 0, startedAt = null, best = 0, bestAt = null, since = null } = state ?? {};
  for (const e of [...entries].sort((a, b) => a.at - b.at)) {
    since ??= e.at;
    if (e.wins > 0 && e.wins === e.matches) {
      if (!current) startedAt = e.at;
      current += e.wins;
      if (current > best) {
        best = current;
        bestAt = e.at;
      }
    } else {
      current = 0;
      startedAt = null;
    }
  }
  return { current, startedAt, best, bestAt, since };
}

// The matches since the previous refresh, one entry per mode: { at, mode, matches, wins, kills,
// minutes, outlived, top?, input? }. top (single matches only) is 1 for a win or the best
// placement threshold reached (3 = top 3). input is set when only one input device was used.
function newMatches(prev, next, now) {
  if (!prev?.modes || !next?.modes) return [];
  const diff = (a, b, key) => num(a?.[key]) - num(b?.[key]);
  const entries = [];
  for (const mode of MODES) {
    const n = next.modes[mode];
    const p = prev.modes[mode];
    const matches = diff(n, p, "matches");
    if (!n || matches <= 0) continue;
    const entry = {
      at: n.last || now,
      mode,
      matches,
      wins: diff(n, p, "wins"),
      kills: diff(n, p, "kills"),
      minutes: diff(n, p, "minutes"),
      outlived: diff(n, p, "outlived"),
    };
    if (matches === 1) {
      const top = entry.wins > 0 ? 1 : TOPS[mode].find((t) => diff(n, p, `top${t}`) > 0);
      if (top) entry.top = top;
    }
    entries.push(entry);
  }
  const inputs = Object.keys(next.inputs ?? {}).filter((i) => diff(next.inputs[i], prev.inputs?.[i], "matches") > 0);
  if (inputs.length === 1) for (const e of entries) e.input = inputs[0];
  return entries.sort((a, b) => b.at - a.at);
}

// Whether Fortnite is being played right now (Discord status) or stopped less than 20 min ago.
async function playingFortnite(env, now) {
  const games = await getGames(env).catch(() => null);
  if (games?.games?.some((g) => /fortnite/i.test(g.name))) return true;
  return /fortnite/i.test(games?.last?.name ?? "") && now - (games.last.endedAt ?? 0) < AFTER_PLAY_MS;
}

// Season archive: the last stored season is kept as { id, name, started, ended, overall, modes, inputs } in
// data.archive, newest first, as soon as a new season begins – seen either from the game version
// (/v2/aes: "Release-44.00" → season 44; a new major version is a new season) or from the season
// stats starting over (fewer matches than stored). The name ("Ch.8 Season 1") comes from the newest
// cosmetics, which say which chapter and season introduced them; it is looked up once per season.
// A season without a single match is never stored, so nothing is archived for it; the next season
// played is still found by its new version number. started (data.seasonSince) is when the season
// was first seen, so a skipped season in between doesn't count towards the next one's days
// (fortnite-years.js); null for seasons that began before it was recorded.
const slug = (name) => String(name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
function seasonEnded(prev, next) {
  return Boolean(prev?.overall && next?.overall && next.overall.matches < prev.overall.matches);
}
function archiveEntry(season, name, ended, archive, started = null) {
  const date = new Date(ended + localOffset(ended)).toISOString().slice(0, 10);
  const taken = new Set(archive.map((a) => a.name));
  const label = name && !taken.has(name) ? name : `Season until ${date}`;
  let id = slug(label) || `season-${date}`;
  while (archive.some((a) => a.id === id)) id += "-2";
  return { id, name: label, ...(started ? { started } : {}), ended, overall: season.overall, modes: season.modes, inputs: season.inputs };
}

const apiGet = (env, path) => fetch(`${BASE}${path}`, {
  headers: { authorization: env.FORTNITE_API_KEY, "user-agent": "mikubeam.de" },
  redirect: "manual",
  signal: AbortSignal.timeout(8000),
}).then((res) => {
  if (res.ok) return res.json();
  res.body?.cancel?.().catch(() => {});
  return null;
});

// The season number from the game version, or null when the call fails.
async function seasonKeyNow(env) {
  const body = await apiGet(env, "/v2/aes").catch(() => null);
  const major = Number(/Release-(\d+)\./.exec(body?.data?.build ?? "")?.[1]);
  return major > 0 ? major : null;
}

// "Ch.8 Season 1" for season 44, from the cosmetics added in the latest update (about 200 KB,
// fetched once per season), or null.
async function seasonNameOf(env, key) {
  const body = await apiGet(env, "/v2/cosmetics/new").catch(() => null);
  const items = Object.values(body?.data?.items ?? {}).flat().filter(Boolean);
  const intro = items.map((i) => i.introduction).find((i) => Number(i?.backendValue) === key && /^[\w.-]{1,16}$/.test(String(i.chapter ?? "")) && /^[\w.-]{1,16}$/.test(String(i.season ?? "")));
  return intro ? `Ch.${intro.chapter} Season ${intro.season}` : null;
}

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function callApi(env, name, accountType, timeWindow) {
  const url = `${API}?${new URLSearchParams({ name, accountType, timeWindow })}`;
  const res = await fetch(url, {
    headers: { authorization: env.FORTNITE_API_KEY, "user-agent": "mikubeam.de" },
    redirect: "manual",
    signal: AbortSignal.timeout(8000),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || body?.status !== 200) {
    throw new ApiError(res.status, `${res.status} ${body?.error ?? res.statusText}`);
  }
  return body.data;
}

// The last HISTORY_DAYS days as differences between the daily totals: [{ day, matches, wins,
// kills, minutes }]. A day without a stored total (worker didn't run, stats private) counts towards
// the next day that has one. Days before the history started are left out.
function dailyHistory(rows, today) {
  const byDay = new Map(rows.map((r) => [r.day, r]));
  const out = [];
  let prev = null;
  for (let d = today - HISTORY_DAYS; d <= today; d++) {
    const row = byDay.get(d);
    if (d > today - HISTORY_DAYS && (row || prev)) {
      const diff = row && prev
        ? { matches: row.matches - prev.matches, wins: row.wins - prev.wins, kills: row.kills - prev.kills, minutes: row.minutes - prev.minutes }
        : { matches: 0, wins: 0, kills: 0, minutes: 0 };
      // A season reset or wiped stats would give negative numbers; show nothing for that day.
      out.push({ day: d, ...Object.fromEntries(Object.entries(diff).map(([k, v]) => [k, Math.max(0, v)])) });
    }
    if (row) prev = row;
  }
  return out;
}

// Cron: refreshes the stored stats when they are an hour old. Does nothing without the secret or
// the config entry. Errors are logged; the page keeps showing the last good stats.
// force: "Refresh now" on /admin – skips the hourly limit.
export async function refreshFortnite(config, env, now = Date.now(), { force = false } = {}) {
  const account = config.fortnite;
  if (!account?.name || !env.FORTNITE_API_KEY || !env.DB) return;
  const db = env.DB;
  const row = await withTables(db, () => db.prepare(READ).first());
  const since = row ? now - row.checked : Infinity;
  const due = since >= (row?.updated === row?.checked ? REFRESH_MS : RETRY_MS);
  // Every 5 minutes while playing: switched on by hand (no extra read) or seen in the Discord status.
  const fast = () => liveUntil(row?.live ?? 0, now) || playingFortnite(env, now);
  if (!force && !due && !(row?.updated === row?.checked && since >= FAST_MS && (await fast()))) return;

  const old = row ? JSON.parse(row.data) : null;
  const ask = (w) => callApi(env, account.name, account.accountType || "epic", w);
  // The season call answers 404 "didnt play any match yet" until the first match of a new season
  // (December 2026: for most accounts) – that only means no season stats, not a failed refresh.
  const noMatches = (err) => err.status === 404 && /match/i.test(err.message);
  const seasonCall = ask("season").catch((err) => {
    if (noMatches(err)) return null;
    console.warn(`Fortnite season stats: ${err.message}`);
    return undefined; // keep the stored season
  });
  let lifetime, season, seasonKey;
  try {
    [lifetime, season, seasonKey] = await Promise.all([ask("lifetime"), seasonCall, seasonKeyNow(env)]);
  } catch (err) {
    console.warn(`Fortnite stats: ${err.message}`);
    // Remember the failure (e.g. stats set to private) and try again in 15 minutes.
    // 404 means either "account does not exist" or "profile didnt play any match yet".
    const error = err.status === 403 ? "private"
      : err.status === 404 ? (noMatches(err) ? "no matches" : "not found")
        : "unavailable";
    const data = { ...(old ?? {}), error };
    await withTables(db, () => db.prepare(WRITE).bind(JSON.stringify(data), row?.updated ?? 0, now).run());
    return;
  }

  // An answer without lifetime stats, or with fewer matches than stored (a stale copy), would be
  // stored as the new baseline – the matches until the next good answer then vanish from "Recent
  // matches" (seen 11.12.2026: a duo match was counted, but never listed). Keep the stored stats then.
  let life = pickWindow(lifetime?.stats);
  const kept = old?.lifetime ?? null;
  if (kept && (!life?.modes || life.overall.matches < kept.overall.matches)) {
    console.warn(`Fortnite stats: ${life ? `stale answer (${life.overall.matches} < ${kept.overall.matches} matches)` : "answer without lifetime stats"} – kept the stored ones`);
    life = kept;
  }
  const today = localDay(now);
  let history = old?.history ?? [];
  let historySince = old?.since ?? null;
  // Store today's lifetime totals and rebuild the history, but only when something changed –
  // most hours nothing does, and then the history isn't read again.
  const changed = JSON.stringify(life?.overall) !== JSON.stringify(old?.lifetime?.overall) || old?.historyDay !== today;
  if (life && changed) {
    const o = life.overall;
    await withTables(db, () => db.prepare(WRITE_DAY).bind(today, o.matches, o.wins, o.kills, o.deaths, o.minutes).run());
    const { results } = await db.prepare(READ_DAYS).bind(today - HISTORY_DAYS).all();
    history = dailyHistory(results, today);
    historySince ??= today;
  }

  // Season: a failed call keeps the stored one; "no matches" keeps it as the candidate for the
  // archive (pendingSeason) until the new season's first stats show whether it really ended.
  let currentSeason = season === undefined ? old?.season ?? null : pickWindow(season?.stats);
  let pendingSeason = old?.pendingSeason ?? null;
  let archive = old?.archive ?? [];
  let lastArchived = old?.lastArchived ?? null;
  const previous = old?.season ?? pendingSeason;
  // Without a name found, an archived season is called by its number ("Season 44").
  const numberName = old?.seasonKey ? `Season ${old.seasonKey}` : null;
  const previousName = (old?.season ? old?.seasonName : old?.pendingName ?? old?.seasonName) ?? numberName;
  let seasonSince = old?.seasonSince ?? null;
  const keep = (s, name) => {
    const entry = archiveEntry(s, name, now, archive, seasonSince);
    seasonSince = now;
    archive = [entry, ...archive];
    lastArchived = { matches: s.overall.matches, kills: s.overall.kills };
    console.log(`Fortnite: archived season "${entry.name}"`);
  };
  // A new game version (season number) ends the stored season right away.
  const newVersion = Boolean(seasonKey && old?.seasonKey && seasonKey !== old.seasonKey);
  if (newVersion && previous) {
    keep(previous, previousName);
    pendingSeason = null;
  }
  if (newVersion) seasonSince = now;
  // Stats that still show the season just archived (the API switching a bit later) don't count.
  const stale = (s) => s && lastArchived && s.overall.matches === lastArchived.matches && s.overall.kills === lastArchived.kills;
  if (stale(currentSeason)) currentSeason = null;
  if (season !== undefined && !(newVersion && previous)) {
    if (!currentSeason) {
      pendingSeason = previous;
    } else {
      if (seasonEnded(previous, currentSeason)) keep(previous, previousName);
      pendingSeason = null;
    }
  }
  // The name of the season running now, looked up when the season number is new (or not found yet).
  const key = seasonKey ?? old?.seasonKey ?? null;
  let seasonName = old?.seasonKey === key ? old?.seasonName ?? null : null;
  let nameChecked = old?.seasonKey === key ? old?.nameChecked ?? 0 : 0;
  if (key && !seasonName && now - nameChecked >= NAME_RETRY_MS) {
    seasonName = await seasonNameOf(env, key);
    nameChecked = now;
  }

  const fresh = newMatches(old?.lifetime, life, now);
  const runsBefore = old?.infinite ?? trackRuns(null, old?.recent ?? []);
  const data = {
    name: String(lifetime?.account?.name || account.name || "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 64),
    // The API answers level 1 for every account (December 2026), so only a higher level is shown.
    level: num(lifetime?.battlePass?.level) > 1 ? num(lifetime.battlePass.level) : null,
    lifetime: life,
    season: currentSeason,
    seasonKey: key,
    seasonSince, // when the running season was first seen (a new version number or stats starting over)
    seasonName, // null until the name is found (looked up again after 6 h)
    nameChecked,
    pendingSeason,
    pendingName: pendingSeason ? previousName ?? null : null,
    archive,
    lastArchived,
    history,
    historyDay: life && changed ? today : old?.historyDay ?? null,
    since: historySince,
    recent: [...fresh, ...(old?.recent ?? [])].slice(0, RECENT_KEEP),
    // First time: worked out from the matches still in the recent list. Switched off (/admin): kept.
    infinite: row?.runs === 0 ? runsBefore : trackRuns(runsBefore, fresh),
    error: null,
  };
  await db.prepare(WRITE).bind(JSON.stringify(data), now, now).run();
}

// For the start page box and /fortnite: the stored stats plus when they were fetched, or null.
export async function getFortnite(config, env) {
  if (!config.fortnite?.name || !env.DB) return null;
  const row = await withTables(env.DB, () => env.DB.prepare(READ).first()).catch((err) => {
    console.warn(`Fortnite read: ${err.message}`);
    return null;
  });
  if (!row) return null;
  return { ...JSON.parse(row.data), updated: row.updated, liveUntil: liveUntil(row.live ?? 0, Date.now()), runsOn: row.runs !== 0 };
}
