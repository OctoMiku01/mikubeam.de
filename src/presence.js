// "Playing" rows in the "right now" box: the games from the owner's Discord status. The desktop
// program discord-presence reads them through a Discord bot and sends them here
// (POST /api/presence, secret PRESENCE_TOKEN). They are kept in D1 so every Cloudflare location
// sees the same state. The program repeats them every minute; anything older counts as
// "not playing" (PC off, program closed or Discord gone). The last game that stopped is kept and
// shown as "Last played", like the last song.

const STALE_MS = 3 * 60 * 1000;
const MAX_BODY = 8 * 1024;
const MAX_GAMES = 3;
const STATUSES = new Set(["online", "idle", "dnd", "offline"]);
// Game icons may only come from Discord's image servers (served to visitors through /cover).
const ICON_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

const SETUP = "CREATE TABLE IF NOT EXISTS presence (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL, updated INTEGER NOT NULL)";
const WRITE = "INSERT INTO presence (id, data, updated) VALUES (1, ?1, ?2) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated = excluded.updated";
const READ = "SELECT data, updated FROM presence WHERE id = 1";

// Play time per game and day (UTC), for "Top games this week". Kept for 30 days.
const PLAYTIME_SETUP = "CREATE TABLE IF NOT EXISTS playtime (day TEXT NOT NULL, game TEXT NOT NULL, icon TEXT, ms INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, game))";
const ADD_PLAYTIME = "INSERT INTO playtime (day, game, icon, ms) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(day, game) DO UPDATE SET ms = ms + excluded.ms, icon = COALESCE(excluded.icon, icon)";
const PRUNE_PLAYTIME = "DELETE FROM playtime WHERE day < ?1";
const TOP_GAMES = "SELECT game, MAX(icon) AS icon, SUM(ms) AS ms FROM playtime WHERE day >= ?1 GROUP BY game HAVING SUM(ms) >= 60000 ORDER BY SUM(ms) DESC LIMIT ?2";
const KEEP_DAYS = 30;

const day = (ms) => new Date(ms).toISOString().slice(0, 10);

// Runs a query; on first use of a fresh database the tables are created and it is tried once more.
async function withTables(db, query) {
  try {
    return await query();
  } catch (err) {
    if (!/no such table/i.test(err.message)) throw err;
    await db.exec(SETUP);
    await db.exec(PLAYTIME_SETUP);
    return query();
  }
}

const run = (db, sql, ...args) => withTables(db, () => db.prepare(sql).bind(...args).first());

// The time since the previous update goes to the games played then. Updates come every minute;
// after a longer gap (PC off) the time in between isn't counted.
async function addPlaytime(db, prev, now) {
  if (!prev || isStale(prev.updated, now)) return;
  const games = JSON.parse(prev.data).games ?? [];
  const ms = now - prev.updated;
  if (!games.length || ms <= 0) return;
  const today = day(now);
  const statements = games.map((g) => db.prepare(ADD_PLAYTIME).bind(today, g.name, g.icon, ms));
  // Once a day (the first update of a new day) old days are removed.
  if (day(prev.updated) !== today) statements.push(db.prepare(PRUNE_PLAYTIME).bind(day(now - KEEP_DAYS * 86_400_000)));
  await withTables(db, () => db.batch(statements));
}

// Constant-time comparison of the bearer token (hashing first hides the length as well).
export async function sameSecret(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest("SHA-256", enc.encode(s))));
  return crypto.subtle.timingSafeEqual(x, y);
}

const text = (value, max = 128) => {
  const s = String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return s ? s.slice(0, max) : null;
};

export function iconUrl(value) {
  try {
    const raw = String(value ?? "");
    if (/%2e|%2f|%5c/i.test(raw)) return null;
    const u = new URL(raw);
    if (u.protocol !== "https:" || u.port !== "" || u.username || u.password) return null;
    if (!ICON_HOSTS.has(u.hostname) || !/^\/(?:app-icons|app-assets)\//.test(u.pathname)) return null;
    if (u.search && !/^\?size=\d{2,4}$/.test(u.search)) return null;
    return u.href;
  } catch {
    return null;
  }
}

// Keeps only the fields the page shows, in the expected types and lengths.
function clean(body) {
  const status = STATUSES.has(body?.status) ? body.status : "offline";
  const games = (Array.isArray(body?.games) ? body.games : [])
    .map((g) => {
      const start = Number(g?.start);
      return {
        name: text(g?.name),
        details: text(g?.details),
        state: text(g?.state),
        // Start times in the future or before 2015 (Discord's launch) are nonsense.
        start: Number.isFinite(start) && start > 1.42e12 && start <= Date.now() + 60_000 ? start : null,
        icon: iconUrl(g?.icon),
      };
    })
    .filter((g) => g.name)
    .slice(0, MAX_GAMES);
  return { status, games: status === "offline" ? [] : games };
}

// Whether the request carries the desktop program's token (Authorization: Bearer <PRESENCE_TOKEN>).
export async function fromDesktopProgram(request, env) {
  if (!env.PRESENCE_TOKEN) return false;
  const auth = request.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  return Boolean(token) && sameSecret(token, env.PRESENCE_TOKEN);
}

// POST /api/presence from the desktop program.
export async function savePresence(request, env) {
  if (!env.PRESENCE_TOKEN || !env.DB) return new Response("Not Found", { status: 404 });
  if (!(await fromDesktopProgram(request, env))) return new Response("Unauthorized", { status: 401 });
  if (Number(request.headers.get("content-length") || 0) > MAX_BODY) return new Response("Payload Too Large", { status: 413 });
  const raw = await request.text();
  if (raw.length > MAX_BODY) return new Response("Payload Too Large", { status: 413 });
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return new Response("Bad Request", { status: 400 });
  }
  const now = Date.now();
  const data = clean(body);
  // Remember the last game that stopped, for "Last played · 2 h ago" once nothing is played.
  const prev = await run(env.DB, READ);
  data.last = prev ? lastPlayed(JSON.parse(prev.data), prev.updated, now) : null;
  const ended = prev ? endedGame(JSON.parse(prev.data), prev.updated, data.games, now) : null;
  if (ended) data.last = ended;
  await Promise.all([
    run(env.DB, WRITE, JSON.stringify(data), now),
    addPlaytime(env.DB, prev, now).catch((err) => console.warn(`Play time: ${err.message}`)),
  ]);
  return new Response(null, { status: 204 });
}

// The most played games of the last 7 days (today and the 6 days before): [{ name, icon, ms }].
export async function getTopGames(env, limit) {
  if (!env.PRESENCE_TOKEN || !env.DB || !limit) return null;
  const since = day(Date.now() - 6 * 86_400_000);
  const { results } = await withTables(env.DB, () => env.DB.prepare(TOP_GAMES).bind(since, limit).all());
  return results.map((r) => ({ name: r.game, icon: r.icon, ms: r.ms }));
}

const isStale = (updated, now) => now - updated > STALE_MS;
// Only what "Last played" shows: what the game was, not where in it (state) or since when.
const asLast = (game, endedAt) => ({ name: game.name, details: game.details, icon: game.icon, endedAt });

// The stored "last played" game. Games of an update that went stale ended when it was sent.
function lastPlayed(data, updated, now) {
  if (isStale(updated, now) && data.games?.length) return asLast(data.games[0], updated);
  return data.last ?? null;
}

// A game from the previous update that isn't played any more, or null.
function endedGame(data, updated, games, now) {
  const playing = new Set(games.map((g) => g.name));
  const gone = (data.games ?? []).find((g) => !playing.has(g.name));
  return gone ? asLast(gone, isStale(updated, now) ? updated : now) : null;
}

// { games: [...] (being played right now), last: {...} | null (the last game that stopped) }
export async function getGames(env) {
  if (!env.PRESENCE_TOKEN || !env.DB) return null;
  const row = await run(env.DB, READ);
  if (!row) return { games: [], last: null };
  const data = JSON.parse(row.data);
  const now = Date.now();
  return {
    games: isStale(row.updated, now) ? [] : data.games ?? [],
    last: lastPlayed(data, row.updated, now),
  };
}
