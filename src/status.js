// The owner's status overview (/admin/status): what the cron jobs, the desktop program and the
// scrobblers last did, read from what the worker already stores (flags, presence, fortnite, …).
// Only the logged-in owner opens it, so it may read a few thousand rows (one D1 batch); visitors
// never cost anything here.

import { getMusic } from "./music.js";
import { getFortnite } from "./fortnite.js";
import { PRIORITIES as LEADER_PRIORITIES, summarize as summarizeDiscordLeader } from "./discord-leader.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// discord-presence sends every minute; presence.js treats 3 minutes without an update as stale.
const PRESENCE_STALE_MS = 3 * 60 * 1000;

// Secrets the site uses, with what they are for (only whether they are set is shown).
const SECRETS = [
  ["SCROBBLE_TOKEN", "Scrobbler-Apps (nur Scrobbling)"],
  ["MUSIC_ADMIN_TOKEN", "Hörverlauf-Skripte & Backup (trennt /1/admin/* vom Scrobble-Token)"],
  ["PRESENCE_TOKEN", "discord-presence, pc-presence, phone-presence"],
  ["LOBBYBOT_TOKEN", "Fortnite-Lobby-Bot WebSocket"],
  ["DISCORD_WEBHOOK_URL", "Wächter, Rückblicke, Passkey-Reset"],
  ["AUTH_SETUP_TOKEN", "Login-Notfallzugang"],
  ["YOUTUBE_API_KEY", "Cover-Suche über YouTube"],
  ["TWITCH_CLIENT_ID", "LIVE-Button"],
  ["TWITCH_CLIENT_SECRET", "LIVE-Button"],
  ["GITHUB_TOKEN", "GitHub-Limit"],
  ["FORTNITE_API_KEY", "Fortnite-Statistik"],
];

// One query that fails mustn't hide the rest, so each runs on its own; all of them at once. A table
// that doesn't exist yet (that feature never ran) just counts as empty.
async function query(db, sql, ...args) {
  try {
    const result = await db.prepare(sql).bind(...args).all();
    return { rows: result.results, size: result.meta?.size_after ?? null };
  } catch (err) {
    return { rows: [], size: null, error: /no such table/i.test(err.message) ? null : err.message };
  }
}

// The status as plain data for admin.js statusPage().
export async function getStatus(env, config) {
  const db = env.DB;
  const now = Date.now();
  const [music, fortnite, totals, recent, flags, presence, leader, covers, auth] = await Promise.all([
    getMusic(env).catch(() => null),
    getFortnite(config, env),
    query(db, "SELECT COUNT(*) AS songs, COALESCE(SUM(plays), 0) AS plays, MIN(first) AS first FROM song_totals"),
    // The primary key starts with played, so these read only the listens of the last 7 days.
    query(db, "SELECT SUM(played > ?1) AS day, COUNT(*) AS week FROM listens WHERE played > ?2", now - DAY_MS, now - 7 * DAY_MS),
    query(db, "SELECT name, until FROM flags ORDER BY name"),
    query(db, "SELECT data, updated FROM presence WHERE id = 1"),
    query(db, "SELECT role, updated, active FROM discord_leader"),
    query(db, "SELECT COUNT(*) AS total, COALESCE(SUM(url IS NULL), 0) AS missing FROM covers"),
    query(db, "SELECT (SELECT COUNT(*) FROM auth_credentials) AS passkeys, (SELECT COUNT(*) FROM auth_sessions WHERE expires > ?1) AS sessions", now),
  ]);

  const flag = new Map(flags.rows.map((r) => [r.name, r.until]));
  const weeklyCheck = flags.rows.find((r) => r.name.startsWith("weekly-check:"));
  const presenceRow = presence.rows[0];
  const leaderState = summarizeDiscordLeader(leader.rows, now);
  const lastClient = leader.rows
    .filter((r) => LEADER_PRIORITIES[r?.role] && typeof r.updated === "number" && r.updated > 0)
    .sort((a, b) => b.updated - a.updated)[0] ?? null;
  let games = [];
  try {
    games = presenceRow && now - presenceRow.updated <= PRESENCE_STALE_MS ? JSON.parse(presenceRow.data).games?.map((g) => g.name) ?? [] : [];
  } catch {}
  const youtubeUntil = flag.get("youtube-quota") ?? 0;
  const version = env.CF_VERSION_METADATA;

  return {
    now,
    music: music && { playing: music.playing, at: music.playedAt, artist: music.artist, track: music.name },
    listens: {
      total: totals.rows[0]?.plays ?? null,
      songs: totals.rows[0]?.songs ?? null,
      since: totals.rows[0]?.first ?? null,
      day: recent.rows[0]?.day ?? 0,
      week: recent.rows[0]?.week ?? 0,
    },
    // scrobble-alert holds the time of the last listen when the warning went out; gone = all well.
    watchdog: { configured: Boolean(env.DISCORD_WEBHOOK_URL), alertSince: flag.get("scrobble-alert") ?? null },
    youtube: { configured: Boolean(env.YOUTUBE_API_KEY), blockedUntil: youtubeUntil > now ? youtubeUntil : null },
    presence: {
      configured: Boolean(env.PRESENCE_TOKEN),
      lastPing: presenceRow?.updated ?? null,
      online: Boolean(presenceRow && now - presenceRow.updated <= PRESENCE_STALE_MS),
      games,
      leader: leaderState.leader,
      activeClients: leaderState.active,
      lastClient: lastClient ? { role: lastClient.role, updated: lastClient.updated, active: Boolean(lastClient.active) } : null,
    },
    fortnite: config.fortnite?.name ? { updated: fortnite?.updated ?? null, error: fortnite?.error ?? null } : null,
    // weekly-recap: the local day number of the Monday of the last week sent; monthly-recap: YYYYMM.
    recaps: {
      weekly: flag.get("weekly-recap") ?? null,
      monthly: flag.get("monthly-recap") ?? null,
      toCheck: weeklyCheck && weeklyCheck.until >= 0 ? weeklyCheck.until : null,
    },
    covers: { total: covers.rows[0]?.total ?? null, missing: covers.rows[0]?.missing ?? null },
    // Set by GET /1/user/…/listens without max_ts: the start of a full backup (script or /admin export).
    backup: flag.get("backup-read") ?? null,
    auth: auth.rows[0] ?? null,
    secrets: SECRETS.map(([name, use]) => ({ name, use, set: Boolean(env[name]) })),
    dbBytes: [totals, recent, flags, covers].map((q) => q.size).find((s) => s != null) ?? null,
    version: version?.id ? { id: version.id, tag: version.tag || null, at: Date.parse(version.timestamp) || null } : null,
    errors: [totals, recent, flags, presence, leader, covers, auth].map((q) => q.error).filter(Boolean),
  };
}
