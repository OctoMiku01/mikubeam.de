// Scrobble watchdog: the owner's scrobbler apps (Pano Scrobbler on Android, Web Scrobbler in the
// browser) send every played song here (music.js, table listens). If they stop – app logged out,
// token changed – nobody notices, and the missing songs can't be added later. So the cron trigger
// (every 5 minutes) calls checkScrobbles(): when the latest listen is older than ALERT_AFTER_MS
// (48 hours), one message goes to a Discord channel; once songs come in again, one all-clear.
// The alert is sent once per gap: table flags keeps "scrobble-alert" with until = the played time
// of the latest listen it was sent for. A failed webhook call isn't remembered, so a later run
// tries again. A normal run costs one small D1 batch and no fetch.
//
// Secret DISCORD_WEBHOOK_URL (without it the watchdog does nothing): Discord server → channel
// settings → Integrations → Webhooks → New Webhook → Copy Webhook URL; then
// `npx wrangler secret put DISCORD_WEBHOOK_URL` or Cloudflare dashboard → Workers → mikubeam-de →
// Settings → Variables and Secrets. Only https://discord.com/api/webhooks/… (or discordapp.com) is used.

const ALERT_AFTER_MS = 48 * 3_600_000;
const FLAG = "scrobble-alert";
const WEBHOOK_TIMEOUT_MS = 10_000;

const SETUP_FLAGS = "CREATE TABLE IF NOT EXISTS flags (name TEXT PRIMARY KEY, until INTEGER NOT NULL)";
const LATEST = "SELECT MAX(played) AS played FROM listens";
const READ_FLAG = "SELECT until FROM flags WHERE name = ?1";
const WRITE_FLAG = "INSERT INTO flags (name, until) VALUES (?1, ?2) ON CONFLICT(name) DO UPDATE SET until = excluded.until";
const CLEAR_FLAG = "DELETE FROM flags WHERE name = ?1";

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// Local time (Europe/Berlin), same rule as localOffset() in music.js: UTC +1 h, +2 h from April to
// September (an hour off in the last week of March and October doesn't matter here).
const localOffset = (ms) => {
  const month = new Date(ms).getUTCMonth() + 1;
  return (month >= 4 && month <= 9 ? 2 : 1) * 3_600_000;
};

// "Mon 30 Nov, 18:45" in Berlin time.
const localTime = (ms) => {
  const d = new Date(ms + localOffset(ms));
  const pad = (n) => String(n).padStart(2, "0");
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
};

// The webhook URL from the secret, or null when it is missing or not a Discord webhook. Also used
// by the weekly recap (weekly.js).
export function webhookUrl(env) {
  try {
    const url = new URL(env.DISCORD_WEBHOOK_URL ?? "");
    const host = url.hostname === "discord.com" || url.hostname === "discordapp.com";
    return url.protocol === "https:" && url.port === "" && !url.username && !url.password && host && /^\/api\/webhooks\/\d+\/[\w-]+$/.test(url.pathname) ? url.href : null;
  } catch {
    return null;
  }
}

// Latest listen and the alert flag in one batch: [played or null, alerted played or null], or null
// while there is no listens table yet. The flags table is created on first use.
async function readState(db) {
  for (let attempt = 0; ; attempt++) {
    try {
      const [latest, flag] = await db.batch([db.prepare(LATEST), db.prepare(READ_FLAG).bind(FLAG)]);
      return [latest.results[0]?.played ?? null, flag.results[0]?.until ?? null];
    } catch (err) {
      if (/no such table:\s*(?:main\.)?listens\b/i.test(err.message)) return null;
      if (!/no such table/i.test(err.message) || attempt) throw err;
      await db.prepare(SETUP_FLAGS).run();
    }
  }
}

// Sends a message (text, or an object with content / embeds) and returns whether Discord took it
// (2xx). Mentions are switched off, so a song title like "@everyone" can't ping anybody.
export async function postToDiscord(url, message, label = "Scrobble watchdog") {
  const body = typeof message === "string" ? { content: message } : message;
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, username: "mikubeam.de", allowed_mentions: { parse: [] } }),
    redirect: "manual",
    signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
  });
  res.body?.cancel?.().catch(() => {});
  if (!res.ok) console.warn(`${label}: Discord answered ${res.status}`);
  return res.ok;
}
const post = (url, content) => postToDiscord(url, content);

// Called by the cron trigger. Never throws; problems end up in Workers Logs.
export async function checkScrobbles(env, now = Date.now()) {
  const url = webhookUrl(env);
  if (!url || !env.DB) return;
  const db = env.DB;
  try {
    const state = await readState(db);
    if (!state || state[0] == null) return;
    const [latest, alerted] = state;
    if (now - latest > ALERT_AFTER_MS) {
      // Still silent: alert once per gap (again only if older songs were added in between).
      if (alerted === latest) return;
      const days = Math.floor((now - latest) / 86_400_000);
      const text = `⚠️ No scrobbles since ${localTime(latest)} (${days} day${days === 1 ? "" : "s"}). Check Pano Scrobbler / Web Scrobbler: logged in, token right?`;
      if (await post(url, text)) await db.prepare(WRITE_FLAG).bind(FLAG, latest).run();
    } else if (alerted != null) {
      if (await post(url, `✅ Scrobbles are coming in again (last: ${localTime(latest)}).`)) {
        await db.prepare(CLEAR_FLAG).bind(FLAG).run();
      }
    }
  } catch (err) {
    console.warn(`Scrobble watchdog: ${err.message}`);
  }
}
