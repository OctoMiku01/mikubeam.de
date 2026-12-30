// Leader lease for Discord RPC and Bot Gateway sync:
//   1. "primary" (discord-presence on the main PC)
//   2. "pc"      (pc-presence fallback, only when local Discord IPC is reachable)
//   3. "phone"   (phone-presence fallback, OAuth2 headless sessions on Android)
//
// Each client posts a heartbeat every ~45 s (and releases immediately on pause/snooze/quit).
// Entries older than STALE_MS count as offline so the next priority takes over automatically.

const STALE_MS = 3 * 60 * 1000;
const MAX_BODY = 1024;
export const PRIORITIES = { primary: 1, pc: 2, phone: 3 };

const SETUP = "CREATE TABLE IF NOT EXISTS discord_leader (role TEXT PRIMARY KEY, updated INTEGER NOT NULL, active INTEGER NOT NULL)";
const UPSERT = "INSERT INTO discord_leader (role, updated, active) VALUES (?1, ?2, ?3) ON CONFLICT(role) DO UPDATE SET updated = excluded.updated, active = excluded.active";
const READ_ALL = "SELECT role, updated, active FROM discord_leader";

async function withTable(db, query) {
  try {
    return await query();
  } catch (err) {
    if (!/no such table/i.test(err.message)) throw err;
    await db.exec(SETUP);
    return query();
  }
}

export function summarize(rows, now, selfRole = null) {
  const active = [];
  for (const row of rows ?? []) {
    const prio = Object.hasOwn(PRIORITIES, row.role) ? PRIORITIES[row.role] : 0;
    if (!prio || !row.active) continue;
    const ageMs = Math.max(0, now - row.updated);
    if (ageMs > STALE_MS) continue;
    active.push({ role: row.role, priority: prio, ageMs });
  }
  active.sort((a, b) => a.priority - b.priority);
  const leader = active[0]?.role ?? null;
  return {
    leader,
    isLeader: selfRole != null && leader === selfRole,
    staleAfterMs: STALE_MS,
    active: active.map(({ role, ageMs }) => ({ role, ageMs })),
  };
}

// POST /api/discord-leader { role: "primary" | "pc" | "phone", active: boolean }
export async function updateDiscordLeader(request, env, fromDesktopProgram) {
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
  const role = typeof body?.role === "string" ? body.role.trim().toLowerCase() : "";
  if (!Object.hasOwn(PRIORITIES, role)) return new Response("Bad Request", { status: 400 });
  const active = body?.active === true ? 1 : 0;
  const now = Date.now();
  await withTable(env.DB, () => env.DB.prepare(UPSERT).bind(role, now, active).run());
  const { results } = await withTable(env.DB, () => env.DB.prepare(READ_ALL).all());
  return Response.json(summarize(results, now, role), { headers: { "cache-control": "no-store" } });
}

// GET /api/discord-leader (optional ?role=... to populate isLeader)
export async function getDiscordLeader(request, env, fromDesktopProgram) {
  if (!env.PRESENCE_TOKEN || !env.DB) return new Response("Not Found", { status: 404 });
  if (!(await fromDesktopProgram(request, env))) return new Response("Unauthorized", { status: 401 });
  const selfRole = (new URL(request.url).searchParams.get("role") || "").trim().toLowerCase() || null;
  const now = Date.now();
  const { results } = await withTable(env.DB, () => env.DB.prepare(READ_ALL).all());
  return Response.json(summarize(results, now, selfRole && Object.hasOwn(PRIORITIES, selfRole) ? selfRole : null), {
    headers: { "cache-control": "no-store" },
  });
}
