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
import { sameSecret } from "./presence.js";

// Settings the owner changes on the page; sent to the bot on connect and on every change.
const SETTINGS = {
  // Fortnite only finds a match while the bot sits out (it can't take part in the search). "always"
  // sits out all the time; "onReady" only while someone else is ready or in a match (plus a minute) – sitting out puts a
  // white effect over the bot's outfit.
  sitOut: { values: ["onReady", "always"], fallback: "onReady" },
  // Copy the owner's outfit, backpack and pickaxe whenever they change.
  copyOutfit: { values: [true, false], fallback: false },
  // Who may use the chat commands (!skin, !emote, …); admin commands (!kick, …) always need admin.
  commands: { values: ["owner", "admins", "party", "off"], fallback: "owner" },
  // Whose friend requests are accepted automatically.
  friends: { values: ["owner", "admins", "all"], fallback: "owner" },
  // Whose party invites and join requests are accepted.
  invites: { values: ["owner", "admins", "friends"], fallback: "owner" },
};
const COSMETIC_ID = /^[\w.-]{2,100}$/;
const validName = (n) => n.length >= 2 && n.length <= 40 && !/[\u0000-\u001f\u007f]/.test(n);
const MAX_ADMINS = 25;
// Plus defaults ({ outfit, backpack, pickaxe, emote }: worn on start and in an empty party) and
// admins (Epic names; the bot resolves them).
function cleanSettings(raw) {
  const out = Object.fromEntries(Object.entries(SETTINGS).map(([key, { values, fallback }]) =>
    [key, values.includes(raw?.[key]) ? raw[key] : fallback]));
  out.defaults = Object.fromEntries([...KINDS].map((k) => {
    const id = raw?.defaults?.[k];
    return [k, typeof id === "string" && COSMETIC_ID.test(id) ? id : null];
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
  return out;
}

const ACTIONS = new Set(["join", "invite", "leave", "cosmetic", "clearEmote", "copy", "kick", "promote", "addFriend", "acceptFriend", "removeFriend", "debug"]);
const KINDS = new Set(["outfit", "backpack", "pickaxe", "emote"]);
// Styles: per style channel of the cosmetic (in Fortnite-API's order) the index of the chosen option.
const STYLE_KINDS = new Set(["outfit", "backpack", "pickaxe"]);
const MAX_CHANNELS = 16;
function cleanStyles(raw) {
  if (!Array.isArray(raw)) return [];
  const styles = raw.slice(0, MAX_CHANNELS).map((v) => (Number.isInteger(v) && v >= 0 && v < 256 ? v : 0));
  while (styles.length && styles.at(-1) === 0) styles.pop();
  return styles;
}
const LOG_KEEP = 40;
const MAX_MESSAGE = 64 * 1024;
// Debug snapshots (all party metadata + recent changes) are bigger; only the latest one is kept.
const MAX_DEBUG = 1024 * 1024;

export class LobbyBot extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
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
    if (msg?.type === "debug" && msg.snapshot && typeof msg.snapshot === "object") {
      await this.ctx.storage.put({ debug: JSON.stringify(msg.snapshot), debugAt: { at: Date.now(), reason: String(msg.snapshot.reason ?? "").slice(0, 100) } });
      return;
    }
    if (raw.length > MAX_MESSAGE) return;
    if (msg?.type === "status" && msg.status && typeof msg.status === "object") {
      await this.ctx.storage.put("status", { ...msg.status, at: Date.now() });
    } else if (msg?.type === "log" && msg.text) {
      const log = (await this.ctx.storage.get("log")) ?? [];
      log.unshift({ at: Date.now(), text: String(msg.text).slice(0, 300), bad: msg.bad === true });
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

  // ----- called by the admin routes (RPC) -----
  async getState() {
    const got = await this.ctx.storage.get(["status", "log", "connectedAt", "disconnectedAt", "debugAt"]);
    return {
      online: Boolean(this.socket()),
      status: got.get("status") ?? null,
      log: got.get("log") ?? [],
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
  if (!env.LOBBYBOT || !env.LOBBYBOT_TOKEN) return new Response("Not Found", { status: 404 });
  const auth = request.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token || !(await sameSecret(token, env.LOBBYBOT_TOKEN))) return new Response("Unauthorized", { status: 401 });
  return stub(env).fetch(request);
}

const json = (data, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });

// Search results of Fortnite-API for the cosmetics picker: [{ id, name, icon }], cached for a day.
async function searchCosmetics(q, kind, ctx) {
  const url = `https://fortnite-api.com/v2/cosmetics/br/search/all?${new URLSearchParams({ name: q, matchMethod: "contains", type: kind })}`;
  const cache = caches.default;
  const key = new Request(url + "&_v=2"); // _v: the cached shape (2 = with styles)
  let res = await cache.match(key);
  if (!res) {
    const upstream = await fetch(url, { headers: { "user-agent": "mikubeam.de" }, signal: AbortSignal.timeout(8000) });
    // 404 = nothing found
    const body = upstream.ok ? await upstream.json() : { data: [] };
    const items = (body.data ?? []).slice(0, 48).map((c) => ({
      id: c.id, name: c.name, icon: c.images?.smallIcon ?? c.images?.icon ?? null,
      // Style channels: name and options (name, picture); the index is what the bot sends.
      styles: (c.variants ?? []).slice(0, MAX_CHANNELS).map((v) => ({
        name: v.type || v.channel || "Stil",
        options: (v.options ?? []).slice(0, 64).map((o) => ({ name: o.name || o.tag || "?", image: o.image ?? null })),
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
  if (request.method === "GET") {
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
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") return json({ error: "Ungültige Anfrage." }, 400);
  if (pathname === "/admin/lobbybot/command") {
    if (!ACTIONS.has(body.action)) return json({ error: "Unbekannte Aktion." }, 400);
    const cmd = { action: body.action };
    if (body.action === "cosmetic") {
      if (!KINDS.has(body.kind) || !COSMETIC_ID.test(String(body.id ?? ""))) return json({ error: "Ungültiges Cosmetic." }, 400);
      Object.assign(cmd, { kind: body.kind, id: String(body.id) });
      if (STYLE_KINDS.has(body.kind)) cmd.styles = cleanStyles(body.styles);
    }
    if (body.action === "kick" || body.action === "promote") {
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
  return new Response("Not Found", { status: 404 });
}

// ---------- page ----------

const STYLE = `
  .lb-head { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
  .lb-dot { width: 10px; height: 10px; border-radius: 50%; background: #ff8a8a; flex: none; }
  .lb-dot.on { background: var(--accent); box-shadow: 0 0 0 4px color-mix(in srgb, var(--accent) 25%, transparent); }
  .lb-members { list-style: none; margin: 10px 0 0; padding: 0; display: grid; gap: 8px; }
  .lb-members li { display: flex; gap: 12px; align-items: center; padding: 8px 10px; border-radius: 12px; background: rgba(255, 255, 255, .05); }
  .lb-members img, .lb-icon { width: 44px; height: 44px; border-radius: 8px; background: rgba(255, 255, 255, .08); object-fit: cover; flex: none; }
  .lb-members .who { flex: 1; min-width: 0; }
  .lb-members .who small { display: block; opacity: .65; font-size: .8rem; }
  .lb-loadout { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 10px; }
  .lb-loadout figure { margin: 0; text-align: center; font-size: .72rem; opacity: .85; }
  .lb-loadout img { width: 64px; height: 64px; border-radius: 10px; background: rgba(255, 255, 255, .08); display: block; margin-bottom: 4px; }
  .lb-buttons { display: flex; gap: 8px; flex-wrap: wrap; }
  .lb-search { display: flex; gap: 8px; flex-wrap: wrap; }
  .lb-search input { flex: 1 1 200px; }
  .lb-results { display: grid; grid-template-columns: repeat(auto-fill, minmax(86px, 1fr)); gap: 8px; margin-top: 12px; }
  .lb-results button { font: inherit; font-size: .72rem; color: var(--text); cursor: pointer; padding: 6px; border-radius: 10px;
    background: rgba(255, 255, 255, .06); border: 1px solid rgba(255, 255, 255, .12); display: flex; flex-direction: column; align-items: center; gap: 4px; }
  .lb-results button:hover { border-color: var(--accent); }
  .lb-results img { width: 64px; height: 64px; object-fit: contain; }
  .lb-results button.on, .lb-styles button.on { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 18%, transparent); }
  .lb-styles { margin-top: 14px; padding: 12px; border-radius: 12px; background: rgba(255, 255, 255, .04); }
  .lb-styles .lb-results { margin-top: 6px; }
  .lb-settings { display: grid; gap: 12px; }
  .lb-settings label { display: flex; justify-content: space-between; gap: 12px; align-items: center; flex-wrap: wrap; }
  .lb-settings label > span small { display: block; opacity: .6; font-size: .8rem; }
  .lb-lock { border-color: #ffb36680 !important; }
  .lb-friends { list-style: none; margin: 8px 0 0; padding: 0; }
  .lb-friends li { display: flex; gap: 10px; align-items: center; padding: 7px 0; border-top: 1px solid rgba(255, 255, 255, .08); }
  .lb-friends li:first-child { border-top: 0; }
  .lb-friends .who { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  .lb-friends .dot { width: 8px; height: 8px; border-radius: 50%; background: rgba(255, 255, 255, .25); flex: none; }
  .lb-friends .dot.on { background: var(--accent); }
  .lb-sub { font-weight: 600; margin: 14px 0 0; font-size: .9rem; }
  .lb-slots { display: grid; grid-template-columns: repeat(auto-fill, minmax(110px, 1fr)); gap: 10px; margin-top: 8px; }
  .lb-slot { position: relative; text-align: center; font-size: .78rem; padding: 8px; border-radius: 12px; background: rgba(255, 255, 255, .05); }
  .lb-slot img, .lb-slot .lb-icon { width: 64px; height: 64px; margin: 0 auto 4px; display: block; }
  .lb-slot button { position: absolute; top: 4px; right: 4px; font: inherit; line-height: 1; padding: 2px 7px; border-radius: 99px; cursor: pointer;
    color: var(--text); background: rgba(0, 0, 0, .5); border: 1px solid rgba(255, 255, 255, .2); }
  /* Feedback as a toast at the bottom, visible from every section */
  #msg:not(:empty) { position: fixed; left: 50%; bottom: 20px; transform: translateX(-50%); z-index: 20; max-width: calc(100vw - 32px);
    padding: 8px 16px; border-radius: 99px; background: rgba(10, 14, 20, .92); border: 1px solid rgba(255, 255, 255, .18); }
  .lb-log { list-style: none; margin: 0; padding: 0; font-size: .82rem; max-height: 260px; overflow: auto; }
  .lb-log li { padding: 5px 0; border-top: 1px solid rgba(255, 255, 255, .08); }
  .lb-log li.bad { color: #ff8a8a; }
  .lb-log time { opacity: .55; margin-right: 8px; }
`;

function setupPage(ui, bound) {
  const base = page(ui, {
    path: "/admin/lobbybot",
    title: "Lobby-Bot",
    content: (anim) => `
    ${back(ui, anim, "/admin", "Verwaltung")}
    <h1${anim()}>Lobby-Bot <span style="font-size:.45em;font-weight:500;opacity:.6;vertical-align:middle">Experiment</span></h1>
    <div class="auth"${anim()}>
      <section class="auth-card">
        <h2>Noch nicht eingerichtet</h2>
        <p>${bound ? "Das Secret <code>LOBBYBOT_TOKEN</code> fehlt." : "Der Durable Object <code>LOBBYBOT</code> fehlt in der wrangler.jsonc."} Anleitung im README des Bot-Programms (fortnite-lobbybot).</p>
      </section>
    </div>
    ${ui.renderFooter(ui.config, anim)}`,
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
    content: (anim) => `
    ${back(ui, anim, "/admin", "Verwaltung")}
    <h1${anim()}>Lobby-Bot <span style="font-size:.45em;font-weight:500;opacity:.6;vertical-align:middle">Experiment</span></h1>
    <div class="auth"${anim()}>
      <section class="auth-card">
        <div class="lb-head"><span class="lb-dot" id="dot"></span><strong id="online">Lade …</strong><span class="hint" id="since"></span></div>
        <p class="hint" id="botname"></p>
        <div class="lb-loadout" id="loadout"></div>
        <h2 style="margin-top:16px">Gruppe</h2>
        <ul class="lb-members" id="members"><li class="hint">–</li></ul>
      </section>

      <section class="auth-card">
        <h2>Steuerung</h2>
        <div class="lb-buttons">
          <button class="auth-btn small" type="button" data-action="join" title="Tritt deiner Gruppe bei (oder schickt eine Beitrittsanfrage)">Zu mir kommen</button>
          <button class="auth-btn secondary small" type="button" data-action="invite" title="Lädt dich in die Gruppe des Bots ein">Mich einladen</button>
          <button class="auth-btn secondary small" type="button" data-action="copy" title="Übernimmt dein aktuelles Outfit, Rucksack und Spitzhacke">Mein Outfit kopieren</button>
          <button class="auth-btn secondary small" type="button" data-action="clearEmote">Emote stoppen</button>
          <button class="auth-btn danger small" type="button" data-action="leave">Gruppe verlassen</button>
        </div>
        <p class="hint">Fehlersuche: <button class="auth-btn secondary small" type="button" data-action="debug" title="Der Bot schickt alle Gruppendaten und die letzten Änderungen an die Website – am besten während einer laufenden Suche">Debug-Stand speichern</button>
          <a id="debug-link" href="/admin/lobbybot/debug" target="_blank" rel="noopener" hidden>Letzten ansehen</a> <span id="debug-at"></span></p>
        <p class="auth-msg" id="msg" role="status" aria-live="polite"></p>
      </section>

      <section class="auth-card">
        <h2>Cosmetics</h2>
        <form class="lb-search" id="search">
          <select class="auth-select" id="kind" aria-label="Art">
            <option value="outfit">Outfit</option><option value="backpack">Rücken-Accessoire</option>
            <option value="pickaxe">Spitzhacke</option><option value="emote">Emote</option>
          </select>
          <input type="text" id="q" placeholder="Name, z. B. Renegade Raider" autocomplete="off" aria-label="Suche">
          <button class="auth-btn small" type="submit">Suchen</button>
        </form>
        <p class="row" style="margin-top:10px"><span class="hint">Klick auf ein Ergebnis:</span>
          <select class="auth-select" id="clickmode" aria-label="Klick auf ein Ergebnis">
            <option value="wear">jetzt anziehen</option><option value="default">als Standard setzen</option><option value="both">beides</option>
          </select> <span class="hint">Hat es Stile, kannst du sie darunter wählen.</span></p>
        <div class="lb-results" id="results"></div>
        <div class="lb-styles" id="styles" hidden></div>
      </section>

      <section class="auth-card">
        <h2>Standard-Loadout</h2>
        <p class="hint">Zieht der Bot beim Start an und sobald außer ihm niemand mehr in der Gruppe ist (auch per <code>!default</code>). Leere Plätze bleiben, wie sie sind; ohne Standard-Emote hört ein laufendes auf.</p>
        <div class="lb-slots" id="defaults"></div>
        <p class="row" style="margin-top:12px">
          <button class="auth-btn secondary small" type="button" id="take-current">Aktuelles Loadout des Bots übernehmen</button>
        </p>
      </section>

      <section class="auth-card">
        <h2>Rollen</h2>
        <p><strong>Besitzer:</strong> <span id="owner-name">–</span> <span class="hint">(config.json des Bots)</span></p>
        <p class="lb-sub">Admins</p>
        <ul class="lb-friends" id="admins"><li class="hint">Noch keine</li></ul>
        <form class="lb-search" id="addadmin" style="margin-top:8px">
          <input type="text" id="adminname" placeholder="Epic-Name" maxlength="40" autocomplete="off" aria-label="Epic-Name des Admins">
          <button class="auth-btn small" type="submit">Als Admin hinzufügen</button>
        </form>
        <p class="hint">Admins dürfen je nach Einstellung Chat-Befehle nutzen, dazu immer <code>!leave</code>, <code>!default</code> und als Gruppenleiter <code>!kick</code> / <code>!promote</code> (nicht gegen dich). Bist du nicht in der Gruppe, kopiert der Bot ihr Outfit statt deines. Die Website steuert nur der Besitzer.</p>
      </section>

      <section class="auth-card">
        <h2>Freunde</h2>
        <form class="lb-search" id="addfriend">
          <input type="text" id="friendname" placeholder="Epic-Name" maxlength="40" autocomplete="off" aria-label="Epic-Name">
          <button class="auth-btn small" type="submit">Anfrage senden</button>
        </form>
        <p class="lb-sub" id="incoming-title" hidden>Anfragen an den Bot</p>
        <ul class="lb-friends" id="incoming"></ul>
        <p class="lb-sub" id="outgoing-title" hidden>Gesendet, noch offen</p>
        <ul class="lb-friends" id="outgoing"></ul>
        <p class="lb-sub">Freundesliste</p>
        <ul class="lb-friends" id="friends"><li class="hint">–</li></ul>
      </section>

      <section class="auth-card">
        <h2>Einstellungen</h2>
        <div class="lb-settings">
          <label class="lb-lock"><span><strong>Aussetzen</strong><small>Mit dem Bot in der Gruppe findet Fortnite nur ein Match, solange er aussetzt – mitspielen kann er nicht. Aussetzen legt einen weißen Effekt über sein Outfit, deshalb standardmäßig erst, sobald jemand bereit ist – und bis eine Minute, nachdem keiner mehr bereit und niemand mehr im Match ist.</small></span>
            ${select("sitOut", [["onReady", "sobald jemand bereit ist"], ["always", "immer"]])}</label>
          <label><span>Dein Outfit automatisch kopieren<small>Outfit, Rucksack und Spitzhacke, sobald du sie änderst (bist du nicht in der Gruppe: von einem Admin)</small></span>
            ${select("copyOutfit", [["false", "aus"], ["true", "an"]])}</label>
          <label><span>Chat-Befehle<small>!skin, !emote, !backpack, !pickaxe, !style, !copy, !help … – Stile: !skin renegade raider | checkered</small></span>
            ${select("commands", [["owner", "nur ich"], ["admins", "ich und Admins"], ["party", "alle in der Gruppe"], ["off", "aus"]])}</label>
          <label><span>Freundschaftsanfragen annehmen</span>
            ${select("friends", [["owner", "nur von mir"], ["admins", "von mir und Admins"], ["all", "von allen"]])}</label>
          <label><span>Gruppen-Einladungen annehmen<small>auch Beitrittsanfragen</small></span>
            ${select("invites", [["owner", "nur von mir"], ["admins", "von mir und Admins"], ["friends", "von allen Freunden des Bots"]])}</label>
        </div>
        <p class="hint">Gilt sofort, auch wenn der Bot gerade offline ist (dann beim nächsten Verbinden). Der Bot-Account ist ein eigener Zweit-Account; Epic kann ihn jederzeit einschränken.</p>
      </section>

      <section class="auth-card">
        <h2>Protokoll</h2>
        <ul class="lb-log" id="log"><li class="hint">–</li></ul>
      </section>
    </div>
    ${ui.renderFooter(ui.config, anim)}`,
    script: PAGE_SCRIPT,
  });
  return { ...base, style: base.style + STYLE };
}

// Browser side: polls the state every 4 s while the tab is visible; buttons and settings post JSON.
const PAGE_SCRIPT = String.raw`
(() => {
const $ = (id) => document.getElementById(id);
const icon = (id) => id ? "https://fortnite-api.com/images/cosmetics/br/" + encodeURIComponent(id.toLowerCase()) + "/smallicon.png" : "";
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const time = (ms) => new Date(ms).toLocaleString("de-DE", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
let state = null;
let armed = null;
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
  $("loadout").innerHTML = [["outfit", "Outfit"], ["backpack", "Rücken"], ["pickaxe", "Spitzhacke"], ["emote", "Emote"]]
    .filter(([k]) => me[k]).map(([k, l]) => '<figure><img src="' + icon(me[k]) + '" alt="" loading="lazy"><figcaption>' + l + "</figcaption></figure>").join("");
  const members = (s.online && st.party && st.party.members) || [];
  $("members").innerHTML = members.length ? members.map((m) =>
    "<li>" + (m.outfit ? '<img src="' + icon(m.outfit) + '" alt="" loading="lazy">' : '<span class="lb-icon"></span>') +
    '<span class="who">' + (m.leader ? "👑 " : "") + esc(m.name || m.id) + (m.bot ? ' <span class="tag">Bot</span>' : m.owner ? ' <span class="tag">Du</span>' : m.admin ? ' <span class="tag">Admin</span>' : "") +
    "<small>" + (m.sittingOut ? "sitzt aus" : m.ready ? "bereit" : "nicht bereit") + "</small></span>" +
    (st.party.botIsLeader && !m.bot ? '<button class="auth-btn secondary small" type="button" data-member="' + esc(m.id) + '" data-do="promote">Leiter</button><button class="auth-btn danger small" type="button" data-member="' + esc(m.id) + '" data-do="kick">Kicken</button>' : "") +
    "</li>").join("") : '<li class="hint">' + (s.online ? "Allein in seiner Gruppe" : "–") + "</li>";
  const pending = (s.online && st.pending) || [];
  const row = (p, buttons) => "<li>" + (p.online != null ? '<span class="dot' + (p.online ? " on" : "") + '"></span>' : "") + '<span class="who">' + esc(p.name || p.id) + "</span>" + buttons + "</li>";
  const btn = (action, id, label, cls) => '<button class="auth-btn ' + cls + ' small" type="button" data-friend="' + esc(id) + '" data-do="' + action + '"' + (cls === "danger" ? " data-confirm" : "") + ">" + (cls === "danger" && armed === id ? "Sicher?" : label) + "</button>";
  const incoming = pending.filter((p) => p.incoming);
  const outgoing = pending.filter((p) => !p.incoming);
  $("incoming-title").hidden = !incoming.length;
  $("outgoing-title").hidden = !outgoing.length;
  $("incoming").innerHTML = incoming.map((p) => row(p, btn("acceptFriend", p.id, "Annehmen", "") + btn("removeFriend", p.id, "Ablehnen", "secondary"))).join("");
  $("outgoing").innerHTML = outgoing.map((p) => row(p, btn("removeFriend", p.id, "Zurückziehen", "secondary"))).join("");
  const friends = ((s.online && st.friendList) || []).slice().sort((a, b) => (b.online - a.online) || String(a.name).localeCompare(String(b.name)));
  $("friends").innerHTML = friends.length
    ? friends.map((f) => row({ ...f, name: f.name + (f.owner ? " (du)" : "") }, f.owner ? "" :
        '<button class="auth-btn secondary small" type="button" data-admin="' + esc(f.name) + '" data-on="' + (f.admin ? "0" : "1") + '">' + (f.admin ? "Admin entfernen" : "Zum Admin") + "</button>" +
        btn("removeFriend", f.id, "Entfernen", "danger"))).join("")
    : '<li class="hint">' + (s.online ? "Noch keine Freunde" : "–") + "</li>";
  const d = s.settings.defaults || {};
  $("defaults").innerHTML = [["outfit", "Outfit"], ["backpack", "Rücken"], ["pickaxe", "Spitzhacke"], ["emote", "Emote"]].map(([k, l]) =>
    '<div class="lb-slot">' + (d[k] ? '<img src="' + icon(d[k]) + '" alt="" loading="lazy"><button type="button" data-clear="' + k + '" title="Entfernen" aria-label="' + l + ' entfernen">×</button>' : '<span class="lb-icon"></span>') +
    "<span>" + l + (d[k] ? "" : " – leer") + "</span></div>").join("");
  $("take-current").disabled = !(s.online && st.me);
  $("owner-name").textContent = st.owner || "–";
  const admins = s.settings.admins || [];
  const resolved = new Map((st.admins || []).map((a) => [String(a.name).toLowerCase(), a]));
  $("admins").innerHTML = admins.length ? admins.map((name) => {
    const a = resolved.get(name.toLowerCase());
    return '<li><span class="who">' + esc(name) + (a && a.missing ? ' <span class="hint">– nicht gefunden</span>' : "") + "</span>" +
      '<button class="auth-btn danger small" type="button" data-admin="' + esc(name) + '" data-on="0">Entfernen</button></li>';
  }).join("") : '<li class="hint">Noch keine</li>';
  $("log").innerHTML = s.log.length ? s.log.map((e) => '<li class="' + (e.bad ? "bad" : "") + '"><time>' + time(e.at) + "</time>" + esc(e.text) + "</li>").join("") : '<li class="hint">Noch nichts</li>';
  for (const sel of document.querySelectorAll("[data-setting]")) {
    if (document.activeElement !== sel) sel.value = String(s.settings[sel.dataset.setting]);
  }
  for (const b of document.querySelectorAll("[data-action]")) b.disabled = !s.online;
  $("debug-link").hidden = !s.debugAt;
  $("debug-at").textContent = s.debugAt ? "(" + time(s.debugAt.at) + (s.debugAt.reason ? ", " + s.debugAt.reason : "") + ")" : "";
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
const LABELS = { addFriend: "Freundschaftsanfrage", acceptFriend: "Annehmen", removeFriend: "Entfernen", join: "Zu dir kommen", invite: "Einladung", copy: "Outfit kopieren", clearEmote: "Emote stoppen", leave: "Gruppe verlassen", debug: "Debug-Stand", kick: "Kicken", promote: "Leiter übergeben" };
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-action]");
  if (b) return command({ action: b.dataset.action }, LABELS[b.dataset.action]);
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
  saveSettings({ defaults: { outfit: me.outfit || null, backpack: me.backpack || null, pickaxe: me.pickaxe || null, emote: me.emote || null }, defaultStyles: me.styles || {} }, "Aktuelles Loadout ist jetzt Standard.");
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
  const mode = $("clickmode").value;
  const styles = picked.kind === "emote" ? undefined : pickedStyles();
  const label = picked.item.name + (styles && styles.length ? " (" + picked.item.styles.map((ch, i) => (ch.options[styles[i] || 0] || {}).name).join(", ") + ")" : "");
  if (mode !== "wear") setDefault(picked.kind, picked.item.id, styles);
  if (mode !== "default") command({ action: "cosmetic", kind: picked.kind, id: picked.item.id, styles }, label);
}
function drawStyles() {
  const box = $("styles");
  const channels = picked && picked.kind !== "emote" ? picked.item.styles.filter((ch) => ch.options.length > 1) : [];
  box.hidden = !channels.length;
  box.innerHTML = !channels.length ? "" : '<p class="lb-sub" style="margin-top:0">Stile: ' + esc(picked.item.name) + "</p>" +
    picked.item.styles.map((ch, i) => ch.options.length < 2 ? "" :
      '<p class="hint" style="margin:10px 0 0">' + esc(ch.name) + '</p><div class="lb-results">' +
      ch.options.map((opt, j) => '<button type="button" data-channel="' + i + '" data-option="' + j + '"' + ((picked.styles[i] || 0) === j ? ' class="on"' : "") + ' title="' + esc(opt.name) + '">' +
        (opt.image ? '<img src="' + esc(opt.image) + '" alt="" loading="lazy">' : "") + "<span>" + esc(opt.name) + "</span></button>").join("") + "</div>").join("");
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
      '<button type="button" data-cosmetic="' + esc(c.id) + '" data-kind="' + kind + '" title="' + esc(c.name) + '">' +
      (c.icon ? '<img src="' + esc(c.icon) + '" alt="" loading="lazy">' : "") + "<span>" + esc(c.name) + "</span></button>").join("") : '<span class="hint">Nichts gefunden.</span>';
  } catch { $("results").innerHTML = '<span class="hint">Suche fehlgeschlagen.</span>'; }
});
let timer = null;
const start = () => { if (!timer) timer = setInterval(load, 4000); };
const stop = () => { clearInterval(timer); timer = null; };
document.addEventListener("visibilitychange", () => { if (document.hidden) stop(); else { load(); start(); } });
load();
start();
})();
`;
