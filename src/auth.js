// Owner login with passkeys (WebAuthn), sessions, the access settings and the passkey reset.
//
// - Only the owner logs in. Passkeys are stored in D1 (auth_credentials); a login creates a session
//   (auth_sessions, cookie __Host-mb_session, 30 days). Visitors never get a cookie.
// - The settings (site_settings, key "site") say whether the whole site needs a login (global),
//   otherwise which areas (AREAS) do, and which start page boxes (BOXES) only the owner sees. They
//   are cached per worker instance for a minute, so visitors cost no extra D1 read most of the time.
// - A new passkey needs a session or a short-lived "grant" cookie. A grant comes from the setup
//   secret (secret AUTH_SETUP_TOKEN, for the first passkey and as the last way back in) or from a
//   one-time reset link that is sent to the owner's Discord channel (secret DISCORD_WEBHOOK_URL,
//   shared with the scrobble watchdog). Using a grant logs out every other session.
// - Challenges are signed with a key kept in D1 instead of being stored, so requests from strangers
//   cause no D1 writes. A challenge is only written down once it was used, so it can't be replayed.
//
// No WebAuthn library: the attestation is "none", so all that is needed is a small CBOR reader for
// the public key and WebCrypto for the signatures (ES256, EdDSA, RS256).

import { postToDiscord, webhookUrl } from "./watchdog.js";
import { adminPage, loginPage, resetPage, statusPage } from "./admin.js";
import { qrSvg } from "./qr.js";
import { getStatus } from "./status.js";
import { localOffset, USER_NAME } from "./music.js";
import { linkRepo, refreshRepoNow } from "./github.js";
import { fortniteLive, getFortnite, refreshFortnite, setFortniteRuns, touchFortniteLive } from "./fortnite.js";
import { fixPage } from "../scripts/lib/fix-page.mjs";
import { lobbybotAdmin } from "./lobbybot.js";
import { coversPage, linksPage, recapInfo, recapsPage } from "./admin-tools.js";
import { setCoverByHand, songKey, storedCovers } from "./covers.js";
import { coverFromInput, coverPath } from "./now.js";
import { sendWeeklyRecapNow, weeklyRecapFor } from "./weekly.js";
import { monthlyRecapFor, sendMonthlyRecapNow } from "./monthly.js";

const SESSION_COOKIE = "__Host-mb_session";
const GRANT_COOKIE = "__Host-mb_grant";
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const CHALLENGE_MS = 5 * 60 * 1000;
const GRANT_MS = 10 * 60 * 1000;
const RESET_MS = 15 * 60 * 1000;
const RESET_COOLDOWN_MS = 10 * 60 * 1000;
const SETTINGS_TTL_MS = 60 * 1000;
// last_seen of a session is written at most once an hour.
const TOUCH_MS = 60 * 60 * 1000;
const MAX_BODY = 16 * 1024;
const MAX_ADMIN_BODY = 256 * 1024;
const MAX_PASSKEYS = 20;
// Fixed user handle: there is only one account.
const USER_ID = new TextEncoder().encode("mikubeam-owner");

// Areas that can be put behind the login one by one (when the global switch is off).
export const AREAS = [
  { id: "mods", label: "Mods", hint: "/mods und der Release-Feed /feed.xml" },
  { id: "vpm", label: "VRChat / VPM", hint: "/vpm" },
  { id: "music", label: "Musik-Statistik", hint: "/music, Jahresrückblicke und alle Song-, Künstler- und Stimmenseiten" },
  { id: "music-details", label: "Nur Song-, Künstler- und Stimmenseiten", hint: "/music/song/…, /music/artist/…, /music/voice/…" },
  { id: "fortnite", label: "Fortnite", hint: "/fortnite" },
  { id: "transit", label: "GTA 6 Transit", hint: "/gta6-transit" },
];

// Start page boxes that can be hidden from visitors (the owner still sees them).
export const BOXES = [
  { id: "now", label: "Jetzt-Box", hint: "Musik, Stream und Spiele gerade" },
  { id: "topSongs", label: "Top-Songs", hint: "inklusive Streak" },
  { id: "topGames", label: "Top-Spiele" },
  { id: "fortnite", label: "Fortnite-Box" },
  { id: "counter", label: "Besucherzähler", hint: "zählt im Hintergrund weiter" },
];

const AREA_IDS = new Set(AREAS.map((a) => a.id));
const BOX_IDS = new Set(BOXES.map((b) => b.id));
const DEFAULT_SETTINGS = Object.freeze({
  global: false, areas: [], hidden: [], pauseFrom: 0, pauseUntil: 0, blockGames: [], blockSongs: [],
  coverEpoch: 0, noticeText: "", noticeLink: "", noticeUntil: 0,
});
// "Hide music and games for …" on /admin.
export const PAUSE_HOURS = [1, 3, 8, 24];
// "Show the status text for …" on /admin (0 = until removed).
const NOTICE_DAYS = [1, 3, 7, 14, 30];
const BLOCK_MAX = 100;

const SETUP = [
  "CREATE TABLE IF NOT EXISTS auth_credentials (id TEXT PRIMARY KEY, name TEXT NOT NULL, jwk TEXT NOT NULL, alg INTEGER NOT NULL, sign_count INTEGER NOT NULL DEFAULT 0, transports TEXT, created INTEGER NOT NULL, last_used INTEGER)",
  "CREATE TABLE IF NOT EXISTS auth_sessions (hash TEXT PRIMARY KEY, device TEXT, created INTEGER NOT NULL, last_seen INTEGER NOT NULL, expires INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS auth_tokens (hash TEXT PRIMARY KEY, purpose TEXT NOT NULL, expires INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS site_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS uploaded_icons (hash TEXT PRIMARY KEY, ext TEXT NOT NULL, mime TEXT NOT NULL, data TEXT NOT NULL, name TEXT, added INTEGER NOT NULL)",
];

// Runs a query; on first use of a fresh database the tables are created and it is tried once more.
async function withTables(db, query) {
  try {
    return await query();
  } catch (err) {
    if (!/no such table/i.test(err.message)) throw err;
    await db.batch(SETUP.map((sql) => db.prepare(sql)));
    return query();
  }
}

// ---------- small helpers ----------

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function b64url(bytes) {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(str) {
  try {
    const s = String(str ?? "").replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(s + "===".slice((s.length + 3) % 4));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    fail("Ungültige Passkey-Daten.");
  }
}

const random = (n) => crypto.getRandomValues(new Uint8Array(n));

async function sha256(data) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", typeof data === "string" ? encoder.encode(data) : data));
}

const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const hashHex = async (value) => hex(await sha256(value));

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

class AuthError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}
const fail = (message, status = 400) => {
  throw new AuthError(message, status);
};

function readCookie(request, name) {
  for (const part of (request.headers.get("cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

const cookie = (name, value, maxAgeMs) =>
  `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${Math.max(0, Math.floor(maxAgeMs / 1000))}`;

function json(data, status = 200, cookies = []) {
  const headers = new Headers({ "content-type": "application/json", "cache-control": "no-store" });
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(JSON.stringify(data), { status, headers });
}

function redirect(location, cookies = []) {
  const headers = new Headers({ location, "cache-control": "no-store" });
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(null, { status: 303, headers });
}

// Only paths on this site ("/music", not "//evil.example", "/\evil.example", or control chars).
export function safeNext(value, fallback = "/admin") {
  const next = String(value ?? "");
  return /^\/(?![/\\])[^\s\u0000-\u001f\u007f]*$/.test(next) && !next.startsWith("/login") && !next.startsWith("/auth/") ? next : fallback;
}

// "Windows · Chrome", "iPhone · Safari" – a name for new passkeys and the session list.
function deviceLabel(ua = "") {
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android"
    : /Windows/.test(ua) ? "Windows" : /Mac OS X|Macintosh/.test(ua) ? "Mac" : /CrOS/.test(ua) ? "ChromeOS"
      : /Linux/.test(ua) ? "Linux" : "Gerät";
  const browser = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox"
    : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  return `${os} · ${browser}`;
}

// ---------- signed values (challenges, grants) ----------

let signingKey = null;

// HMAC key created once and kept in D1, so no extra secret is needed. Cached per worker instance.
async function getSigningKey(db) {
  if (signingKey) return signingKey;
  const read = () => db.prepare("SELECT value FROM site_settings WHERE key = 'hmac-key'").first("value");
  let value = await withTables(db, read);
  if (!value) {
    await db.prepare("INSERT OR IGNORE INTO site_settings (key, value) VALUES ('hmac-key', ?1)").bind(b64url(random(32))).run();
    value = await read();
  }
  signingKey = await crypto.subtle.importKey("raw", fromB64url(value), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  return signingKey;
}

async function sign(db, payload) {
  const body = b64url(encoder.encode(JSON.stringify(payload)));
  const mac = await crypto.subtle.sign("HMAC", await getSigningKey(db), encoder.encode(body));
  return `${body}.${b64url(mac)}`;
}

// The payload if the signature is right, the purpose matches and it hasn't expired; else null.
async function unsign(db, token, purpose) {
  const [body, mac, extra] = String(token ?? "").split(".");
  if (!body || !mac || extra !== undefined || token.length > 1000) return null;
  try {
    const ok = await crypto.subtle.verify("HMAC", await getSigningKey(db), fromB64url(mac), encoder.encode(body));
    if (!ok) return null;
    const payload = JSON.parse(decoder.decode(fromB64url(body)));
    return payload?.p === purpose && payload.e > Date.now() ? payload : null;
  } catch {
    return null;
  }
}

// Writes a signed value down as used; throws if it already was (replay).
async function markUsed(db, token, expires) {
  try {
    await db.prepare("INSERT INTO auth_tokens (hash, purpose, expires) VALUES (?1, 'used', ?2)").bind(await hashHex(token), expires).run();
  } catch (err) {
    if (/UNIQUE|constraint/i.test(err.message)) fail("Diese Anfrage wurde schon benutzt. Bitte noch einmal versuchen.");
    throw err;
  }
}

// ---------- settings ----------

let settingsCache = null;

// One entry per line, spaces tidied, no duplicates (case ignored).
function cleanList(value) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(value) ? value : String(value ?? "").split(/\r?\n/)) {
    const entry = String(raw ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
    if (!entry || seen.has(entry.toLowerCase())) continue;
    seen.add(entry.toLowerCase());
    out.push(entry);
  }
  return out.slice(0, BLOCK_MAX);
}

const time = (v) => (Number.isSafeInteger(v) && v > 0 ? v : 0);

function normalizeSettings(value) {
  return {
    global: value?.global === true,
    areas: Array.isArray(value?.areas) ? value.areas.filter((a) => AREA_IDS.has(a)) : [],
    hidden: Array.isArray(value?.hidden) ? value.hidden.filter((b) => BOX_IDS.has(b)) : [],
    pauseFrom: time(value?.pauseFrom),
    pauseUntil: time(value?.pauseUntil),
    blockGames: cleanList(value?.blockGames),
    blockSongs: cleanList(value?.blockSongs),
    coverEpoch: time(value?.coverEpoch),
    noticeText: String(value?.noticeText ?? "").replace(/\s+/g, " ").trim().slice(0, 160),
    noticeLink: safeLink(value?.noticeLink),
    noticeUntil: time(value?.noticeUntil),
  };
}

// A link for the status text: http(s) or a path on this site, anything else is dropped.
function safeLink(value) {
  const s = String(value ?? "").trim().slice(0, 300);
  if (/^\/(?![/\\])[^\s\u0000-\u001f\u007f]*$/.test(s)) return s;
  try {
    const u = new URL(s);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : "";
  } catch {
    return "";
  }
}

// The start page's status text, if one is set and not expired: { text, link } or null.
export function activeNotice(settings, now = Date.now()) {
  if (!settings?.noticeText || (settings.noticeUntil && settings.noticeUntil <= now)) return null;
  return { text: settings.noticeText, link: settings.noticeLink || null };
}

// The access settings, or null if they can't be read (then the caller must not guess: a private
// site would otherwise become public during a database hiccup).
const SETTINGS_MAX_STALE_MS = 10 * 60_000;
export async function getSettings(env) {
  if (settingsCache && Date.now() - settingsCache.at < SETTINGS_TTL_MS) return settingsCache.value;
  if (!env.DB) return DEFAULT_SETTINGS;
  try {
    const raw = await withTables(env.DB, () => env.DB.prepare("SELECT value FROM site_settings WHERE key = 'site'").first("value"));
    const value = raw ? normalizeSettings(JSON.parse(raw)) : DEFAULT_SETTINGS;
    settingsCache = { value, at: Date.now() };
    return value;
  } catch (err) {
    console.warn(`Auth settings: ${err.message}`);
    // Bounded stale fallback; fail closed on prolonged D1 outage.
    return settingsCache && Date.now() - settingsCache.at < SETTINGS_MAX_STALE_MS ? settingsCache.value : null;
  }
}

// Changes some settings; the rest is read fresh from D1 (not the cache), so two forms don't undo
// each other.
async function updateSettings(env, changes) {
  const raw = await withTables(env.DB, () => env.DB.prepare("SELECT value FROM site_settings WHERE key = 'site'").first("value"));
  const clean = normalizeSettings({ ...(raw ? JSON.parse(raw) : DEFAULT_SETTINGS), ...changes });
  await withTables(env.DB, () => env.DB.prepare("INSERT INTO site_settings (key, value) VALUES ('site', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(clean)).run());
  settingsCache = { value: clean, at: Date.now() };
}

// Which area a path belongs to: "api" (own tokens, never behind the login), "public" (always
// reachable), one of AREAS, or "site" (start page and everything else).
export function areaOf(pathname) {
  if (pathname.startsWith("/api/") || pathname.startsWith("/1/")) return "api";
  if (pathname === "/datenschutz" || pathname === "/privacy" || pathname === "/favicon.ico") return "public";
  if (/^\/music\/(song|artist|voice)\//.test(pathname)) return "music-details";
  if (pathname === "/music" || pathname.startsWith("/music/")) return "music";
  if (pathname === "/mods" || pathname === "/mods/" || pathname === "/feed.xml") return "mods";
  if (pathname === "/vpm" || pathname === "/vpm/") return "vpm";
  if (pathname === "/fortnite" || pathname.startsWith("/fortnite/")) return "fortnite";
  // /transit is the old address and only redirects (worker.js).
  if (/^\/(gta6-)?transit\/?$/.test(pathname)) return "transit";
  return "site";
}

// "Artist – Title" (also with "-" or "—") → [artist, title]; just "Artist" → [artist, null].
function splitSong(entry) {
  const m = /^(.*?)\s+[–—-]\s+(.+)$/.exec(entry);
  return (m ? [m[1], m[2]] : [entry, null]).map((s) => s && s.toLowerCase().trim());
}

// What visitors must not see of the "right now" box and the top lists (owner's choice on /admin),
// or null when nothing is hidden. The owner, logged in, gets no filter.
//   paused – music and games are hidden right now; inPause(ms) – a song or game from the latest
//   pause, which stays hidden afterwards as "last listened / last played" too.
export function visitorFilter(settings, now = Date.now()) {
  if (!settings) return null;
  const games = new Set(settings.blockGames.map((g) => g.toLowerCase()));
  const artists = new Set();
  const songs = new Set();
  for (const entry of settings.blockSongs) {
    const [artist, track] = splitSong(entry);
    if (track) songs.add(`${artist}\u001f${track}`);
    else artists.add(artist);
  }
  const { pauseFrom, pauseUntil } = settings;
  if (!pauseFrom && !games.size && !artists.size && !songs.size) return null;
  const key = (s) => String(s ?? "").toLowerCase().trim();
  return {
    paused: pauseUntil > now,
    inPause: (ms) => Boolean(pauseFrom && ms && ms >= pauseFrom && ms <= pauseUntil),
    gameBlocked: (name) => games.has(key(name)),
    songBlocked: (artist, track) => artists.has(key(artist)) || songs.has(`${key(artist)}\u001f${key(track)}`),
    // How many more top songs / games to read so the lists still fill up after leaving some out.
    extraSongs: Math.min(20, songs.size + artists.size * 3),
    extraGames: Math.min(20, games.size),
  };
}

export function needsLogin(settings, area) {
  if (area === "api" || area === "public") return false;
  if (settings.global) return true;
  if (area === "music-details") return settings.areas.includes("music") || settings.areas.includes("music-details");
  return settings.areas.includes(area);
}

// ---------- sessions ----------

// The owner's session for this request, or null. Without the cookie this costs nothing.
export async function getSession(request, env, ctx) {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token || token.length > 100 || !env.DB) return null;
  const now = Date.now();
  try {
    const hash = await hashHex(token);
    const row = await withTables(env.DB, () => env.DB.prepare("SELECT hash, device, created, last_seen, expires FROM auth_sessions WHERE hash = ?1").bind(hash).first());
    if (!row || row.expires < now) return null;
    if (now - row.last_seen > TOUCH_MS) {
      ctx?.waitUntil(env.DB.prepare("UPDATE auth_sessions SET last_seen = ?2 WHERE hash = ?1").bind(hash, now).run().catch(() => {}));
    }
    return row;
  } catch (err) {
    console.warn(`Auth session: ${err.message}`);
    return null;
  }
}

async function createSession(env, request) {
  const token = b64url(random(32));
  const now = Date.now();
  await env.DB.prepare("INSERT INTO auth_sessions (hash, device, created, last_seen, expires) VALUES (?1, ?2, ?3, ?3, ?4)")
    .bind(await hashHex(token), deviceLabel(request.headers.get("user-agent") || ""), now, now + SESSION_MS).run();
  return cookie(SESSION_COOKIE, token, SESSION_MS);
}

// ---------- WebAuthn ----------

// Minimal CBOR reader (definite lengths only, which is what authenticators send).
export function readCbor(bytes, start = 0) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = start;
  const need = (n) => {
    if (pos + n > bytes.length) fail("Ungültige Passkey-Daten (CBOR zu kurz).");
  };
  const length = (info) => {
    if (info < 24) return info;
    const size = { 24: 1, 25: 2, 26: 4, 27: 8 }[info];
    if (!size) fail("Ungültige Passkey-Daten (CBOR-Länge).");
    need(size);
    const v = size === 1 ? view.getUint8(pos) : size === 2 ? view.getUint16(pos) : size === 4 ? view.getUint32(pos) : Number(view.getBigUint64(pos));
    pos += size;
    return v;
  };
  const item = (depth) => {
    if (depth > 16) fail("Ungültige Passkey-Daten (CBOR zu tief).");
    need(1);
    const head = bytes[pos++];
    const major = head >> 5;
    const info = head & 31;
    if (major === 7) {
      if (info === 20) return false;
      if (info === 21) return true;
      if (info === 22 || info === 23) return null;
      if (info === 25) { need(2); pos += 2; return NaN; }
      if (info === 26) { need(4); const v = view.getFloat32(pos); pos += 4; return v; }
      if (info === 27) { need(8); const v = view.getFloat64(pos); pos += 8; return v; }
      fail("Ungültige Passkey-Daten (CBOR-Typ).");
    }
    const n = length(info);
    switch (major) {
      case 0: return n;
      case 1: return -1 - n;
      case 2: { need(n); const v = bytes.subarray(pos, pos + n); pos += n; return v; }
      case 3: { need(n); const v = decoder.decode(bytes.subarray(pos, pos + n)); pos += n; return v; }
      case 4: { if (n > bytes.length - pos) fail("Ungültige Passkey-Daten (CBOR-Länge)."); const a = []; for (let i = 0; i < n; i++) a.push(item(depth + 1)); return a; }
      case 5: { if (n * 2 > bytes.length - pos) fail("Ungültige Passkey-Daten (CBOR-Länge)."); const m = new Map(); for (let i = 0; i < n; i++) { const k = item(depth + 1); m.set(k, item(depth + 1)); } return m; }
      default: return item(depth + 1); // tag: just the tagged value
    }
  };
  const value = item(0);
  return { value, end: pos };
}

function parseAuthData(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 37) fail("Ungültige Passkey-Daten (authData).");
  const flags = bytes[32];
  const out = {
    rpIdHash: bytes.subarray(0, 32),
    up: !!(flags & 0x01),
    uv: !!(flags & 0x04),
    signCount: new DataView(bytes.buffer, bytes.byteOffset + 33, 4).getUint32(0),
  };
  if (flags & 0x40) {
    if (bytes.length < 55) fail("Ungültige Passkey-Daten (authData).");
    const idLength = (bytes[53] << 8) | bytes[54];
    if (!idLength || idLength > 1023 || bytes.length < 55 + idLength) fail("Ungültige Passkey-Daten (authData).");
    out.credentialId = bytes.subarray(55, 55 + idLength);
    out.coseKey = readCbor(bytes, 55 + idLength).value;
  }
  return out;
}

// COSE public key → { alg, jwk } for WebCrypto.
export function coseToJwk(key) {
  if (!(key instanceof Map)) fail("Ungültiger Schlüssel.");
  const kty = key.get(1);
  const alg = key.get(3);
  const isBytes = (v, min, max = min) => v instanceof Uint8Array && v.length >= min && v.length <= max;
  if (kty === 2 && alg === -7 && key.get(-1) === 1) {
    const x = key.get(-2);
    const y = key.get(-3);
    if (!isBytes(x, 32) || !isBytes(y, 32)) fail("Ungültiger Schlüssel.");
    return { alg, jwk: { kty: "EC", crv: "P-256", x: b64url(x), y: b64url(y) } };
  }
  if (kty === 1 && (alg === -8 || alg === -19) && key.get(-1) === 6) {
    const x = key.get(-2);
    if (!isBytes(x, 32)) fail("Ungültiger Schlüssel.");
    return { alg: -8, jwk: { kty: "OKP", crv: "Ed25519", x: b64url(x) } };
  }
  if (kty === 3 && alg === -257) {
    const n = key.get(-1);
    const e = key.get(-2);
    if (!isBytes(n, 256, 1024) || !isBytes(e, 1, 16)) fail("Ungültiger Schlüssel.");
    return { alg, jwk: { kty: "RSA", n: b64url(n), e: b64url(e), alg: "RS256" } };
  }
  fail("Dieser Passkey-Typ wird nicht unterstützt.");
}

const ALGORITHMS = {
  [-7]: { importAs: { name: "ECDSA", namedCurve: "P-256" }, verifyAs: { name: "ECDSA", hash: "SHA-256" } },
  [-8]: { importAs: { name: "Ed25519" }, verifyAs: { name: "Ed25519" } },
  [-257]: { importAs: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, verifyAs: { name: "RSASSA-PKCS1-v1_5" } },
};

async function importPublicKey(jwk, alg) {
  const a = ALGORITHMS[alg];
  if (!a) fail("Dieser Passkey-Typ wird nicht unterstützt.");
  try {
    return await crypto.subtle.importKey("jwk", jwk, a.importAs, false, ["verify"]);
  } catch {
    fail("Ungültiger Schlüssel.");
  }
}

// ECDSA signatures come DER-encoded; WebCrypto wants r and s as two 32-byte numbers.
export function derToRaw(sig) {
  if (!(sig instanceof Uint8Array) || sig.length < 8 || sig[0] !== 0x30) fail("Ungültige Signatur.");
  let pos = 1;
  let seqLen = sig[pos++];
  if (seqLen & 0x80) {
    const n = seqLen & 0x7f;
    if (!n || n > 2 || pos + n > sig.length) fail("Ungültige Signatur.");
    seqLen = 0;
    for (let i = 0; i < n; i++) seqLen = (seqLen << 8) | sig[pos++];
  }
  if (pos + seqLen !== sig.length) fail("Ungültige Signatur.");
  const int = () => {
    if (pos + 2 > sig.length || sig[pos++] !== 0x02) fail("Ungültige Signatur.");
    const len = sig[pos++];
    if (!len || pos + len > sig.length) fail("Ungültige Signatur.");
    let v = sig.subarray(pos, pos + len);
    pos += len;
    if (v[0] & 0x80) fail("Ungültige Signatur.");
    if (v.length > 1 && v[0] === 0) v = v.subarray(1);
    if (!v.length || v.length > 32) fail("Ungültige Signatur.");
    const out = new Uint8Array(32);
    out.set(v, 32 - v.length);
    return out;
  };
  const raw = concat(int(), int());
  if (pos !== sig.length) fail("Ungültige Signatur.");
  return raw;
}

// Checks clientDataJSON (type, origin, our signed challenge) and returns the challenge token.
async function checkClientData(db, clientDataJSON, type, origin, purpose) {
  let data;
  try {
    data = JSON.parse(decoder.decode(clientDataJSON));
  } catch {
    fail("Ungültige Passkey-Daten (clientData).");
  }
  if (data?.type !== type) fail("Falscher Passkey-Vorgang.");
  if (data.origin !== origin || data.crossOrigin === true) fail("Falsche Herkunft der Anfrage.");
  const token = decoder.decode(fromB64url(data.challenge));
  const payload = await unsign(db, token, purpose);
  if (!payload) fail("Die Anfrage ist abgelaufen. Bitte noch einmal versuchen.");
  return { token, payload };
}

async function checkRpId(authData, url) {
  if (!equalBytes(authData.rpIdHash, await sha256(url.hostname))) fail("Passkey gehört zu einer anderen Seite.");
  if (!authData.up || !authData.uv) fail("Der Passkey muss dich bestätigen (PIN, Fingerabdruck o. Ä.).");
}

async function credentials(db) {
  const { results } = await withTables(db, () => db.prepare("SELECT id, name, transports, created, last_used FROM auth_credentials ORDER BY created").all());
  return results;
}

const descriptor = (c) => ({ type: "public-key", id: c.id, ...(c.transports ? { transports: JSON.parse(c.transports) } : {}) });

async function loginOptions(env, url) {
  const db = env.DB;
  const list = await credentials(db);
  if (!list.length) fail("Noch kein Passkey eingerichtet – nutze die Ersteinrichtung.");
  const challenge = await sign(db, { p: "login", n: b64url(random(16)), e: Date.now() + CHALLENGE_MS });
  return {
    challenge: b64url(encoder.encode(challenge)),
    rpId: url.hostname,
    timeout: CHALLENGE_MS,
    userVerification: "required",
    allowCredentials: list.map(descriptor),
  };
}

async function finishLogin(env, request, url, body) {
  const db = env.DB;
  const clientData = fromB64url(body.clientDataJSON);
  const { token, payload } = await checkClientData(db, clientData, "webauthn.get", url.origin, "login");
  const authBytes = fromB64url(body.authenticatorData);
  const authData = parseAuthData(authBytes);
  await checkRpId(authData, url);
  const row = await db.prepare("SELECT id, jwk, alg, sign_count FROM auth_credentials WHERE id = ?1").bind(String(body.id ?? "")).first();
  if (!row) fail("Dieser Passkey ist hier nicht (mehr) eingetragen.");
  const alg = Number(row.alg);
  const key = await importPublicKey(JSON.parse(row.jwk), alg);
  let signature = fromB64url(body.signature);
  if (alg === -7) signature = derToRaw(signature);
  const signed = concat(authBytes, await sha256(clientData));
  if (!(await crypto.subtle.verify(ALGORITHMS[alg].verifyAs, key, signature, signed))) fail("Signatur ungültig.");
  // A counter that goes backwards hints at a cloned security key. Passkeys usually send 0.
  if ((authData.signCount || row.sign_count) && authData.signCount <= row.sign_count) fail("Signaturzähler passt nicht – Passkey möglicherweise kopiert.");
  await markUsed(db, token, payload.e);
  const now = Date.now();
  await db.batch([
    db.prepare("UPDATE auth_credentials SET sign_count = ?2, last_used = ?3 WHERE id = ?1").bind(row.id, authData.signCount, now),
    db.prepare("DELETE FROM auth_tokens WHERE expires < ?1").bind(now),
    db.prepare("DELETE FROM auth_sessions WHERE expires < ?1").bind(now),
  ]);
  return createSession(env, request);
}

// A grant from the setup secret or a reset link: { mode, token, e } or null.
// Also rejects grants already recorded in auth_tokens so a spent grant can't read registerOptions.
async function readGrant(db, request) {
  const token = readCookie(request, GRANT_COOKIE);
  if (!token) return null;
  const payload = await unsign(db, token, "grant");
  if (!payload) return null;
  const hash = await hashHex(token);
  const used = await withTables(db, () => db.prepare("SELECT 1 FROM auth_tokens WHERE hash = ?1").bind(hash).first());
  return used ? null : { ...payload, token };
}

async function registerOptions(env, url, config) {
  const db = env.DB;
  const list = await credentials(db);
  if (list.length >= MAX_PASSKEYS) fail(`Höchstens ${MAX_PASSKEYS} Passkeys.`);
  const challenge = await sign(db, { p: "register", n: b64url(random(16)), e: Date.now() + CHALLENGE_MS });
  const name = String(config.handle || config.name || "owner").replace(/^@/, "");
  return {
    challenge: b64url(encoder.encode(challenge)),
    rp: { id: url.hostname, name: config.meta?.siteName || url.hostname },
    user: { id: b64url(USER_ID), name, displayName: config.name || name },
    pubKeyCredParams: [-8, -7, -257].map((alg) => ({ type: "public-key", alg })),
    timeout: CHALLENGE_MS,
    attestation: "none",
    authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
    excludeCredentials: list.map(descriptor),
  };
}

async function finishRegistration(env, request, url, body, grant) {
  const db = env.DB;
  const clientData = fromB64url(body.clientDataJSON);
  const { token, payload } = await checkClientData(db, clientData, "webauthn.create", url.origin, "register");
  const attestation = readCbor(fromB64url(body.attestationObject)).value;
  if (!(attestation instanceof Map)) fail("Ungültige Passkey-Daten (Attestation).");
  const authData = parseAuthData(attestation.get("authData"));
  await checkRpId(authData, url);
  if (!authData.credentialId || !authData.coseKey) fail("Passkey hat keinen Schlüssel mitgeschickt.");
  if (!(grant && body.replace === true)) {
    const existing = await credentials(db);
    if (existing.length >= MAX_PASSKEYS) fail(`Höchstens ${MAX_PASSKEYS} Passkeys.`);
  }
  const id = b64url(authData.credentialId);
  if (id !== body.id) fail("Passkey-ID passt nicht.");
  const { alg, jwk } = coseToJwk(authData.coseKey);
  await importPublicKey(jwk, alg); // fails here rather than at the next login
  await markUsed(db, token, payload.e);
  if (grant) await markUsed(db, grant.token, grant.e);

  const transports = Array.isArray(body.transports) ? body.transports.filter((t) => typeof t === "string" && t.length < 20).slice(0, 8) : [];
  const name = String(body.name ?? "").trim().slice(0, 60) || deviceLabel(request.headers.get("user-agent") || "");
  const now = Date.now();
  const statements = [
    db.prepare("INSERT INTO auth_credentials (id, name, jwk, alg, sign_count, transports, created) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
      .bind(id, name, JSON.stringify(jwk), alg, authData.signCount, transports.length ? JSON.stringify(transports) : null, now),
  ];
  if (grant) {
    // Setup secret or reset link: everyone else is logged out; on request the old passkeys go too.
    statements.push(db.prepare("DELETE FROM auth_sessions"));
    if (body.replace === true) statements.push(db.prepare("DELETE FROM auth_credentials WHERE id != ?1").bind(id));
  }
  await db.batch(statements).catch((err) => {
    if (/UNIQUE|constraint/i.test(err.message)) fail("Dieser Passkey ist schon eingetragen.");
    throw err;
  });
}

// ---------- setup secret and reset link ----------

const SETUP_WINDOW_MS = 15 * 60 * 1000;
const SETUP_MAX_FAILS = 5;

async function checkSetupSecret(env, url, secret, ctx) {
  const expected = String(env.AUTH_SETUP_TOKEN ?? "");
  if (expected.length < 16) fail("Kein Setup-Secret eingerichtet (AUTH_SETUP_TOKEN, mindestens 16 Zeichen).");
  const db = env.DB;
  const now = Date.now();
  // Atomically reserve an attempt in SQL before checking the secret (prevents concurrent bursts & fail-open).
  let raw;
  try {
    raw = await withTables(db, () => db.prepare(
      `INSERT INTO site_settings (key, value) VALUES ('setup-fail', json_object('count', 1, 'since', ?1, 'alerted', 0))
       ON CONFLICT(key) DO UPDATE SET value = CASE
         WHEN NOT json_valid(site_settings.value) THEN json_object('count', 1, 'since', ?1, 'alerted', 0)
         WHEN json_type(site_settings.value) != 'object' THEN json_object('count', 1, 'since', ?1, 'alerted', 0)
         WHEN (?1 - COALESCE(CAST(json_extract(site_settings.value, '$.since') AS INTEGER), 0)) >= ?2
           THEN json_object('count', 1, 'since', ?1, 'alerted', 0)
         ELSE json_set(site_settings.value, '$.count', COALESCE(CAST(json_extract(site_settings.value, '$.count') AS INTEGER), 0) + 1)
       END
       RETURNING value`
    ).bind(now, SETUP_WINDOW_MS).first("value"));
  } catch {
    fail("Dienst vorübergehend nicht verfügbar.", 503);
  }
  const state = raw ? JSON.parse(raw) : { count: SETUP_MAX_FAILS + 1, since: now, alerted: 0 };
  if (Number(state.count) > SETUP_MAX_FAILS) {
    fail("Zu viele Fehlversuche. Bitte 15 Minuten warten.", 429);
  }
  // Compare digests so the time taken doesn't depend on how much of the secret was right.
  const [a, b] = await Promise.all([sha256(String(secret ?? "")), sha256(expected)]);
  if (!crypto.subtle.timingSafeEqual(a, b)) {
    const webhook = webhookUrl(env);
    const shouldAlert = webhook && Number(state.count) >= 3 && (!state.alerted || now - Number(state.alerted) >= SETUP_WINDOW_MS);
    let claimed = null;
    if (shouldAlert) {
      // Update only $.alerted atomically so concurrent attempts cannot lose their $.count increments.
      claimed = await withTables(db, () => db.prepare(
        `UPDATE site_settings
         SET value = json_set(value, '$.alerted', ?1)
         WHERE key = 'setup-fail'
           AND CASE WHEN json_valid(value) AND json_type(value) = 'object'
             THEN COALESCE(CAST(json_extract(value, '$.count') AS INTEGER), 0) >= 3
               AND (?1 - COALESCE(CAST(json_extract(value, '$.alerted') AS INTEGER), 0)) >= ?2
             ELSE 0 END
         RETURNING value`
      ).bind(now, SETUP_WINDOW_MS).first("value")).catch(() => null);
    }
    if (claimed) {
      const latestCount = Number(JSON.parse(claimed).count) || state.count;
      const alert = postToDiscord(webhook, `⚠️ **Fehlgeschlagene Setup-Secret-Versuche auf ${url.hostname}** (${latestCount} in den letzten 15 Minuten).`, "Setup secret alert").catch(() => {});
      if (ctx) ctx.waitUntil(alert);
      else await alert;
    }
    fail("Setup-Secret falsch.");
  }
  await db.prepare("DELETE FROM site_settings WHERE key = 'setup-fail'").run().catch(() => {});
}

const grantCookie = async (db, mode) =>
  cookie(GRANT_COOKIE, await sign(db, { p: "grant", mode, n: b64url(random(8)), e: Date.now() + GRANT_MS }), GRANT_MS);

const RESET_SENT = "Wenn ein Discord-Kanal eingerichtet ist, liegt dort jetzt ein Link (15 Minuten gültig). Neue Links gibt es höchstens alle 10 Minuten.";

async function requestReset(env, url) {
  const db = env.DB;
  const webhook = webhookUrl(env);
  if (!webhook) return;
  const now = Date.now();
  // Atomically claim the 10-minute cooldown slot so concurrent requests cannot flood Discord or mint extra tokens.
  const claimed = await withTables(db, () => db.prepare(
    `INSERT INTO site_settings (key, value) VALUES ('reset-sent', ?1)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value
     WHERE COALESCE(CAST(site_settings.value AS INTEGER), 0) <= ?2
     RETURNING value`
  ).bind(String(now), now - RESET_COOLDOWN_MS).first("value"));
  if (!claimed) return;
  const token = b64url(random(32));
  await db.prepare("INSERT INTO auth_tokens (hash, purpose, expires) VALUES (?1, 'reset', ?2)").bind(await hashHex(token), now + RESET_MS).run();
  // The token sits after "#", so it never reaches a server log; <…> stops Discord's link preview.
  await postToDiscord(webhook, [
    `🔑 **Passkey-Reset für ${url.hostname}** wurde angefordert.`,
    `Link (15 Minuten gültig, nur einmal nutzbar): <${url.origin}/login/reset#${token}>`,
    "Warst du das nicht? Einfach ignorieren – ohne den Link passiert nichts.",
  ].join("\n"), "Passkey reset");
}

async function redeemReset(env, token) {
  const db = env.DB;
  if (typeof token !== "string" || !token || token.length > 100) fail("Ungültiger Link.");
  // Deleting it on the way makes the link single-use even if it is opened twice at once.
  const hash = await hashHex(token);
  const used = await withTables(db, () => db.prepare("DELETE FROM auth_tokens WHERE hash = ?1 AND purpose = 'reset' AND expires > ?2 RETURNING hash").bind(hash, Date.now()).first());
  if (!used) fail("Der Link ist abgelaufen oder wurde schon benutzt. Fordere auf der Login-Seite einen neuen an.");
}

// ---------- owner tools ----------

// The GitHub repos the site shows (links with a repo), for "refresh now".
const siteRepos = (config) => [...new Set((config.links ?? []).map(linkRepo).filter(Boolean))];

// /admin/music: the listening history page of scripts/fix-ui.mjs, run in the browser. Its modules
// are copied to /generated/fix/ at build time (scripts/admin-assets.mjs); they read and change the
// history through /1/admin/… with the login cookie and ask VocaDB / MusicBrainz directly.
function musicFixPage(origin) {
  const nonce = b64url(random(16));
  const html = fixPage({
    nonce,
    module: true,
    back: "/admin",
    backLabel: "Admin",
    prelude: `import { createClient } from "/generated/fix/scripts/lib/listens-core.mjs";
import { createEndpoints } from "/generated/fix/scripts/lib/fix-endpoints.mjs";
const SITE = location.host;
const SHOWN = 40;
const endpoints = createEndpoints({ client: createClient({ site: location.origin }), shown: SHOWN });
async function call(name, body = {}) {
  if (!Object.hasOwn(endpoints, name)) throw new Error("Unknown action: " + name);
  return endpoints[name](body);
}`,
  });
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-robots-tag": "noindex",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "permissions-policy": "camera=(), microphone=(), geolocation=()",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}' ${origin}/generated/fix/; connect-src 'self' https://vocadb.net https://musicbrainz.org; style-src 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    },
  });
}

// ---------- live links (site_settings key "links", fallback to config.json) ----------

const LINKS_MAX = 100;
const SOCIALS_MAX = 20;
let linksCache = null;

function cleanIcon(value) {
  const s = String(value ?? "").trim().slice(0, 200);
  if (!s) return "";
  if (/^\/(?![/\\])[^\s]*$/.test(s)) return s;
  if (/^https?:\/\//i.test(s)) return safeLink(s);
  return s.replace(/[^a-z0-9._-]/gi, "").slice(0, 48);
}

function cleanTint(value) {
  if (value === true || value === false) return value;
  const s = String(value ?? "").trim();
  return /^#[0-9a-f]{6}$/i.test(s) ? s : undefined;
}

function normalizeLinks(raw) {
  const socials = [];
  for (const s of Array.isArray(raw?.socials) ? raw.socials.slice(0, SOCIALS_MAX) : []) {
    const url = safeLink(s?.url);
    const label = String(s?.label ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
    const icon = cleanIcon(s?.icon);
    if (!url || (!label && !icon)) continue;
    const item = { icon: icon || "link", url, label: label || icon };
    const tint = cleanTint(s?.tint);
    if (tint !== undefined) item.tint = tint;
    socials.push(item);
  }
  const links = [];
  for (const l of Array.isArray(raw?.links) ? raw.links.slice(0, LINKS_MAX) : []) {
    const label = String(l?.label ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
    if (!label) continue;
    if (l?.type === "header") {
      links.push({ type: "header", label });
      continue;
    }
    const url = safeLink(l?.url);
    if (!url) continue;
    const item = { label, url };
    const description = String(l?.description ?? "").replace(/\s+/g, " ").trim().slice(0, 180);
    if (description) item.description = description;
    const icon = cleanIcon(l?.icon);
    if (icon) item.icon = icon;
    if (l?.highlight === true) item.highlight = true;
    const tint = cleanTint(l?.tint);
    if (tint !== undefined) item.tint = tint;
    links.push(item);
  }
  return { socials, links };
}

export async function getLinksConfig(env, fallbackConfig) {
  const fallback = { socials: fallbackConfig?.socials ?? [], links: fallbackConfig?.links ?? [], custom: false };
  if (linksCache && Date.now() - linksCache.at < SETTINGS_TTL_MS) {
    return linksCache.value ?? fallback;
  }
  if (!env.DB) return fallback;
  try {
    const raw = await withTables(env.DB, () => env.DB.prepare("SELECT value FROM site_settings WHERE key = 'links'").first("value"));
    const value = raw ? { ...normalizeLinks(JSON.parse(raw)), custom: true } : null;
    linksCache = { value, at: Date.now() };
    return value ?? fallback;
  } catch (err) {
    console.warn(`Live links: ${err.message}`);
    return linksCache?.value ?? fallback;
  }
}

async function saveLinksConfig(env, raw) {
  const clean = normalizeLinks(raw);
  await withTables(env.DB, () => env.DB.prepare("INSERT INTO site_settings (key, value) VALUES ('links', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(clean)).run());
  const value = { ...clean, custom: true };
  linksCache = { value, at: Date.now() };
  return value;
}

async function resetLinksConfig(env) {
  await withTables(env.DB, () => env.DB.prepare("DELETE FROM site_settings WHERE key = 'links'").run());
  linksCache = { value: null, at: Date.now() };
}

// ---------- uploaded link icons (D1 + Cache API, served at /icon/<hash>.<ext>) ----------

const ICON_MAX_BYTES = 64 * 1024;
const ICON_UPLOAD_BODY = 128 * 1024;
const ICON_CACHE_HEADERS = {
  "cache-control": "public, max-age=31536000, immutable",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  "cross-origin-resource-policy": "same-origin",
};

function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function base64ToBytes(data) {
  return Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
}

export function detectIconFormat(bytes) {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return { ext: "png", mime: "image/png" };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: "jpg", mime: "image/jpeg" };
  }
  if (bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return { ext: "webp", mime: "image/webp" };
  }
  const text = decoder.decode(bytes).trim();
  if (/^(<\?xml[\s\S]*?\?>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(text) && /<\/svg>\s*$/i.test(text)) {
    if (/<!DOCTYPE|<!ENTITY|<!\[CDATA\[|<(?:[a-z0-9_-]+:)?(?:script|foreignObject|iframe|object|embed|animate|set|handler)\b|\bon[a-z]+\s*=|\b(?:xlink:)?href\s*=|url\s*\(|javascript:|vbscript:|data:text\/html/i.test(text)) {
      fail("Das SVG enthält nicht erlaubte Elemente (z. B. Skripte, Referenzen oder Event-Handler).");
    }
    return { ext: "svg", mime: "image/svg+xml" };
  }
  return null;
}

const iconPath = (hash, ext) => `/icon/${hash}.${ext}`;

export async function listUploadedIcons(env) {
  if (!env.DB) return [];
  try {
    const { results } = await withTables(env.DB, () => env.DB.prepare("SELECT hash, ext, mime, name, added FROM uploaded_icons ORDER BY added DESC").all());
    return results.map((r) => ({ ...r, path: iconPath(r.hash, r.ext) }));
  } catch (err) {
    console.warn(`List uploaded icons: ${err.message}`);
    return [];
  }
}

async function saveUploadedIcon(env, body) {
  const raw = String(body?.dataUrl ?? body?.data ?? "").trim();
  if (!raw) fail("Keine Bilddatei empfangen.");
  const comma = raw.startsWith("data:") ? raw.indexOf(",") : -1;
  const b64 = (comma >= 0 ? raw.slice(comma + 1) : raw).replace(/\s+/g, "");
  if (!b64 || !/^[A-Za-z0-9+/]+=*$/.test(b64)) fail("Ungültige Bilddaten.");
  let bytes;
  try {
    bytes = base64ToBytes(b64);
  } catch {
    fail("Bilddaten konnten nicht dekodiert werden.");
  }
  if (!bytes.length) fail("Die Datei ist leer.");
  if (bytes.length > ICON_MAX_BYTES) fail("Icon zu groß (max. 64 KB).");
  const format = detectIconFormat(bytes);
  if (!format) fail("Nur SVG, PNG, WebP oder JPEG sind erlaubt.");
  const hash = (await hashHex(bytes)).slice(0, 16);
  const name = String(body?.name ?? "").replace(/[/\\]/g, "").replace(/\s+/g, " ").trim().slice(0, 80) || `${hash}.${format.ext}`;
  const added = Date.now();
  await withTables(env.DB, () => env.DB.prepare(
    "INSERT OR IGNORE INTO uploaded_icons (hash, ext, mime, data, name, added) VALUES (?1, ?2, ?3, ?4, ?5, ?6)"
  ).bind(hash, format.ext, format.mime, bytesToBase64(bytes), name, added).run());
  const row = await env.DB.prepare("SELECT hash, ext, mime, name, added FROM uploaded_icons WHERE hash = ?1").bind(hash).first();
  return row ? { ...row, path: iconPath(row.hash, row.ext) } : { hash, ext: format.ext, mime: format.mime, name, added, path: iconPath(hash, format.ext) };
}

async function deleteUploadedIcon(env, hash) {
  const id = String(hash ?? "");
  if (!/^[0-9a-f]{16}$/.test(id)) fail("Ungültige Icon-ID.");
  await withTables(env.DB, () => env.DB.prepare("DELETE FROM uploaded_icons WHERE hash = ?1").bind(id).run());
}

export async function serveIcon(pathname, env, ctx) {
  const match = /^\/icon\/([0-9a-f]{16})\.(svg|png|webp|jpg)$/.exec(pathname);
  if (!match || !env.DB) return new Response("Not Found", { status: 404 });
  const [, hash, ext] = match;
  const cache = caches.default;
  const key = new Request(`https://cache.mikubeam.internal/icon/${hash}.${ext}`);
  const hit = await cache.match(key);
  if (hit) return hit;
  const row = await withTables(env.DB, () => env.DB.prepare("SELECT mime, data FROM uploaded_icons WHERE hash = ?1 AND ext = ?2").bind(hash, ext).first());
  if (!row) return new Response("Not Found", { status: 404 });
  const bytes = base64ToBytes(row.data);
  const res = new Response(bytes, { headers: { "content-type": row.mime, ...ICON_CACHE_HEADERS } });
  ctx?.waitUntil(cache.put(key, res.clone()));
  return res;
}

// ---------- routes ----------

export const isAuthPath = (pathname) =>
  pathname === "/login" || pathname.startsWith("/login/") || pathname.startsWith("/auth/") || pathname === "/admin" || pathname.startsWith("/admin/");

async function readBoundedBytes(request, maxBytes) {
  if (Number(request.headers.get("content-length") || 0) > maxBytes) fail("Anfrage zu groß.", 413);
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        fail("Anfrage zu groß.", 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function readJson(request, maxBytes = MAX_BODY) {
  const bytes = await readBoundedBytes(request, maxBytes);
  const text = decoder.decode(bytes);
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    fail("Ungültige Anfrage.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) fail("Ungültige Anfrage.");
  return parsed;
}

// ---------- /admin/covers ----------

const COVERS_LIST = 50;
const COVER_STATE = (row) => (!row ? "missing" : row.checked === Number.MAX_SAFE_INTEGER ? (row.url ? "manual" : "none") : row.url ? "found" : "missing");

// The most played songs without a cover, and the search results for q, each with its stored cover.
// song_totals holds lower() names as its key, so the covers row is looked up by that (an index hit
// per song) while walking the songs from most played down.
async function coversData(env, q) {
  const db = env.DB;
  const tolerate = (promise, empty) => promise.catch((err) => {
    if (/no such table/.test(err.message)) return empty;
    throw err;
  });
  const MANUAL = Number.MAX_SAFE_INTEGER;
  const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const [missingRows, missingTotal, found] = await Promise.all([
    tolerate(db.prepare(`SELECT s.name_artist AS artist, s.name_track AS track, s.plays FROM song_totals s
      JOIN covers c ON c.song = substr(s.artist || '|' || s.track, 1, 400)
      WHERE c.url IS NULL AND c.checked != ?1 ORDER BY s.plays DESC, s.last DESC LIMIT ?2`).bind(MANUAL, COVERS_LIST).all().then((r) => r.results), []),
    tolerate(db.prepare("SELECT COUNT(*) AS n FROM covers WHERE url IS NULL AND checked != ?1").bind(MANUAL).first("n"), 0),
    q ? tolerate(db.prepare(`SELECT name_artist AS artist, name_track AS track, plays FROM song_totals
      WHERE name_artist LIKE ?1 ESCAPE '\\' OR name_track LIKE ?1 ESCAPE '\\' ORDER BY plays DESC, last DESC LIMIT 30`).bind(like).all().then((r) => r.results), []) : [],
  ]);
  const keys = [...new Set(found.map((s) => songKey(s.artist, s.track)))];
  const stored = new Map();
  if (keys.length) {
    const rows = await tolerate(db.prepare(`SELECT song, url, checked FROM covers WHERE song IN (${keys.map((_, i) => `?${i + 1}`).join(", ")})`)
      .bind(...keys).all().then((r) => r.results), []);
    for (const row of rows) stored.set(row.song, row);
  }
  const results = found.map((s) => {
    const row = stored.get(songKey(s.artist, s.track));
    return { ...s, cover: coverPath(row?.url), state: COVER_STATE(row) };
  });
  const missing = missingRows.map((s) => ({ ...s, cover: null, state: "missing" }));
  return { results, missing, missingTotal: Math.max(missingTotal ?? 0, missing.length) };
}

// /login, /login/reset, /admin and the /auth/* + /admin/* actions.
// ui = { config, render(page, { status }) → Response, ...helpers for admin.js }.
export async function handleAuth(request, env, ctx, ui) {
  const url = new URL(request.url);
  const { pathname } = url;
  const { config } = ui;
  if (!env.DB) return new Response("Login needs the D1 database.", { status: 503 });

  if (request.method === "GET" || request.method === "HEAD") {
    const session = await getSession(request, env, ctx);
    // Owner activity for the 5-minute Fortnite checks (fortnite.js), like the other pages (worker.js).
    if (session && request.headers.get("sec-fetch-mode") === "navigate") ctx.waitUntil(touchFortniteLive(env));
    // EXPERIMENT: the lobby bot page and its data (lobbybot.js).
    if (pathname === "/admin/lobbybot" || pathname.startsWith("/admin/lobbybot/")) {
      if (!session) return pathname === "/admin/lobbybot" ? redirect(`/login?next=${encodeURIComponent(pathname)}`) : json({ error: "Nicht angemeldet." }, 401);
      return lobbybotAdmin(request, env, ctx, ui, url);
    }
    if (pathname === "/login") {
      const next = safeNext(url.searchParams.get("next"));
      if (session) return redirect(next);
      const count = (await credentials(env.DB).catch(() => [])).length;
      return ui.render(loginPage(ui, { next, hasPasskeys: count > 0, discord: !!webhookUrl(env) }));
    }
    if (pathname === "/login/reset") return ui.render(resetPage(ui));
    if (pathname === "/admin/status") {
      if (!session) return redirect(`/login?next=${encodeURIComponent("/admin/status")}`);
      return ui.render(statusPage(ui, await getStatus(env, config), { user: USER_NAME }));
    }
    if (pathname === "/admin/music") {
      if (!session) return redirect(`/login?next=${encodeURIComponent("/admin/music")}`);
      return musicFixPage(url.origin);
    }
    if (pathname === "/admin/covers") {
      if (!session) return redirect(`/login?next=${encodeURIComponent("/admin/covers")}`);
      const q = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
      return ui.render(coversPage(ui, { q, ...(await coversData(env, q)), notice: url.searchParams.get("ok"), error: url.searchParams.get("error") }));
    }
    if (pathname === "/admin/recaps") {
      if (!session) return redirect(`/login?next=${encodeURIComponent("/admin/recaps")}`);
      return ui.render(recapsPage(ui, { webhook: !!webhookUrl(env) }));
    }
    if (pathname === "/admin/links") {
      if (!session) return redirect(`/login?next=${encodeURIComponent("/admin/links")}`);
      const [linksData, icons] = await Promise.all([getLinksConfig(env, config), listUploadedIcons(env)]);
      return ui.render(linksPage(ui, { ...linksData, icons }));
    }
    if (pathname === "/admin") {
      if (!session) return redirect(`/login?next=${encodeURIComponent("/admin")}`);
      const [settings, passkeys, sessions, fortnite, liveLinks] = await Promise.all([
        getSettings(env),
        credentials(env.DB),
        env.DB.prepare("SELECT hash, device, created, last_seen, expires FROM auth_sessions WHERE expires > ?1 ORDER BY last_seen DESC").bind(Date.now()).all().then((r) => r.results),
        getFortnite(config, env),
        getLinksConfig(env, config),
      ]);
      return ui.render(adminPage(ui, {
        settings: settings ?? DEFAULT_SETTINGS,
        passkeys,
        sessions,
        current: session.hash,
        notice: url.searchParams.get("ok"),
        error: url.searchParams.get("error"),
        areas: AREAS,
        boxes: BOXES,
        pauseHours: PAUSE_HOURS,
        noticeDays: NOTICE_DAYS,
        repos: siteRepos(liveLinks.custom ? { ...config, links: liveLinks.links } : config),
        hasPresenceToken: Boolean(env.PRESENCE_TOKEN),
        fortnite: config.fortnite?.name
          ? { updated: fortnite?.updated ?? null, error: fortnite?.error ?? null, runsOn: fortnite?.runsOn ?? true, infinite: fortnite?.infinite ?? null }
          : null,
      }));
    }
    return new Response("Not Found", { status: 404 });
  }

  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
  // Cookies are SameSite=Lax already; checking Origin + Sec-Fetch-Site keeps other sites out of every action.
  const secFetchSite = request.headers.get("sec-fetch-site");
  if (request.headers.get("origin") !== url.origin || (secFetchSite && secFetchSite !== "same-origin")) {
    return new Response("Forbidden", { status: 403 });
  }

  try {
    // ----- JSON actions of the login and reset pages -----
    if (pathname === "/auth/login/options") return json(await loginOptions(env, url));
    if (pathname === "/auth/login/verify") {
      const body = await readJson(request);
      const sessionCookie = await finishLogin(env, request, url, body);
      return json({ ok: true, next: safeNext(body.next) }, 200, [sessionCookie]);
    }
    if (pathname === "/auth/setup") {
      const body = await readJson(request);
      await checkSetupSecret(env, url, body.secret, ctx);
      return json({ ok: true }, 200, [await grantCookie(env.DB, "setup")]);
    }
    if (pathname === "/auth/reset/request") {
      await requestReset(env, url).catch((err) => {
        if (err instanceof AuthError) throw err;
        console.warn(`Passkey reset: ${err.message}`);
      });
      return json({ ok: true, message: RESET_SENT });
    }
    if (pathname === "/auth/reset/redeem") {
      const body = await readJson(request);
      await redeemReset(env, body.token);
      return json({ ok: true }, 200, [await grantCookie(env.DB, "reset")]);
    }
    if (pathname === "/auth/register/options" || pathname === "/auth/register/verify") {
      const session = await getSession(request, env, ctx);
      const grant = session ? null : await readGrant(env.DB, request);
      if (!session && !grant) return json({ error: "Nicht angemeldet. Bitte die Seite neu laden." }, 401);
      if (pathname === "/auth/register/options") return json(await registerOptions(env, url, config));
      const body = await readJson(request);
      await finishRegistration(env, request, url, body, grant);
      // With a grant the passkey also logs in right away (all other sessions were just ended).
      const cookies = grant ? [await createSession(env, request), cookie(GRANT_COOKIE, "", 0)] : [];
      return json({ ok: true, next: "/admin" }, 200, cookies);
    }
    if (pathname === "/auth/logout") {
      const token = readCookie(request, SESSION_COOKIE);
      if (token) await env.DB.prepare("DELETE FROM auth_sessions WHERE hash = ?1").bind(await hashHex(token)).run().catch(() => {});
      return redirect("/", [cookie(SESSION_COOKIE, "", 0)]);
    }

    // ----- form actions of /admin (session required) -----
    // EXPERIMENT: commands and settings of the lobby bot (lobbybot.js).
    if (pathname.startsWith("/admin/lobbybot/")) {
      if (!(await getSession(request, env, ctx))) return json({ error: "Nicht angemeldet. Bitte die Seite neu laden." }, 401);
      return lobbybotAdmin(request, env, ctx, ui, url);
    }
    // The "5-min checks" switch on /fortnite: { on } switches, { touch } is activity, {} asks.
    if (pathname === "/admin/fortnite/live") {
      if (!(await getSession(request, env, ctx))) return json({ error: "Not logged in" }, 401);
      const body = await readJson(request);
      return json(await fortniteLive(env, { on: typeof body.on === "boolean" ? body.on : undefined, touch: body.touch === true }));
    }
    // Live links editor: save custom socials/links to D1, reset to config.json, or upload/delete custom icons.
    if (pathname === "/admin/links/save" || pathname === "/admin/links/reset") {
      if (!(await getSession(request, env, ctx))) return json({ error: "Nicht angemeldet. Bitte die Seite neu laden." }, 401);
      if (pathname === "/admin/links/reset") {
        await resetLinksConfig(env);
        return json({ ok: true, socials: config.socials ?? [], links: config.links ?? [], custom: false });
      }
      const body = await readJson(request, MAX_ADMIN_BODY);
      const saved = await saveLinksConfig(env, body);
      return json({ ok: true, ...saved });
    }
    if (pathname === "/admin/links/icon/upload") {
      if (!(await getSession(request, env, ctx))) return json({ error: "Nicht angemeldet. Bitte die Seite neu laden." }, 401);
      const body = await readJson(request, ICON_UPLOAD_BODY);
      const icon = await saveUploadedIcon(env, body);
      return json({ ok: true, icon });
    }
    if (pathname === "/admin/links/icon/delete") {
      if (!(await getSession(request, env, ctx))) return json({ error: "Nicht angemeldet. Bitte die Seite neu laden." }, 401);
      const body = await readJson(request);
      await deleteUploadedIcon(env, body.hash);
      return json({ ok: true });
    }
    if (pathname === "/admin/presence-setup") {
      if (!(await getSession(request, env, ctx))) return json({ error: "Nicht angemeldet. Bitte die Seite neu laden." }, 401);
      if (!env.PRESENCE_TOKEN) fail("Kein PRESENCE_TOKEN gesetzt.");
      const siteUrl = url.origin;
      const deepLink = `phonepresence://setup?url=${encodeURIComponent(siteUrl)}&token=${encodeURIComponent(env.PRESENCE_TOKEN)}`;
      return json({ ok: true, url: siteUrl, deepLink, svg: qrSvg(deepLink) });
    }
    if (pathname.startsWith("/admin/refresh/") || pathname.startsWith("/admin/recap/")) {
      if (!(await getSession(request, env, ctx))) return json({ error: "Nicht angemeldet. Bitte die Seite neu laden." }, 401);
      // Weekly / monthly recap: preview (the Discord message) or send it now.
      if (pathname === "/admin/recap/preview" || pathname === "/admin/recap/send") {
        const { kind, which } = await readJson(request);
        if (!["weekly", "monthly"].includes(kind) || !["current", "last"].includes(which)) fail("Unbekannter Rückblick.");
        const now = Date.now();
        if (pathname === "/admin/recap/send") {
          const recap = await (kind === "weekly" ? sendWeeklyRecapNow(env, which, now) : sendMonthlyRecapNow(env, which, now))
            .catch((err) => fail(err.message));
          return json({ ok: true, info: recapInfo(kind, recap, true) });
        }
        const recap = kind === "weekly" ? await weeklyRecapFor(env, which, now) : await monthlyRecapFor(env.DB, which, now);
        if (!recap) fail("Noch keine Wiedergaben gespeichert.");
        return json({ ok: true, message: recap.message, info: recapInfo(kind, recap) });
      }
      // "Refresh now": one repo per request (each release list costs CPU time), or Fortnite.
      if (pathname === "/admin/refresh/github") {
        const { repo } = await readJson(request);
        const liveLinks = await getLinksConfig(env, config);
        if (!siteRepos(liveLinks.custom ? { ...config, links: liveLinks.links } : config).includes(repo)) fail("Unbekanntes Repo.");
        const stats = await refreshRepoNow(repo, env).catch((err) => fail(`GitHub: ${err.message}`));
        return json({ ok: true, versions: (stats?.versions ?? []).map((v) => (v.mc ? `${v.version} (MC ${v.mc})` : v.version)) });
      }
      if (pathname === "/admin/refresh/fortnite") {
        if (!config.fortnite?.name || !env.FORTNITE_API_KEY) fail("Fortnite ist nicht eingerichtet (config.fortnite + Secret FORTNITE_API_KEY).");
        await refreshFortnite(config, env, Date.now(), { force: true });
        const fn = await getFortnite(config, env);
        if (fn?.error) fail(`Fortnite-API: ${fn.error}`);
        return json({ ok: true, updated: fn?.updated ?? null });
      }
      return new Response("Not Found", { status: 404 });
    }
    if (pathname.startsWith("/admin/")) {
      const session = await getSession(request, env, ctx);
      if (!session) return redirect(`/login?next=${encodeURIComponent("/admin")}`);
      const rawBody = await readBoundedBytes(request, MAX_ADMIN_BODY);
      let form;
      try {
        form = await new Response(rawBody, { headers: { "content-type": request.headers.get("content-type") || "" } }).formData();
      } catch {
        fail("Ungültige Formulardaten.");
      }
      const db = env.DB;
      const done = (ok) => redirect(`/admin?ok=${ok}`);
      if (pathname === "/admin/fortnite/runs") {
        const on = form.get("on") === "1";
        await setFortniteRuns(env, on);
        return done(on ? "runs-on" : "runs-off");
      }
      if (pathname === "/admin/notice") {
        const text = String(form.get("text") ?? "").trim();
        if (form.get("clear") || !text) {
          await updateSettings(env, { noticeText: "", noticeLink: "", noticeUntil: 0 });
          return done("notice-cleared");
        }
        const link = String(form.get("link") ?? "").trim();
        if (link && !safeLink(link)) return redirect("/admin?error=notice-link");
        let until = 0;
        const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(form.get("date") ?? ""));
        const days = Number(form.get("days"));
        if (date) {
          // Until the end of that day, German time.
          const end = Date.UTC(Number(date[1]), Number(date[2]) - 1, Number(date[3]) + 1);
          until = end - localOffset(end);
          if (until <= Date.now()) return redirect("/admin?error=notice-date");
        } else if (NOTICE_DAYS.includes(days)) {
          until = Date.now() + days * 86_400_000;
        }
        await updateSettings(env, { noticeText: text, noticeLink: link, noticeUntil: until });
        return done("notice");
      }
      if (pathname === "/admin/covers/set") {
        const artist = String(form.get("artist") ?? "").trim();
        const track = String(form.get("track") ?? "").trim();
        const q = String(form.get("q") ?? "").trim().slice(0, 100);
        const back = (params) => redirect(`/admin/covers?${new URLSearchParams({ ...params, ...(q ? { q } : {}) })}`);
        if (!artist || !track) return back({});
        const action = form.get("action");
        if (action === "save") {
          const cover = coverFromInput(form.get("url"));
          if (!cover) return back({ error: "url" });
          await setCoverByHand(env, songKey(artist, track), cover);
        } else if (action === "none") {
          await setCoverByHand(env, songKey(artist, track), { url: null });
        } else if (action === "search") {
          await setCoverByHand(env, songKey(artist, track), { remove: true });
        } else {
          return back({});
        }
        // New cache keys for the covers everywhere (each Cloudflare location keeps its own copy).
        await updateSettings(env, { coverEpoch: Date.now() });
        return back({ ok: action === "save" ? "saved" : action });
      }
      if (pathname === "/admin/settings") {
        const shown = new Set(form.getAll("show"));
        await updateSettings(env, {
          global: form.get("global") === "on",
          areas: form.getAll("area"),
          hidden: BOXES.map((b) => b.id).filter((id) => !shown.has(id)),
        });
        return done("saved");
      }
      if (pathname === "/admin/pause") {
        const now = Date.now();
        const current = await getSettings(env);
        if (form.get("stop")) {
          // Ends now; what was played during the pause stays hidden as "last played".
          if (current?.pauseUntil > now) await updateSettings(env, { pauseUntil: now });
          return done("pause-ended");
        }
        const hours = Number(form.get("hours"));
        if (!PAUSE_HOURS.includes(hours)) return done("saved");
        const running = current?.pauseUntil > now;
        await updateSettings(env, { pauseFrom: running ? current.pauseFrom : now, pauseUntil: now + hours * 3_600_000 });
        return done("paused");
      }
      if (pathname === "/admin/blocklist") {
        await updateSettings(env, { blockGames: cleanList(form.get("games")), blockSongs: cleanList(form.get("songs")) });
        return done("saved");
      }
      if (pathname === "/admin/passkey/rename") {
        const name = String(form.get("name") ?? "").trim().slice(0, 60);
        if (name) await db.prepare("UPDATE auth_credentials SET name = ?2 WHERE id = ?1").bind(String(form.get("id")), name).run();
        return done("renamed");
      }
      if (pathname === "/admin/passkey/delete") {
        // Never the last one: without a passkey only the setup secret or a reset link get back in.
        const result = await db.prepare("DELETE FROM auth_credentials WHERE id = ?1 AND (SELECT COUNT(*) FROM auth_credentials) > 1")
          .bind(String(form.get("id"))).run();
        return result.meta.changes ? done("deleted") : redirect("/admin?error=last-passkey");
      }
      if (pathname === "/admin/session/delete") {
        await db.prepare("DELETE FROM auth_sessions WHERE hash = ?1").bind(String(form.get("hash"))).run();
        return form.get("hash") === session.hash ? redirect("/", [cookie(SESSION_COOKIE, "", 0)]) : done("signed-out");
      }
      if (pathname === "/admin/sessions/others") {
        await db.prepare("DELETE FROM auth_sessions WHERE hash != ?1").bind(session.hash).run();
        return done("signed-out");
      }
    }
    return new Response("Not Found", { status: 404 });
  } catch (err) {
    if (err instanceof AuthError) return json({ error: err.message }, err.status || 400);
    console.warn(`Auth ${pathname}: ${err.message}`);
    return json({ error: "Interner Fehler. Bitte später noch einmal versuchen." }, 500);
  }
}
