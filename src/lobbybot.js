// EXPERIMENT – Fortnite lobby bot, controlled from /admin/lobbybot.
//
// The bot itself is a separate program (repo fortnite-lobbybot, fnbr.js) on the owner's second PC.
// It keeps one WebSocket to /api/lobbybot (Bearer LOBBYBOT_TOKEN), which ends in the Durable Object
// below: the object keeps the bot's last status, the settings and a short log, and passes the
// owner's commands from the admin page on to the bot. Hibernation keeps an idle connection free;
// the bot's keep-alive "ping" is answered without waking the object.
//
// Everything of the experiment lives in this file. To remove it: the export and the /api/lobbybot
// route in worker.js, the two /admin/lobbybot blocks and the link in auth.js / admin.js, the
// durable_objects binding in wrangler.jsonc (plus a migration with "deleted_classes": ["LobbyBot"])
// and the secret LOBBYBOT_TOKEN.

import { DurableObject } from "cloudflare:workers";
import { back, page } from "./admin.js";
import { getSettings, visitorFilter } from "./auth.js";
import { getMusic } from "./music.js";
import { sameSecret } from "./presence.js";

// Settings the owner changes on the page; sent to the bot on connect and on every change.
const SETTINGS = {
  // Fortnite only finds a match while the bot sits out (it can't take part in the search). "always"
  // sits out all the time; "onReady" only while someone else is ready or in a match (plus a minute) – sitting out puts a
  // white effect over the bot's outfit.
  sitOut: { values: ["onReady", "always"], fallback: "onReady" },
  // Silent mode: the bot writes nothing in the chat (replies, greeting, showcase announcements);
  // commands still work.
  silent: { values: [true, false], fallback: false },
  // Copy the owner's outfit, backpack and pickaxe whenever they change.
  copyOutfit: { values: [true, false], fallback: false },
  // Play the owner's (or an admin's) emotes along.
  emoteSync: { values: [true, false], fallback: false },
  // Show the song playing right now as the bot's Fortnite status (asked for every 30 s by the bot).
  songStatus: { values: [true, false], fallback: false },
  // Who may use the chat commands (!skin, !emote, …); admin commands (!kick, …) always need admin.
  commands: { values: ["owner", "admins", "party", "off"], fallback: "owner" },
  // Whose friend requests are accepted automatically.
  friends: { values: ["owner", "admins", "all"], fallback: "owner" },
  // Whose party invites and join requests are accepted.
  invites: { values: ["owner", "admins", "friends"], fallback: "owner" },
};
export const COSMETIC_ID = /^[A-Za-z0-9_][A-Za-z0-9_.-]{1,99}$/;
const validCosmeticId = (v) => typeof v === "string" && COSMETIC_ID.test(v) && !v.includes("..");
const validName = (n) => n.length >= 2 && n.length <= 40 && !/[\u0000-\u001f\u007f]/.test(n);
const cleanStr = (v, max = 80) => String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
const MAX_ADMINS = 25;
const MAX_ADMIN_BODY = 16 * 1024;
const SONG_MIN_GAP_MS = 10_000;
const DEBUG_MIN_GAP_MS = 5_000;
const LOOKUP_WINDOW_MS = 60_000;
const LOOKUP_MAX_PER_MIN = 12;

export function safeFortniteImage(url) {
  try {
    const u = new URL(String(url ?? ""));
    if (u.protocol !== "https:" || u.port !== "" || u.username || u.password) return null;
    return u.hostname === "fortnite-api.com" || u.hostname.endsWith(".fortnite-api.com") ? u.href : null;
  } catch {
    return null;
  }
}

export function cleanStatus(raw) {
  if (!raw || typeof raw !== "object") return null;
  const cleanId = (v) => (validCosmeticId(v) ? v : null);
  const cleanAccount = (v) => (/^[0-9a-f]{32}$/i.test(String(v ?? "")) ? String(v) : cleanStr(v, 40));
  const meRaw = raw.me && typeof raw.me === "object" ? raw.me : null;
  const me = meRaw ? {
    ...Object.fromEntries([...DEFAULT_KINDS].map((k) => [k, cleanId(meRaw[k])])),
    styles: Object.fromEntries([...STYLE_KINDS].map((k) => [k, cleanStyles(meRaw.styles?.[k])])),
  } : null;
  const members = Array.isArray(raw.party?.members) ? raw.party.members.slice(0, 16).filter((m) => m && typeof m === "object").map((m) => ({
    id: cleanAccount(m.id),
    name: cleanStr(m.name, 40),
    outfit: cleanId(m.outfit),
    leader: m.leader === true,
    bot: m.bot === true,
    owner: m.owner === true,
    admin: m.admin === true,
    ready: m.ready === true,
    sittingOut: m.sittingOut === true,
  })) : [];
  const party = raw.party && typeof raw.party === "object" ? { botIsLeader: raw.party.botIsLeader === true, members } : null;
  const pending = Array.isArray(raw.pending) ? raw.pending.slice(0, 100).filter((p) => p && typeof p === "object").map((p) => ({
    id: cleanAccount(p.id),
    name: cleanStr(p.name, 40),
    incoming: p.incoming === true,
  })) : [];
  const friendList = Array.isArray(raw.friendList) ? raw.friendList.slice(0, 200).filter((f) => f && typeof f === "object").map((f) => ({
    id: cleanAccount(f.id),
    name: cleanStr(f.name, 40),
    online: f.online === true,
    owner: f.owner === true,
    admin: f.admin === true,
  })) : [];
  const admins = Array.isArray(raw.admins) ? raw.admins.slice(0, MAX_ADMINS).filter((a) => a && typeof a === "object").map((a) => ({
    name: cleanStr(a.name, 40),
    missing: a.missing === true,
  })) : [];
  const mirror = raw.mirror && typeof raw.mirror === "object" && raw.mirror.id
    ? { id: cleanAccount(raw.mirror.id), name: cleanStr(raw.mirror.name, 40) }
    : null;
  const showcase = raw.showcase && typeof raw.showcase === "object"
    ? { index: Math.max(0, Math.floor(Number(raw.showcase.index) || 0)), total: Math.max(0, Math.floor(Number(raw.showcase.total) || 0)), name: cleanStr(raw.showcase.name, 80) }
    : null;
  return {
    name: cleanStr(raw.name, 40) || null,
    owner: cleanStr(raw.owner, 40) || null,
    friends: Number.isFinite(Number(raw.friends)) ? Math.max(0, Math.min(10000, Math.floor(Number(raw.friends)))) : null,
    error: cleanStr(raw.error, 160) || null,
    me,
    party,
    pending,
    friendList,
    admins,
    mirror,
    showcase,
  };
}
// Plus defaults ({ outfit, backpack, pickaxe, shoes, emote }: worn on start and in an empty party) and
// admins (Epic names; the bot resolves them).
function cleanSettings(raw) {
  const out = Object.fromEntries(Object.entries(SETTINGS).map(([key, { values, fallback }]) =>
    [key, values.includes(raw?.[key]) ? raw[key] : fallback]));
  out.defaults = Object.fromEntries([...DEFAULT_KINDS].map((k) => {
    const id = raw?.defaults?.[k];
    return [k, validCosmeticId(id) ? id : null];
  }));
  // The chosen style per default slot (only while that slot is set).
  out.defaultStyles = Object.fromEntries([...STYLE_KINDS].map((k) =>
    [k, out.defaults[k] ? cleanStyles(raw?.defaultStyles?.[k]) : []]));
  const names = new Map();
  for (const n of Array.isArray(raw?.admins) ? raw.admins : []) {
    const name = String(n ?? "").trim();
    if (validName(name) && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
  }
  out.admins = [...names.values()].slice(0, MAX_ADMINS);
  // Greeting for whoever joins: a chat message ({name} = their name) and/or an emote, both optional.
  const greet = String(raw?.greetText ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  out.greetText = greet.slice(0, MAX_GREET);
  out.greetEmote = validCosmeticId(raw?.greetEmote) ? raw.greetEmote : null;
  return out;
}
const MAX_GREET = 150;

const ACTIONS = new Set(["join", "invite", "leave", "cosmetic", "clearEmote", "copy", "kick", "promote", "addFriend", "acceptFriend", "removeFriend", "debug", "showcase", "stopShowcase", "random", "mirror", "stopMirror"]);
// What the picker searches and the bot can wear (the old pets no longer show in the lobby – they
// came back as sidekicks). Emotes and emoticons play once, emoticons aren't part of the standard loadout.
const KINDS = new Set(["outfit", "backpack", "pickaxe", "shoes", "sidekick", "emote", "emoji"]);
const DEFAULT_KINDS = new Set(["outfit", "backpack", "pickaxe", "shoes", "sidekick", "emote"]);
// Our kinds → Fortnite-API's types where they differ.
const API_TYPE = { shoes: "shoe" };
// Styles: per style channel of the cosmetic (in Fortnite-API's order) the index of the chosen option.
const STYLE_KINDS = new Set(["outfit", "backpack", "pickaxe", "shoes", "sidekick"]);
const MAX_CHANNELS = 16;
function cleanStyles(raw) {
  if (!Array.isArray(raw)) return [];
  const styles = raw.slice(0, MAX_CHANNELS).map((v) => (Number.isInteger(v) && v >= 0 && v < 256 ? v : 0));
  while (styles.length && styles.at(-1) === 0) styles.pop();
  return styles;
}
// What the bot wore lately (from its status, not during a showcase) and the owner's favorites:
// [{ kind, id, name, styles }], newest first; one entry per cosmetic.
const HISTORY_KINDS = ["outfit", "backpack", "pickaxe", "shoes", "sidekick", "emote"];
const HISTORY_KEEP = 40;
const MAX_FAVORITES = 60;
const sameItem = (a, b) => a.kind === b.kind && a.id === b.id;
// The name of a cosmetic (Fortnite-API), null if it can't be found right now.
async function cosmeticName(id) {
  try {
    const res = await fetch(`https://fortnite-api.com/v2/cosmetics/br/${encodeURIComponent(id)}`, { headers: { "user-agent": "mikubeam.de" }, signal: AbortSignal.timeout(5000) });
    return res.ok ? String((await res.json()).data?.name ?? "").slice(0, 80) || null : null;
  } catch {
    return null;
  }
}
const LOG_KEEP = 40;
const MAX_MESSAGE = 64 * 1024;
// Debug snapshots (all party metadata + recent changes) are bigger; only the latest one is kept.
const MAX_DEBUG = 1024 * 1024;

export class LobbyBot extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this._lastSongAt = 0;
    this._lastDebugAt = 0;
    this._lookups = [];
  }

  // The bot's WebSocket (checked by lobbybotSocket below). A new connection replaces an old one.
  async fetch(request) {
    if (request.headers.get("upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
    for (const old of this.ctx.getWebSockets()) {
      try { old.close(4000, "Replaced by a new connection"); } catch {}
    }
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.send(JSON.stringify({ type: "settings", settings: await this.settings() }));
    await this.ctx.storage.put("connectedAt", Date.now());
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > MAX_DEBUG) return;
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const now = Date.now();
    if (msg?.type === "debug" && msg.snapshot && typeof msg.snapshot === "object") {
      if (now - this._lastDebugAt < DEBUG_MIN_GAP_MS) return;
      const serialized = JSON.stringify(msg.snapshot);
      if (serialized.length > MAX_DEBUG) return;
      this._lastDebugAt = now;
      await this.ctx.storage.put({ debug: serialized, debugAt: { at: now, reason: cleanStr(msg.snapshot.reason, 100) } });
      return;
    }
    if (raw.length > MAX_MESSAGE) return;
    if (msg?.type === "status" && msg.status && typeof msg.status === "object") {
      const sanitized = cleanStatus(msg.status);
      if (!sanitized) return;
      const before = await this.ctx.storage.get("status");
      await this.ctx.storage.put("status", { ...sanitized, at: now });
      if (!sanitized.showcase) await this.remember(before?.me, sanitized.me);
    } else if (msg?.type === "song") {
      if (now - this._lastSongAt < SONG_MIN_GAP_MS) return;
      this._lastSongAt = now;
      // The bot asks for the song to show as its status.
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "song", song: await this.currentSong() }));
    } else if (msg?.type === "log" && msg.text) {
      const log = (await this.ctx.storage.get("log")) ?? [];
      log.unshift({ at: now, text: cleanStr(msg.text, 300), bad: msg.bad === true });
      await this.ctx.storage.put("log", log.slice(0, LOG_KEEP));
    }
  }

  async webSocketClose(ws, code, reason) {
    try { ws.close(code, reason); } catch {}
    await this.ctx.storage.put("disconnectedAt", Date.now());
  }

  async webSocketError() {
    await this.ctx.storage.put("disconnectedAt", Date.now());
  }

  socket() {
    return this.ctx.getWebSockets().find((ws) => ws.readyState === WebSocket.OPEN) ?? null;
  }

  async settings() {
    return cleanSettings(await this.ctx.storage.get("settings"));
  }

  // The song playing right now as visitors of the start page may see it: nothing during a pause
  // ("right now" box on /admin), for blocked songs or with the setting off.
  async currentSong() {
    if (!(await this.settings()).songStatus) return null;
    const [music, site] = await Promise.all([getMusic(this.env).catch(() => null), getSettings(this.env)]);
    if (!music?.playing || !site) return null;
    const filter = visitorFilter(site);
    if (filter && (filter.paused || filter.songBlocked(music.artist, music.name) || filter.inPause(music.playedAt))) return null;
    return { artist: music.artist, name: music.name };
  }

  // Adds what the bot put on since the last status to the history.
  async remember(before, now) {
    if (!now || typeof now !== "object") return;
    const added = [];
    for (const kind of HISTORY_KINDS) {
      const id = now[kind];
      if (!validCosmeticId(id)) continue;
      const styles = STYLE_KINDS.has(kind) ? cleanStyles(now.styles?.[kind]) : [];
      if (before?.[kind] === id && JSON.stringify(cleanStyles(before.styles?.[kind])) === JSON.stringify(styles)) continue;
      added.push({ kind, id, styles });
    }
    if (!added.length) return;
    const got = await this.ctx.storage.get(["history", "favorites"]);
    const history = got.get("history") ?? [];
    const known = [...history, ...(got.get("favorites") ?? [])];
    const t = Date.now();
    this._lookups = this._lookups.filter((at) => t - at < LOOKUP_WINDOW_MS);
    for (const item of added) {
      const cached = known.find((k) => sameItem(k, item) && k.name)?.name;
      if (cached) {
        item.name = cached;
      } else if (this._lookups.length < LOOKUP_MAX_PER_MIN) {
        this._lookups.push(t);
        item.name = await cosmeticName(item.id);
      } else {
        item.name = null;
      }
    }
    const rest = history.filter((h) => !added.some((a) => sameItem(a, h)));
    await this.ctx.storage.put("history", [...added.reverse(), ...rest].slice(0, HISTORY_KEEP));
  }

  // Adds (on) or removes a favorite; returns the list.
  async setFavorite(item, on) {
    const got = await this.ctx.storage.get(["history", "favorites"]);
    const favorites = (got.get("favorites") ?? []).filter((f) => !sameItem(f, item));
    if (on) {
      const name = item.name || (got.get("history") ?? []).find((h) => sameItem(h, item) && h.name)?.name || await cosmeticName(item.id);
      favorites.unshift({ kind: item.kind, id: item.id, styles: item.styles, name });
    }
    const list = favorites.slice(0, MAX_FAVORITES);
    await this.ctx.storage.put("favorites", list);
    return list;
  }

  // ----- called by the admin routes (RPC) -----
  async getState() {
    const got = await this.ctx.storage.get(["status", "log", "connectedAt", "disconnectedAt", "debugAt", "history", "favorites"]);
    return {
      online: Boolean(this.socket()),
      status: got.get("status") ?? null,
      log: got.get("log") ?? [],
      history: got.get("history") ?? [],
      favorites: got.get("favorites") ?? [],
      connectedAt: got.get("connectedAt") ?? null,
      disconnectedAt: got.get("disconnectedAt") ?? null,
      debugAt: got.get("debugAt") ?? null,
      settings: await this.settings(),
    };
  }

  async getDebug() {
    return (await this.ctx.storage.get("debug")) ?? null;
  }

  async command(cmd) {
    const ws = this.socket();
    if (!ws) return { ok: false, error: "Der Bot ist offline." };
    ws.send(JSON.stringify({ type: "command", ...cmd }));
    return { ok: true };
  }

  async updateSettings(changes) {
    const settings = cleanSettings({ ...(await this.settings()), ...changes });
    await this.ctx.storage.put("settings", settings);
    this.socket()?.send(JSON.stringify({ type: "settings", settings }));
    return settings;
  }
}

const stub = (env) => env.LOBBYBOT.get(env.LOBBYBOT.idFromName("bot"));

// GET /api/lobbybot from the bot program (WebSocket upgrade with its token). 404 while not set up.
export async function lobbybotSocket(request, env) {
  const expected = String(env.LOBBYBOT_TOKEN ?? "");
  if (!env.LOBBYBOT || expected.length < 16) return new Response("Not Found", { status: 404 });
  const auth = request.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token || !(await sameSecret(token, expected))) return new Response("Unauthorized", { status: 401 });
  return stub(env).fetch(request);
}

const json = (data, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });

// Search results of Fortnite-API for the cosmetics picker: [{ id, name, icon }], cached for a day.
async function searchCosmetics(q, kind, ctx) {
  const url = `https://fortnite-api.com/v2/cosmetics/br/search/all?${new URLSearchParams({ name: q, matchMethod: "contains", type: API_TYPE[kind] ?? kind })}`;
  const cache = caches.default;
  const key = new Request(url + "&_v=2"); // _v: the cached shape (2 = with styles)
  let res = await cache.match(key);
  if (!res) {
    const upstream = await fetch(url, { headers: { "user-agent": "mikubeam.de" }, signal: AbortSignal.timeout(8000) });
    // 404 = nothing found
    const body = upstream.ok ? await upstream.json() : { data: [] };
    const items = (body.data ?? []).slice(0, 48).map((c) => ({
      id: c.id, name: c.name, icon: safeFortniteImage(c.images?.smallIcon ?? c.images?.icon),
      // Style channels: name and options (name, picture); the index is what the bot sends.
      styles: (c.variants ?? []).slice(0, MAX_CHANNELS).map((v) => ({
        name: v.type || v.channel || "Stil",
        options: (v.options ?? []).slice(0, 64).map((o) => ({ name: o.name || o.tag || "?", image: safeFortniteImage(o.image) })),
      })),
    }));
    res = Response.json(items, { headers: { "cache-control": "public, max-age=86400" } });
    if (upstream.ok || upstream.status === 404) ctx.waitUntil(cache.put(key, res.clone()));
  }
  return res.json();
}

// Everything under /admin/lobbybot; the caller (auth.js) has checked the login, and for POST the
// Origin header. ui: the admin page helpers.
export async function lobbybotAdmin(request, env, ctx, ui, url) {
  const { pathname } = url;
  if (!env.LOBBYBOT) return pathname === "/admin/lobbybot" ? ui.render(setupPage(ui, false)) : json({ error: "Nicht eingerichtet." }, 404);
  if (request.method === "GET" || request.method === "HEAD") {
    if (pathname === "/admin/lobbybot") return ui.render(botPage(ui, Boolean(env.LOBBYBOT_TOKEN)));
    if (pathname === "/admin/lobbybot/state") return json(await stub(env).getState());
    if (pathname === "/admin/lobbybot/debug") {
      const debug = await stub(env).getDebug();
      if (!debug) return json({ error: "Noch kein Debug-Stand." }, 404);
      return new Response(debug, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
    }
    if (pathname === "/admin/lobbybot/cosmetics") {
      const q = (url.searchParams.get("q") || "").trim().slice(0, 60);
      const kind = url.searchParams.get("kind") || "outfit";
      if (q.length < 2 || !KINDS.has(kind)) return json([]);
      return json(await searchCosmetics(q, kind, ctx).catch(() => []));
    }
    return new Response("Not Found", { status: 404 });
  }
  if (Number(request.headers.get("content-length") || 0) > MAX_ADMIN_BODY) return json({ error: "Anfrage zu groß." }, 413);
  const rawBody = await request.text();
  if (rawBody.length > MAX_ADMIN_BODY) return json({ error: "Anfrage zu groß." }, 413);
  let body = null;
  try { body = rawBody ? JSON.parse(rawBody) : null; } catch {}
  if (!body || typeof body !== "object") return json({ error: "Ungültige Anfrage." }, 400);
  if (pathname === "/admin/lobbybot/command") {
    if (!ACTIONS.has(body.action)) return json({ error: "Unbekannte Aktion." }, 400);
    const cmd = { action: body.action };
    if (body.action === "cosmetic") {
      if (!KINDS.has(body.kind) || !validCosmeticId(String(body.id ?? ""))) return json({ error: "Ungültiges Cosmetic." }, 400);
      Object.assign(cmd, { kind: body.kind, id: String(body.id) });
      if (STYLE_KINDS.has(body.kind)) cmd.styles = cleanStyles(body.styles);
    }
    // Showcase of the latest update's cosmetics: optionally only one kind.
    // Showcase of the latest update's cosmetics / random cosmetics: optionally only one kind.
    if ((body.action === "showcase" || body.action === "random") && body.kind != null && body.kind !== "") {
      if (!KINDS.has(body.kind)) return json({ error: "Ungültige Art." }, 400);
      cmd.kind = body.kind;
    }
    if (body.action === "kick" || body.action === "promote" || body.action === "mirror") {
      if (!/^[0-9a-f]{32}$/i.test(String(body.member ?? ""))) return json({ error: "Ungültiges Mitglied." }, 400);
      cmd.member = String(body.member);
    }
    if (body.action === "acceptFriend" || body.action === "removeFriend") {
      if (!/^[0-9a-f]{32}$/i.test(String(body.id ?? ""))) return json({ error: "Ungültiger Account." }, 400);
      cmd.id = String(body.id);
    }
    if (body.action === "addFriend") {
      // Epic display names: 3–16 characters; a bit of slack, no control characters.
      const name = String(body.name ?? "").trim();
      if (!validName(name)) return json({ error: "Ungültiger Name." }, 400);
      cmd.name = name;
    }
    const result = await stub(env).command(cmd);
    return json(result, result.ok ? 200 : 409);
  }
  if (pathname === "/admin/lobbybot/settings") {
    return json({ ok: true, settings: await stub(env).updateSettings(body) });
  }
  if (pathname === "/admin/lobbybot/favorite") {
    if (!KINDS.has(body.kind) || body.kind === "emoji" || !validCosmeticId(String(body.id ?? ""))) return json({ error: "Ungültiges Cosmetic." }, 400);
    const item = {
      kind: body.kind, id: String(body.id),
      styles: STYLE_KINDS.has(body.kind) ? cleanStyles(body.styles) : [],
      name: typeof body.name === "string" ? body.name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80) || null : null,
    };
    return json({ ok: true, favorites: await stub(env).setFavorite(item, body.on !== false) });
  }
  return new Response("Not Found", { status: 404 });
}

// ---------- page ----------

const STYLE = `
  /* Card head: title left, actions right */
  .lb-cardhead { display: flex; gap: 10px; align-items: center; justify-content: space-between; flex-wrap: wrap; margin-bottom: 10px; }
  .lb-cardhead h2, .lb-subhead h3 { margin: 0; }
  .lb-subhead { display: flex; gap: 10px; align-items: center; justify-content: space-between; flex-wrap: wrap; margin: 0 0 8px; }
  .lb-subhead h3 { font-size: .9rem; font-weight: 600; opacity: .85; }
  /* Sections inside a card, separated by a line */
  .lb-part { margin-top: 16px; padding-top: 14px; border-top: 1px solid rgba(255, 255, 255, .1); }
  .auth-card p.lb-note { margin: 0 0 10px; font-size: .82rem; opacity: .6; line-height: 1.45; }
  /* Status */
  .lb-head { display: flex; gap: 12px; align-items: center; }
  .lb-head #botname { display: block; }
  .lb-dot { width: 12px; height: 12px; border-radius: 50%; background: #ff8a8a; flex: none; }
  .lb-dot.on { background: var(--accent); box-shadow: 0 0 0 4px color-mix(in srgb, var(--accent) 25%, transparent); }
  /* Tiles: loadout, standard loadout, search results, styles */
  .lb-tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(88px, 1fr)); gap: 8px; }
  .lb-tile { position: relative; display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 8px 6px; border-radius: 12px;
    font: inherit; font-size: .74rem; line-height: 1.25; text-align: center; color: var(--text);
    background: linear-gradient(160deg var(--in-oklab), rgba(255, 255, 255, .08), rgba(255, 255, 255, .025)); border: 1px solid rgba(255, 255, 255, .11); box-shadow: inset 0 1px 0 rgba(255, 255, 255, .16); overflow-wrap: anywhere;
    transition: transform .18s var(--ease), border-color .18s ease, background-color .18s ease, box-shadow .18s ease; }
  .lb-tile img, .lb-ph { width: 60px; height: 60px; border-radius: 8px; object-fit: contain; background: rgba(255, 255, 255, .06); flex: none; }
  .lb-tile.empty { opacity: .55; }
  button.lb-tile { cursor: pointer; }
  button.lb-tile:hover { transform: translateY(-2px); border-color: var(--border-accent); box-shadow: 0 6px 18px rgba(0, 0, 0, .3), 0 0 14px color-mix(in srgb, var(--accent) 16%, transparent); }
  .lb-tile.on { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 18%, transparent); }
  .lb-x { position: absolute; top: 4px; right: 4px; font: inherit; font-size: .8rem; line-height: 1; padding: 3px 7px; border-radius: 99px; cursor: pointer;
    color: var(--text); background: rgba(0, 0, 0, .55); border: 1px solid rgba(255, 255, 255, .2); }
  .lb-x:hover { border-color: #ff8a8a; color: #ff8a8a; }
  /* Favorite star (top left) and a tile that's one big button underneath */
  .lb-star { position: absolute; top: 4px; left: 4px; z-index: 1; font: inherit; font-size: .85rem; line-height: 1; padding: 3px 6px; border-radius: 99px; cursor: pointer;
    color: var(--text); background: rgba(0, 0, 0, .55); border: 1px solid rgba(255, 255, 255, .2); }
  .lb-star:hover, .lb-star.on { color: var(--accent); border-color: var(--accent); }
  .lb-tile .lb-wear { all: unset; cursor: pointer; display: flex; flex-direction: column; align-items: center; gap: 4px; width: 100%; }
  .lb-tile:has(.lb-wear:hover) { transform: translateY(-2px); border-color: var(--border-accent); box-shadow: 0 6px 18px rgba(0, 0, 0, .3), 0 0 14px color-mix(in srgb, var(--accent) 16%, transparent); }
  .lb-tile .lb-wear:focus-visible { outline: 2px solid var(--accent); outline-offset: 4px; border-radius: 8px; }
  .lb-tile small { opacity: .6; font-size: .7rem; }
  /* Foldable part (history): the heading is the switch, closed by default */
  .lb-fold > summary { list-style: none; display: flex; gap: 8px; align-items: center; opacity: 1; }
  .lb-fold > summary::-webkit-details-marker { display: none; }
  .lb-fold > summary::before { content: "▸"; font-size: .8rem; opacity: .7; transition: transform .15s; }
  .lb-fold[open] > summary::before { transform: rotate(90deg); }
  .lb-fold[open] > summary { margin-bottom: 8px; }
  .lb-fold > summary h3 { margin: 0; font-size: .9rem; font-weight: 600; opacity: .85; }
  .lb-fold > summary:hover h3 { color: var(--accent); opacity: 1; }
  /* Lists: party, friends, log */
  .lb-list { list-style: none; margin: 0; padding: 0; }
  .lb-list li { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; padding: 8px 0; border-top: 1px solid rgba(255, 255, 255, .08); }
  .lb-list li:first-child { border-top: 0; }
  .lb-list .who { flex: 1 1 140px; min-width: 0; overflow-wrap: anywhere; }
  .lb-list .who small { display: block; opacity: .6; font-size: .78rem; }
  .lb-list .btns { display: flex; gap: 6px; flex-wrap: wrap; }
  .lb-avatar { width: 40px; height: 40px; border-radius: 8px; object-fit: cover; background: rgba(255, 255, 255, .08); flex: none; }
  .lb-list .dot { width: 8px; height: 8px; border-radius: 50%; background: rgba(255, 255, 255, .25); flex: none; }
  .lb-list .dot.on { background: var(--accent); }
  .lb-list + .lb-subhead, .lb-list + .lb-form { margin-top: 12px; }
  /* Admin chips */
  .lb-chips { list-style: none; margin: 0 0 10px; padding: 0; display: flex; gap: 6px; flex-wrap: wrap; }
  .lb-chips li { display: flex; gap: 6px; align-items: center; padding: 4px 6px 4px 12px; border-radius: 99px; font-size: .85rem;
    background: linear-gradient(160deg var(--in-oklab), rgba(255, 255, 255, .10), rgba(255, 255, 255, .03)); border: 1px solid rgba(255, 255, 255, .14); box-shadow: inset 0 1px 0 rgba(255, 255, 255, .18); }
  .lb-chips li.missing { border-color: #ff8a8a80; }
  .lb-chips .lb-x { position: static; }
  /* Forms: inputs grow, buttons stay */
  .lb-form { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .lb-form input { flex: 1 1 180px; }
  .lb-form + .lb-form, .lb-form + .lb-tiles, .lb-tiles + .lb-styles { margin-top: 10px; }
  .lb-styles .lb-subhead { margin-top: 12px; }
  /* Settings: text left, select right (stacked on narrow screens) */
  .lb-setting { display: grid; grid-template-columns: 1fr 230px; gap: 6px 16px; align-items: center; padding: 12px 0; border-top: 1px solid rgba(255, 255, 255, .08); }
  .lb-setting:first-child { border-top: 0; padding-top: 0; }
  .lb-setting small { display: block; opacity: .6; font-size: .8rem; line-height: 1.4; margin-top: 2px; }
  .lb-setting .auth-select { width: 100%; }
  @media (max-width: 560px) { .lb-setting { grid-template-columns: 1fr; } }
  /* Feedback as a toast at the bottom, visible from every section */
  #msg:empty { display: none; }
  #msg:not(:empty) { position: fixed; left: 50%; bottom: 20px; transform: translateX(-50%); z-index: 20; max-width: calc(100vw - 32px);
    padding: 9px 18px; border-radius: 99px; background: var(--glass-sheen), rgba(8, 15, 29, .86); border: 1px solid color-mix(in oklab, var(--accent) 45%, rgba(255, 255, 255, .24));
    box-shadow: var(--shadow-card-hover); -webkit-backdrop-filter: var(--blur); backdrop-filter: var(--blur); }
  .lb-cardhead a { color: inherit; font-size: .82rem; opacity: .7; text-underline-offset: 3px; }
  .lb-cardhead a:hover { color: var(--accent); opacity: 1; }
  .lb-log { font-size: .82rem; max-height: 280px; overflow: auto; }
  .lb-log li { display: block; padding: 5px 0; }
  .lb-log li.bad { color: #ff8a8a; }
  .lb-log time { opacity: .55; margin-right: 8px; }
`;

function setupPage(ui, bound) {
  const base = page(ui, {
    path: "/admin/lobbybot",
    title: "Lobby-Bot",
    content: (anim) => {
      const top = `${back(ui, anim, "/admin", "Verwaltung")}\n    <h1${anim()}>Lobby-Bot <span style="font-size:.45em;font-weight:500;opacity:.6;vertical-align:middle">Experiment</span></h1>`;
      const slot = anim();
      return `
    ${top}
    <div class="auth">
      <section class="auth-card"${slot}>
        <h2>Noch nicht eingerichtet</h2>
        <p>${bound ? "Das Secret <code>LOBBYBOT_TOKEN</code> fehlt." : "Der Durable Object <code>LOBBYBOT</code> fehlt in der wrangler.jsonc."} Anleitung im README des Bot-Programms (fortnite-lobbybot).</p>
      </section>
    </div>
    ${ui.renderFooter(ui.config, anim)}`;
    },
    script: "",
  });
  return { ...base, style: base.style + STYLE };
}

function botPage(ui, hasToken) {
  if (!hasToken) return setupPage(ui, true);
  const select = (name, options) => `<select class="auth-select" data-setting="${name}">${options.map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}</select>`;
  const base = page(ui, {
    path: "/admin/lobbybot",
    title: "Lobby-Bot",
    content: (anim) => {
      const top = `${back(ui, anim, "/admin", "Verwaltung")}\n    <h1${anim()}>Lobby-Bot <span style="font-size:.45em;font-weight:500;opacity:.6;vertical-align:middle">Experiment</span></h1>`;
      const slot = anim();
      return `
    ${top}
    <div class="auth">
      <section class="auth-card"${slot}>
        <div class="lb-cardhead">
          <div class="lb-head"><span class="lb-dot" id="dot"></span><div><strong id="online">Lade …</strong> <span class="hint" id="since"></span><span class="hint" id="botname"></span></div></div>
        </div>
        <div class="lb-part">
          <div class="lb-subhead"><h3>Trägt gerade</h3>
            <span class="lb-form"><span class="hint" id="mirror-at"></span><button class="auth-btn secondary small" type="button" data-action="stopMirror" id="mirror-stop" hidden>Spiegeln beenden</button></span></div>
          <div class="lb-tiles" id="loadout"></div>
        </div>
        <div class="lb-part">
          <div class="lb-subhead"><h3>Gruppe</h3></div>
          <ul class="lb-list" id="members"><li class="hint">–</li></ul>
        </div>
        <div class="lb-part lb-form">
          <button class="auth-btn small" type="button" data-action="join" title="Tritt deiner Gruppe bei (oder schickt eine Beitrittsanfrage)">Zu mir kommen</button>
          <button class="auth-btn secondary small" type="button" data-action="invite" title="Lädt dich in die Gruppe des Bots ein">Mich einladen</button>
          <button class="auth-btn secondary small" type="button" data-action="copy" title="Übernimmt dein Outfit, Rücken-Accessoire, deine Spitzhacke, Schuhe und deinen Begleiter samt Stilen">Mein Outfit kopieren</button>
          <button class="auth-btn secondary small" type="button" data-action="clearEmote">Emote stoppen</button>
          <button class="auth-btn danger small" type="button" data-action="leave" style="margin-left:auto">Gruppe verlassen</button>
        </div>
        <div class="lb-part lb-form">
          <select class="auth-select" id="showkind" aria-label="Welche Neuheiten">
            <option value="">Alle Neuheiten</option><option value="outfit">Outfits</option><option value="backpack">Rücken-Accessoires</option>
            <option value="shoes">Schuhe</option><option value="sidekick">Begleiter</option><option value="emote">Emotes</option><option value="emoji">Emoticons</option><option value="pickaxe">Spitzhacken</option>
          </select>
          <button class="auth-btn secondary small" type="button" data-action="showcase" title="Zeigt alle 10 s ein Cosmetic aus dem letzten Fortnite-Update und schreibt im Gruppenchat, was es ist (wie !new). Spitzhacken nur einzeln wählbar.">Neuheiten zeigen</button>
          <button class="auth-btn secondary small" type="button" data-action="stopShowcase" id="show-stop" title="Beendet die Schau, der Bot zieht wieder an, was er vorher trug" hidden>Schau beenden</button>
          <span class="hint" id="show-at"></span>
        </div>
        <div class="lb-part lb-form">
          <select class="auth-select" id="randkind" aria-label="Was zufällig">
            <option value="">Ganzes Loadout</option><option value="outfit">Outfit</option><option value="backpack">Rücken-Accessoire</option>
            <option value="pickaxe">Spitzhacke</option><option value="shoes">Schuhe</option><option value="sidekick">Begleiter</option><option value="emote">Emote</option><option value="emoji">Emoticon</option>
          </select>
          <button class="auth-btn secondary small" type="button" data-action="random" title="Zieht etwas Zufälliges mit zufälligen Stilen an (wie !random). Ganzes Loadout: Outfit, Rücken-Accessoire, Spitzhacke, Schuhe und Begleiter.">Zufällig 🎲</button>
        </div>
        <p class="auth-msg" id="msg" role="status" aria-live="polite"></p>
      </section>

      <section class="auth-card"${slot}>
        <div class="lb-cardhead"><h2>Cosmetics</h2></div>
        <form class="lb-form" id="search">
          <select class="auth-select" id="kind" aria-label="Art">
            <option value="outfit">Outfit</option><option value="backpack">Rücken-Accessoire</option>
            <option value="pickaxe">Spitzhacke</option><option value="shoes">Schuhe</option><option value="sidekick">Begleiter</option><option value="emote">Emote</option><option value="emoji">Emoticon</option>
          </select>
          <input type="text" id="q" placeholder="Name, z. B. Renegade Raider" autocomplete="off" aria-label="Suche">
          <button class="auth-btn small" type="submit">Suchen</button>
        </form>
        <div class="lb-form">
          <span class="hint">Klick auf ein Ergebnis:</span>
          <select class="auth-select" id="clickmode" aria-label="Klick auf ein Ergebnis">
            <option value="wear">jetzt anziehen</option><option value="default">als Standard setzen</option><option value="both">beides</option><option value="greet">als Begrüßungs-Emote</option>
          </select>
          <span class="hint">(gilt auch für Verlauf und Favoriten)</span>
        </div>
        <div class="lb-tiles" id="results"></div>
        <div class="lb-styles" id="styles" hidden></div>
        <div class="lb-part">
          <div class="lb-subhead"><h3>Standard-Loadout</h3>
            <button class="auth-btn secondary small" type="button" id="take-current">Aktuelles übernehmen</button></div>
          <p class="lb-note">Zieht der Bot beim Start an und sobald er allein in der Gruppe ist (auch <code>!default</code>). Leere Plätze bleiben unverändert.</p>
          <div class="lb-tiles" id="defaults"></div>
        </div>
      </section>

      <section class="auth-card"${slot}>
        <div class="lb-cardhead"><h2>Favoriten &amp; Verlauf</h2></div>
        <p class="lb-note">Klick zieht an (oder setzt als Standard, je nach Auswahl oben), ☆ merkt als Favorit – auch bei „Trägt gerade“. Stile werden mitgemerkt.</p>
        <details class="lb-fold" data-fold="lbFavoritesOpen" open>
          <summary><h3>Favoriten</h3><span class="hint" id="favorites-count"></span></summary>
          <div class="lb-tiles" id="favorites"></div>
        </details>
        <details class="lb-part lb-fold" data-fold="lbHistoryOpen">
          <summary><h3>Zuletzt getragen</h3><span class="hint" id="history-count"></span></summary>
          <div class="lb-tiles" id="history"></div>
        </details>
      </section>

      <section class="auth-card"${slot}>
        <div class="lb-cardhead"><h2>Freunde &amp; Admins</h2><span class="hint">Besitzer: <strong id="owner-name">–</strong></span></div>
        <form class="lb-form" id="addfriend">
          <input type="text" id="friendname" placeholder="Epic-Name" maxlength="40" autocomplete="off" aria-label="Epic-Name">
          <button class="auth-btn small" type="submit">Freundschaftsanfrage senden</button>
        </form>
        <div class="lb-part" id="incoming-title" hidden>
          <div class="lb-subhead"><h3>Anfragen an den Bot</h3></div>
          <ul class="lb-list" id="incoming"></ul>
        </div>
        <div class="lb-part" id="outgoing-title" hidden>
          <div class="lb-subhead"><h3>Gesendet, noch offen</h3></div>
          <ul class="lb-list" id="outgoing"></ul>
        </div>
        <div class="lb-part">
          <div class="lb-subhead"><h3>Freundesliste</h3></div>
          <ul class="lb-list" id="friends"><li class="hint">–</li></ul>
        </div>
        <div class="lb-part">
          <div class="lb-subhead"><h3>Admins</h3></div>
          <p class="lb-note">Dürfen je nach Einstellung Chat-Befehle nutzen, immer <code>!leave</code> und <code>!default</code>, als Gruppenleiter <code>!kick</code> / <code>!promote</code> (nicht gegen dich). Bist du nicht in der Gruppe, kopiert der Bot ihr Outfit. Die Website steuert nur der Besitzer.</p>
          <ul class="lb-chips" id="admins"></ul>
          <form class="lb-form" id="addadmin">
            <input type="text" id="adminname" placeholder="Epic-Name" maxlength="40" autocomplete="off" aria-label="Epic-Name des Admins">
            <button class="auth-btn small" type="submit">Als Admin hinzufügen</button>
          </form>
        </div>
      </section>

      <section class="auth-card"${slot}>
        <div class="lb-cardhead"><h2>Einstellungen</h2></div>
        <div>
          <label class="lb-setting"><span><strong>Aussetzen</strong><small>Mit dem Bot in der Gruppe findet Fortnite nur ein Match, solange er aussetzt. Weil das einen weißen Effekt über sein Outfit legt, standardmäßig nur, solange jemand bereit oder im Match ist, plus eine Minute.</small></span>
            ${select("sitOut", [["onReady", "sobald jemand bereit ist"], ["always", "immer"]])}</label>
          <label class="lb-setting"><span><strong>Stummer Modus</strong><small>Der Bot schreibt nichts mehr in den Gruppenchat oder per Flüstern – keine Antworten auf Befehle, keine Begrüßungsnachricht, keine Ansagen der Neuheiten-Schau. Befehle funktionieren weiter.</small></span>
            ${select("silent", [["false", "aus"], ["true", "an"]])}</label>
          <label class="lb-setting"><span><strong>Dein Outfit automatisch kopieren</strong><small>Outfit, Rücken-Accessoire, Spitzhacke, Schuhe und Begleiter samt Stilen, sobald du sie änderst (bist du nicht in der Gruppe: von einem Admin)</small></span>
            ${select("copyOutfit", [["false", "aus"], ["true", "an"]])}</label>
          <label class="lb-setting"><span><strong>Deine Emotes mitmachen</strong><small>Spielt dasselbe Emote wie du und hört mit dir auf (bist du nicht in der Gruppe: wie ein Admin). Jemand Bestimmtes samt Loadout: „Spiegeln“ bei der Gruppe oder <code>!mirror</code>.</small></span>
            ${select("emoteSync", [["false", "aus"], ["true", "an"]])}</label>
          <label class="lb-setting"><span><strong>Song im Status</strong><small>Zeigt im Fortnite-Status des Bots, was du gerade hörst (♪ Titel – Künstler). Pause und Sperrliste der Jetzt-Box gelten auch hier.</small></span>
            ${select("songStatus", [["false", "aus"], ["true", "an"]])}</label>
          <div class="lb-setting"><span><strong>Begrüßung</strong><small>Wenn jemand der Gruppe beitritt: Chat-Nachricht (<code>{name}</code> = Name) und/oder ein Emote für 10 s – Emote bei Cosmetics mit „als Begrüßungs-Emote“ wählen. Leer = aus.</small></span>
            <span><form class="lb-form" id="greet"><input type="text" id="greettext" maxlength="${MAX_GREET}" placeholder="z. B. Hi {name}!" autocomplete="off" aria-label="Begrüßungstext"><button class="auth-btn small" type="submit">Speichern</button></form>
            <span class="lb-tiles" id="greetemote" style="margin-top:8px"></span></span></div>
          <label class="lb-setting"><span><strong>Chat-Befehle</strong><small><code>!skin</code>, <code>!backpack</code>, <code>!pickaxe</code>, <code>!shoes</code>, <code>!sidekick</code>, <code>!emote</code>, <code>!emoji</code>, <code>!style</code>, <code>!random</code>, <code>!new</code>, <code>!mirror</code>, <code>!copy</code>, <code>!help</code> – mit Stil: <code>!skin renegade raider | checkered</code></small></span>
            ${select("commands", [["owner", "nur ich"], ["admins", "ich und Admins"], ["party", "alle in der Gruppe"], ["off", "aus"]])}</label>
          <label class="lb-setting"><span><strong>Freundschaftsanfragen annehmen</strong></span>
            ${select("friends", [["owner", "nur von mir"], ["admins", "von mir und Admins"], ["all", "von allen"]])}</label>
          <label class="lb-setting"><span><strong>Gruppen-Einladungen annehmen</strong><small>auch Beitrittsanfragen</small></span>
            ${select("invites", [["owner", "nur von mir"], ["admins", "von mir und Admins"], ["friends", "von allen Freunden des Bots"]])}</label>
        </div>
        <p class="lb-note" style="margin:12px 0 0">Gilt sofort, auch wenn der Bot offline ist (dann beim nächsten Verbinden). Der Bot ist ein eigener Zweit-Account; Epic kann ihn jederzeit einschränken.</p>
      </section>

      <section class="auth-card"${slot}>
        <div class="lb-cardhead"><h2>Protokoll</h2>
          <div class="lb-form">
            <a id="debug-link" href="/admin/lobbybot/debug" target="_blank" rel="noopener" hidden>Letzter Stand <span id="debug-at"></span></a>
            <button class="auth-btn secondary small" type="button" data-action="debug" title="Der Bot schickt alle Gruppendaten und die letzten Änderungen an die Website – am besten während einer laufenden Suche">Debug-Stand speichern</button>
          </div>
        </div>
        <ul class="lb-list lb-log" id="log"><li class="hint">–</li></ul>
      </section>
    </div>
    ${ui.renderFooter(ui.config, anim)}`;
    },
    script: PAGE_SCRIPT,
  });
  return { ...base, style: base.style + STYLE };
}

// Browser side: polls the state every 4 s while the tab is visible; buttons and settings post JSON.
const PAGE_SCRIPT = String.raw`
(() => {
const $ = (id) => document.getElementById(id);
const icon = (id) => typeof id === "string" && id && !id.includes("..") ? "https://fortnite-api.com/images/cosmetics/br/" + encodeURIComponent(id.toLowerCase()) + "/smallicon.png" : "";
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const SLOTS = [["outfit", "Outfit"], ["backpack", "Rücken"], ["pickaxe", "Spitzhacke"], ["shoes", "Schuhe"], ["sidekick", "Begleiter"], ["emote", "Emote"]];
const ONCE = { emote: true, emoji: true }; // played once, no styles
const tile = (img, label, extra) => '<div class="lb-tile' + (img ? "" : " empty") + '">' + (img ? '<img src="' + esc(img) + '" alt="" loading="lazy">' : '<span class="lb-ph"></span>') +
  "<span>" + label + "</span>" + (extra || "") + "</div>";
const tag = (t) => ' <span class="tag">' + t + "</span>";
const KIND_NAME = { outfit: "Outfit", backpack: "Rücken", pickaxe: "Spitzhacke", shoes: "Schuhe", sidekick: "Begleiter", emote: "Emote", emoji: "Emoticon" };
// Favorites, history and the worn loadout as items { kind, id, name, styles }, addressed in the page
// as "f:<index>", "h:<index>" or "l:<kind>".
const sameItem = (a, b) => a.kind === b.kind && a.id === b.id;
const knownName = (it) => { const k = ((state && state.favorites) || []).concat((state && state.history) || []).find((x) => sameItem(x, it) && x.name); return k ? k.name : null; };
function itemOf(ref) {
  const [list, key] = [ref.slice(0, 1), ref.slice(2)];
  if (list === "f") return (state.favorites || [])[+key] || null;
  if (list === "h") return (state.history || [])[+key] || null;
  const me = (state.status && state.status.me) || {};
  if (!me[key]) return null;
  const it = { kind: key, id: me[key], styles: (me.styles && me.styles[key]) || [] };
  it.name = knownName(it);
  return it;
}
const isFav = (it) => ((state && state.favorites) || []).some((f) => sameItem(f, it));
function star(it, ref) {
  const on = isFav(it);
  const what = on ? "Aus den Favoriten entfernen" : "Als Favorit merken";
  return '<button class="lb-star' + (on ? " on" : "") + '" type="button" data-fav="' + ref + '" title="' + what + '" aria-label="' + what + '">' + (on ? "★" : "☆") + "</button>";
}
function itemTile(it, ref) {
  const name = it.name || it.id;
  return '<div class="lb-tile">' + star(it, ref) + '<button class="lb-wear" type="button" data-wear="' + ref + '" title="' + esc(name) + '">' +
    '<img src="' + esc(icon(it.id)) + '" alt="" loading="lazy"><span>' + esc(name) + "</span><small>" + (Object.hasOwn(KIND_NAME, it.kind) ? KIND_NAME[it.kind] : "") + (it.styles && it.styles.length ? " · eigener Stil" : "") + "</small></button></div>";
}
const time = (ms) => new Date(ms).toLocaleString("de-DE", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
let state = null;
let armed = null;
let greetShown = null; // the greeting text last put into the field (kept while it's being edited)
async function post(path, body) {
  const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.error || "Fehler " + res.status);
  return data;
}
function draw() {
  const s = state;
  const st = s.status || {};
  $("dot").classList.toggle("on", s.online);
  $("online").textContent = s.online ? "Online" : "Offline";
  $("since").textContent = s.online && s.connectedAt ? "seit " + time(s.connectedAt) : !s.online && s.disconnectedAt ? "zuletzt " + time(s.disconnectedAt) : s.online ? "" : "noch nie verbunden";
  $("botname").textContent = st.name ? "Bot-Account: " + st.name + (st.friends != null ? " · " + st.friends + (st.friends === 1 ? " Freund" : " Freunde") : "") + (st.error ? " · Fehler: " + st.error : "") : "";
  // Offline: the last status is old – no loadout, no party.
  const me = (s.online && st.me) || {};
  $("loadout").innerHTML = SLOTS.map(([k, l]) => tile(icon(me[k]), l + (me[k] ? "" : " – leer"), me[k] ? star({ kind: k, id: me[k] }, "l:" + k) : "")).join("");
  const mirror = s.online && st.mirror;
  $("mirror-at").textContent = mirror ? "Spiegelt " + mirror.name : "";
  $("mirror-stop").hidden = !mirror;
  const members = (s.online && st.party && st.party.members) || [];
  $("members").innerHTML = members.length ? members.map((m) =>
    "<li>" + (m.outfit ? '<img class="lb-avatar" src="' + esc(icon(m.outfit)) + '" alt="" loading="lazy">' : '<span class="lb-avatar"></span>') +
    '<span class="who">' + (m.leader ? "👑 " : "") + esc(m.name || m.id) + (m.bot ? tag("Bot") : m.owner ? tag("Du") : m.admin ? tag("Admin") : "") +
    "<small>" + (m.sittingOut ? "sitzt aus" : m.ready ? "bereit" : "nicht bereit") + (mirror && mirror.id === m.id ? " · wird gespiegelt" : "") + "</small></span>" +
    (m.bot ? "" : '<span class="btns">' +
      (mirror && mirror.id === m.id
        ? '<button class="auth-btn secondary small" type="button" data-action="stopMirror">Nicht mehr spiegeln</button>'
        : '<button class="auth-btn secondary small" type="button" data-member="' + esc(m.id) + '" data-do="mirror" title="Der Bot folgt Loadout und Emotes dieser Person (wie !mirror)">Spiegeln</button>') +
      (st.party.botIsLeader ? '<button class="auth-btn secondary small" type="button" data-member="' + esc(m.id) + '" data-do="promote">Leiter</button><button class="auth-btn danger small" type="button" data-member="' + esc(m.id) + '" data-do="kick">Kicken</button>' : "") +
      "</span>") +
    "</li>").join("") : '<li class="hint">' + (s.online ? "Allein in seiner Gruppe" : "–") + "</li>";
  const favorites = s.favorites || [];
  $("favorites").innerHTML = favorites.length ? favorites.map((it, i) => itemTile(it, "f:" + i)).join("") : '<span class="hint">Noch keine – ☆ bei einem Cosmetic antippen.</span>';
  $("favorites-count").textContent = favorites.length ? "(" + favorites.length + ")" : "";
  const history = s.history || [];
  $("history").innerHTML = history.length ? history.map((it, i) => itemTile(it, "h:" + i)).join("") : '<span class="hint">Noch nichts</span>';
  $("history-count").textContent = history.length ? "(" + history.length + ")" : "";
  const ge = s.settings.greetEmote;
  $("greetemote").innerHTML = ge ? tile(icon(ge), esc(knownName({ kind: "emote", id: ge }) || "Emote"), '<button class="lb-x" type="button" data-cleargreet title="Entfernen" aria-label="Begrüßungs-Emote entfernen">×</button>') : "";
  if (!greetShown || (document.activeElement !== $("greettext") && $("greettext").value === greetShown.text)) {
    $("greettext").value = s.settings.greetText || "";
    greetShown = { text: $("greettext").value };
  }
  const pending = (s.online && st.pending) || [];
  const row = (p, buttons, tags) => "<li>" + (p.online != null ? '<span class="dot' + (p.online ? " on" : "") + '"></span>' : "") + '<span class="who">' + esc(p.name || p.id) + (tags || "") + "</span>" + (buttons ? '<span class="btns">' + buttons + "</span>" : "") + "</li>";
  const btn = (action, id, label, cls) => '<button class="auth-btn ' + cls + ' small" type="button" data-friend="' + esc(id) + '" data-do="' + action + '"' + (cls === "danger" ? " data-confirm" : "") + ">" + (cls === "danger" && armed === id ? "Sicher?" : label) + "</button>";
  const incoming = pending.filter((p) => p.incoming);
  const outgoing = pending.filter((p) => !p.incoming);
  $("incoming-title").hidden = !incoming.length;
  $("outgoing-title").hidden = !outgoing.length;
  $("incoming").innerHTML = incoming.map((p) => row(p, btn("acceptFriend", p.id, "Annehmen", "") + btn("removeFriend", p.id, "Ablehnen", "secondary"))).join("");
  $("outgoing").innerHTML = outgoing.map((p) => row(p, btn("removeFriend", p.id, "Zurückziehen", "secondary"))).join("");
  const friends = ((s.online && st.friendList) || []).slice().sort((a, b) => (b.online - a.online) || String(a.name).localeCompare(String(b.name)));
  $("friends").innerHTML = friends.length
    ? friends.map((f) => row(f, f.owner ? "" :
        '<button class="auth-btn secondary small" type="button" data-admin="' + esc(f.name) + '" data-on="' + (f.admin ? "0" : "1") + '">' + (f.admin ? "Kein Admin" : "Zum Admin") + "</button>" +
        btn("removeFriend", f.id, "Entfernen", "danger"), f.owner ? tag("Du") : f.admin ? tag("Admin") : "")).join("")
    : '<li class="hint">' + (s.online ? "Noch keine Freunde" : "–") + "</li>";
  const d = s.settings.defaults || {};
  $("defaults").innerHTML = SLOTS.map(([k, l]) => tile(icon(d[k]), l + (d[k] ? "" : " – leer"),
    d[k] ? '<button class="lb-x" type="button" data-clear="' + k + '" title="Entfernen" aria-label="' + l + ' entfernen">×</button>' : "")).join("");
  $("take-current").disabled = !(s.online && st.me);
  $("owner-name").textContent = st.owner || "–";
  const admins = s.settings.admins || [];
  const resolved = new Map((st.admins || []).map((a) => [String(a.name).toLowerCase(), a]));
  $("admins").innerHTML = admins.length ? admins.map((name) => {
    const a = resolved.get(name.toLowerCase());
    return '<li' + (a && a.missing ? ' class="missing" title="Epic-Name nicht gefunden"' : "") + ">" + esc(name) + (a && a.missing ? " (nicht gefunden)" : "") +
      '<button class="lb-x" type="button" data-admin="' + esc(name) + '" data-on="0" aria-label="' + esc(name) + ' als Admin entfernen">×</button></li>';
  }).join("") : '<li class="hint" style="border:0;background:none;padding-left:0">Noch keine</li>';
  $("log").innerHTML = s.log.length ? s.log.map((e) => '<li class="' + (e.bad ? "bad" : "") + '"><time>' + time(e.at) + "</time>" + esc(e.text) + "</li>").join("") : '<li class="hint">Noch nichts</li>';
  for (const sel of document.querySelectorAll("[data-setting]")) {
    if (document.activeElement !== sel) sel.value = String(s.settings[sel.dataset.setting]);
  }
  for (const b of document.querySelectorAll("[data-action]")) b.disabled = !s.online;
  const sc = s.online && st.showcase;
  $("show-stop").hidden = !sc;
  $("show-at").textContent = sc ? "Läuft: " + sc.index + "/" + sc.total + (sc.name ? " – " + sc.name : "") : "";
  $("debug-link").hidden = !s.debugAt;
  $("debug-at").textContent = s.debugAt ? "(" + time(s.debugAt.at) + ")" : "";
  $("debug-link").title = s.debugAt && s.debugAt.reason ? s.debugAt.reason : "";
}
async function saveSettings(changes, done) {
  try {
    const res = await post("/admin/lobbybot/settings", changes);
    if (state) { state.settings = res.settings; draw(); }
    say(done);
  } catch (err) { say(err.message, true); }
}
function setAdmin(name, on) {
  const list = (state && state.settings.admins) || [];
  const rest = list.filter((n) => n.toLowerCase() !== name.toLowerCase());
  saveSettings({ admins: on ? rest.concat([name]) : rest }, on ? name + " ist jetzt Admin." : name + " ist kein Admin mehr.");
}
function setDefault(kind, id, styles) {
  const d = Object.assign({}, (state && state.settings.defaults) || {});
  const ds = Object.assign({}, (state && state.settings.defaultStyles) || {});
  d[kind] = id;
  if (kind in ds || styles) ds[kind] = styles || [];
  saveSettings({ defaults: d, defaultStyles: ds }, id ? "Als Standard gespeichert." : "Standard entfernt.");
}
async function load() {
  try {
    const res = await fetch("/admin/lobbybot/state", { cache: "no-store" });
    if (res.redirected || !res.ok) throw new Error("Status " + res.status);
    state = await res.json();
    draw();
  } catch (err) {
    $("online").textContent = "Status nicht abrufbar: " + err.message;
  }
}
let sayTimer = null;
function say(text, bad) {
  const el = $("msg");
  el.textContent = text;
  el.classList.toggle("bad", !!bad);
  clearTimeout(sayTimer);
  sayTimer = setTimeout(() => { el.textContent = ""; }, bad ? 7000 : 3500);
}
async function command(body, label) {
  try {
    await post("/admin/lobbybot/command", body);
    say(label + " – gesendet.");
    setTimeout(load, 1200);
  } catch (err) { say(err.message, true); }
}
const LABELS = { addFriend: "Freundschaftsanfrage", acceptFriend: "Annehmen", removeFriend: "Entfernen", join: "Zu dir kommen", invite: "Einladung", copy: "Outfit kopieren", clearEmote: "Emote stoppen", leave: "Gruppe verlassen", debug: "Debug-Stand", kick: "Kicken", promote: "Leiter übergeben", showcase: "Neuheiten-Schau", stopShowcase: "Schau beenden", random: "Zufall", mirror: "Spiegeln", stopMirror: "Spiegeln beenden" };
// What a click on a cosmetic does (select "Klick auf ein Ergebnis"): wear it, make it standard,
// both, or (emotes) make it the greeting emote.
function useItem(kind, id, label, styles) {
  const mode = $("clickmode").value;
  if (mode === "greet") {
    if (kind !== "emote") return say("Als Begrüßung geht nur ein Emote.", true);
    return saveSettings({ greetEmote: id }, "Begrüßungs-Emote gespeichert.");
  }
  const st = ONCE[kind] ? undefined : styles || [];
  // Emoticons aren't part of the standard loadout.
  if (mode !== "wear" && kind !== "emoji") setDefault(kind, id, st);
  if (mode === "default" && kind === "emoji") say("Emoticons gehören nicht zum Standard-Loadout.", true);
  if (mode !== "default") command({ action: "cosmetic", kind, id, styles: st }, label || id);
}
async function toggleFavorite(it) {
  const on = !isFav(it);
  try {
    const res = await post("/admin/lobbybot/favorite", { kind: it.kind, id: it.id, styles: it.styles || [], name: it.name || null, on });
    state.favorites = res.favorites;
    draw();
    say(on ? "Als Favorit gemerkt." : "Aus den Favoriten entfernt.");
  } catch (err) { say(err.message, true); }
}
document.addEventListener("click", (e) => {
  const fav = e.target.closest("[data-fav]");
  if (fav) { const it = itemOf(fav.dataset.fav); return it && toggleFavorite(it); }
  const w = e.target.closest("[data-wear]");
  if (w) { const it = itemOf(w.dataset.wear); return it && useItem(it.kind, it.id, it.name, it.styles); }
  if (e.target.closest("[data-cleargreet]")) return saveSettings({ greetEmote: null }, "Begrüßungs-Emote entfernt.");
  const b = e.target.closest("[data-action]");
  if (b) {
    const action = b.dataset.action;
    const kind = action === "showcase" ? $("showkind").value : action === "random" ? $("randkind").value : null;
    return command(kind == null ? { action } : { action, kind }, LABELS[action]);
  }
  const m = e.target.closest("[data-member]");
  if (m) return command({ action: m.dataset.do, member: m.dataset.member }, LABELS[m.dataset.do]);
  const f = e.target.closest("[data-friend]");
  if (f) {
    // Removing a friend needs a second click within 4 s (no browser dialog).
    if (f.hasAttribute("data-confirm") && armed !== f.dataset.friend) {
      armed = f.dataset.friend;
      draw();
      setTimeout(() => { armed = null; if (state) draw(); }, 4000);
      return;
    }
    armed = null;
    return command({ action: f.dataset.do, id: f.dataset.friend }, LABELS[f.dataset.do]);
  }
  const a = e.target.closest("[data-admin]");
  if (a) return setAdmin(a.dataset.admin, a.dataset.on === "1");
  const x = e.target.closest("[data-clear]");
  if (x) return setDefault(x.dataset.clear, null);
  const c = e.target.closest("[data-cosmetic]");
  if (c) {
    const item = found.find((i) => i.id === c.dataset.cosmetic);
    if (!item) return;
    picked = { kind: c.dataset.kind, item, styles: [] };
    for (const b of $("results").children) b.classList.toggle("on", b === c);
    drawStyles();
    return apply();
  }
  const o = e.target.closest("[data-channel]");
  if (o && picked) {
    picked.styles[+o.dataset.channel] = +o.dataset.option;
    drawStyles();
    return apply();
  }
});
for (const sel of document.querySelectorAll("[data-setting]")) {
  sel.addEventListener("change", async () => {
    const v = sel.value === "true" ? true : sel.value === "false" ? false : sel.value;
    saveSettings({ [sel.dataset.setting]: v }, "Einstellung gespeichert.");
  });
}
$("addadmin").addEventListener("submit", (e) => {
  e.preventDefault();
  const name = $("adminname").value.trim();
  if (name.length < 2) return;
  setAdmin(name, true);
  $("adminname").value = "";
});
$("take-current").addEventListener("click", () => {
  const me = state && state.status && state.status.me;
  if (!me) return;
  saveSettings({ defaults: { outfit: me.outfit || null, backpack: me.backpack || null, pickaxe: me.pickaxe || null, shoes: me.shoes || null, sidekick: me.sidekick || null, emote: me.emote || null }, defaultStyles: me.styles || {} }, "Aktuelles Loadout ist jetzt Standard.");
});
$("greet").addEventListener("submit", (e) => {
  e.preventDefault();
  const text = $("greettext").value.trim();
  greetShown = { text };
  saveSettings({ greetText: text }, text ? "Begrüßung gespeichert." : "Begrüßungstext entfernt.");
});
$("addfriend").addEventListener("submit", (e) => {
  e.preventDefault();
  const name = $("friendname").value.trim();
  if (name.length < 2) return;
  command({ action: "addFriend", name }, "Anfrage an " + name);
  $("friendname").value = "";
});
// The last search results and the picked cosmetic with its chosen styles (option index per channel).
let found = [];
let picked = null;
const pickedStyles = () => {
  const n = picked.item.styles.length;
  const styles = Array.from({ length: n }, (_, i) => picked.styles[i] || 0);
  while (styles.length && styles[styles.length - 1] === 0) styles.pop();
  return styles;
};
function apply() {
  const styles = ONCE[picked.kind] ? undefined : pickedStyles();
  const label = picked.item.name + (styles && styles.length ? " (" + picked.item.styles.map((ch, i) => (ch.options[styles[i] || 0] || {}).name).join(", ") + ")" : "");
  useItem(picked.kind, picked.item.id, label, styles);
}
function drawStyles() {
  const box = $("styles");
  const channels = picked && !ONCE[picked.kind] ? picked.item.styles.filter((ch) => ch.options.length > 1) : [];
  box.hidden = !channels.length;
  box.innerHTML = !channels.length ? "" : picked.item.styles.map((ch, i) => ch.options.length < 2 ? "" :
      '<div class="lb-subhead"><h3>' + esc(picked.item.name) + " · " + esc(ch.name) + '</h3></div><div class="lb-tiles">' +
      ch.options.map((opt, j) => '<button class="lb-tile' + ((picked.styles[i] || 0) === j ? " on" : "") + '" type="button" data-channel="' + i + '" data-option="' + j + '" title="' + esc(opt.name) + '">' +
        (opt.image ? '<img src="' + esc(opt.image) + '" alt="" loading="lazy">' : '<span class="lb-ph"></span>') + "<span>" + esc(opt.name) + "</span></button>").join("") + "</div>").join("");
}
$("search").addEventListener("submit", async (e) => {
  e.preventDefault();
  const kind = $("kind").value;
  const q = $("q").value.trim();
  if (q.length < 2) return;
  $("results").innerHTML = '<span class="hint">Suche …</span>';
  try {
    const res = await fetch("/admin/lobbybot/cosmetics?" + new URLSearchParams({ q, kind }));
    const items = await res.json();
    found = items;
    picked = null;
    drawStyles();
    $("results").innerHTML = items.length ? items.map((c) =>
      '<button class="lb-tile" type="button" data-cosmetic="' + esc(c.id) + '" data-kind="' + kind + '" title="' + esc(c.name) + '">' +
      (c.icon ? '<img src="' + esc(c.icon) + '" alt="" loading="lazy">' : '<span class="lb-ph"></span>') + "<span>" + esc(c.name) + "</span></button>").join("") : '<span class="hint">Nichts gefunden.</span>';
  } catch { $("results").innerHTML = '<span class="hint">Suche fehlgeschlagen.</span>'; }
});
// Foldable parts (favorites open, history closed by default); the browser remembers each one.
for (const box of document.querySelectorAll("[data-fold]")) {
  const key = box.dataset.fold;
  try { const saved = localStorage.getItem(key); if (saved) box.open = saved === "1"; } catch {}
  box.addEventListener("toggle", () => { try { localStorage.setItem(key, box.open ? "1" : "0"); } catch {} });
}
let timer = null;
const start = () => { if (!timer) timer = setInterval(load, 4000); };
const stop = () => { clearInterval(timer); timer = null; };
document.addEventListener("visibilitychange", () => { if (document.hidden) stop(); else { load(); start(); } });
load();
start();
})();
`;
