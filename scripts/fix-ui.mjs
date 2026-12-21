// A local browser page for correcting the listening history, the same as scripts/listens.mjs but
// with forms instead of copied commands: suspicious songs with their suggested fix, songs
// scripts/vocadb-sync.mjs didn't find on VocaDB, search with rename and delete, the list of
// corrections, and cleaning the whole history.
//
//   $env:SCROBBLE_TOKEN = "…"          (PowerShell; the same token as in the scrobbler apps)
//   node scripts/fix-ui.mjs [--url https://mikubeam.de] [--port 5178] [--no-open]
//
// The token stays in this process: the page only talks to the small JSON endpoints below, which
// call the worker's /1/admin/… API. As anything on this computer (also other websites in the
// browser) can reach 127.0.0.1, the endpoints only answer requests that
//   - name this server in the Host header (127.0.0.1 or localhost; stops DNS rebinding),
//   - carry the secret that is made anew on every start and only written into the page,
//   - are POSTs with content-type application/json (a form on another site cannot send that, and
//     the custom secret header needs a CORS preflight this server never allows).

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createClient } from "./lib/listens-core.mjs";
import { UserError, createEndpoints } from "./lib/fix-endpoints.mjs";
import { fixPage } from "./lib/fix-page.mjs";

const argv = process.argv.slice(2);
const flags = new Map();
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--url" || argv[i] === "--port") flags.set(argv[i], argv[++i]);
  else if (argv[i].startsWith("--")) flags.set(argv[i], true);
}
const site = String(flags.get("--url") ?? "https://mikubeam.de").replace(/\/+$/, "");
const port = Number(flags.get("--port") ?? 5178);
const token = process.env.MUSIC_ADMIN_TOKEN || process.env.SCROBBLE_TOKEN;
if (!token) {
  console.error("Set MUSIC_ADMIN_TOKEN (or SCROBBLE_TOKEN during migration) first, e.g. in PowerShell:");
  console.error('  $env:MUSIC_ADMIN_TOKEN = "…"; node scripts/fix-ui.mjs');
  process.exit(1);
}
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("--port needs a number between 1 and 65535.");
  process.exit(1);
}

const client = createClient({ site, token });
const SECRET = randomBytes(32).toString("hex");
const ALLOWED_HOSTS = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
const ALLOWED_ORIGINS = new Set([...ALLOWED_HOSTS].map((h) => `http://${h}`));
const MAX_BODY = 1_000_000;
const SHOWN = 40; // suspicious songs shown without "all", as in listens.mjs

// The actions behind the page (scripts/lib/fix-endpoints.mjs); the same ones run in the browser on
// the site's /admin/music.
const ENDPOINTS = createEndpoints({ client, shown: SHOWN });

// Same length is checked first, as timingSafeEqual needs it; the length is no secret.
function sameSecret(given) {
  const a = Buffer.from(String(given ?? ""));
  const b = Buffer.from(SECRET);
  return a.length === b.length && timingSafeEqual(a, b);
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    ...headers,
  });
  res.end(body);
}
const sendJson = (res, status, data) => send(res, status, JSON.stringify(data), { "content-type": "application/json; charset=utf-8" });

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new UserError("Request too large.");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw new UserError("Invalid JSON.");
  }
}

const server = createServer(async (req, res) => {
  // Every request, also the page (it holds the secret), must be addressed to this server by name.
  if (!ALLOWED_HOSTS.has(String(req.headers.host ?? "").toLowerCase())) return send(res, 403, "Forbidden host", { "content-type": "text/plain" });
  let pathname;
  try {
    ({ pathname } = new URL(req.url, "http://127.0.0.1"));
  } catch {
    return send(res, 400, "Bad request", { "content-type": "text/plain" });
  }

  if (pathname === "/" && (req.method === "GET" || req.method === "HEAD")) {
    const nonce = randomBytes(16).toString("base64");
    return send(res, 200, req.method === "HEAD" ? undefined : renderPage(nonce), {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    });
  }

  const name = pathname.startsWith("/api/") ? pathname.slice(5) : null;
  if (!name || !Object.hasOwn(ENDPOINTS, name)) return send(res, 404, "Not found", { "content-type": "text/plain" });
  if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" });
  const origin = req.headers.origin;
  if (origin !== undefined && !ALLOWED_ORIGINS.has(origin)) return sendJson(res, 403, { error: "Foreign origin" });
  if (!sameSecret(req.headers["x-fix-ui-secret"])) return sendJson(res, 403, { error: "Missing or wrong secret (reload the page)" });
  if (String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase() !== "application/json") {
    return sendJson(res, 415, { error: "content-type must be application/json" });
  }
  try {
    const body = await readBody(req);
    if (body === null || typeof body !== "object" || Array.isArray(body)) throw new UserError("Expected a JSON object.");
    sendJson(res, 200, await ENDPOINTS[name](body));
  } catch (err) {
    const userError = err instanceof UserError;
    if (!userError) console.error(`${name}: ${err.message}`);
    sendJson(res, userError ? 400 : 502, { error: err.message });
  }
});

server.on("error", (err) => {
  console.error(err.code === "EADDRINUSE" ? `Port ${port} is in use; start with --port <another>.` : err.message);
  process.exit(1);
});

server.listen(port, "127.0.0.1", () => {
  const url = `http://127.0.0.1:${port}/`;
  console.log(`Fixing the listening history of ${site}`);
  console.log(`Open ${url}  (Ctrl+C stops the server)`);
  if (!flags.has("--no-open")) openBrowser(url);
});

// Opens the page in the default browser; if that fails, the printed URL is enough.
function openBrowser(url) {
  const [cmd, args] = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
    : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  try {
    spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true }).on("error", () => {}).unref();
  } catch {
    // no browser to open; the URL is printed above
  }
}

const renderPage = (nonce) => fixPage({
  nonce,
  prelude: `"use strict";
const SECRET = ${JSON.stringify(SECRET)};
const SITE = ${JSON.stringify(site).replace(/</g, "\\u003c")};
const SHOWN = ${SHOWN};

async function call(name, body = {}) {
  const res = await fetch("/api/" + name, {
    method: "POST",
    headers: { "content-type": "application/json", "x-fix-ui-secret": SECRET },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({ error: "HTTP " + res.status }));
  if (!res.ok) throw new Error(data.error || "HTTP " + res.status);
  return data;
}`,
});
