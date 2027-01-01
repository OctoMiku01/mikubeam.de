import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { coverFromInput, isCoverUrl, serveCover } from "../src/now.js";
import { renderMarkdown } from "../src/markdown.js";
import { areaOf, coseToJwk, derToRaw, detectIconFormat, handleAuth, readCbor, safeNext } from "../src/auth.js";
import { computeTransitRoute, transitData, transitPage } from "../src/transit.js";
import { compareSemver, parseVpmIndex, vccAddRepoUrl } from "../src/vpm.js";
import { isCityLine, offsetPolyline, roundedPathD, schematicSegment, tripEdgePoints } from "../src/transit-basemap.js";
import {
  buildSimulationSchedule,
  evaluateVehicle,
  formatSimClock,
  getNextRouteDeparture,
  getStationDepartures,
  getVehicleUpcomingStops,
} from "../src/transit-simulation.js";
import { listenBrainz } from "../src/music.js";
import { iconUrl, sameSecret } from "../src/presence.js";
import { decodeThumb, saveWatching } from "../src/watching.js";
import { capField, name as recapName, topSongsField } from "../src/weekly.js";
import { linkRepo, validRepo } from "../src/github.js";
import { qrSvg } from "../src/qr.js";
import { fixCommand } from "../src/suspicious.js";
import { COSMETIC_ID, cleanStatus, safeFortniteImage } from "../src/lobbybot.js";
import worker, { pageHeaders, plausibleFortniteWindow, safeDeployHookUrl, safeUrl } from "../src/worker.js";
import { summarize as summarizeDiscordLeader } from "../src/discord-leader.js";
import { yearAgoField } from "../src/yearago.js";
import { assertSafeSiteUrl } from "../scripts/lib/listens-core.mjs";
import { fixPage } from "../scripts/lib/fix-page.mjs";

// Minimal in-memory mock of Cloudflare D1 for auth & music unit tests.
function mockDb() {
  const settings = new Map();
  const sessions = new Map();
  const aliases = [];
  return {
    settings,
    sessions,
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...a) { args = a; return stmt; },
        async first(col) {
          if (/INSERT INTO site_settings \(key, value\) VALUES \('setup-fail'/.test(sql)) {
            const [now, windowMs] = args;
            const prev = settings.get("setup-fail");
            let state = { count: 1, since: now, alerted: 0 };
            if (prev) {
              try {
                const parsed = JSON.parse(prev);
                if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && now - Number(parsed.since || 0) < windowMs) {
                  state = { ...parsed, count: Number(parsed.count || 0) + 1 };
                }
              } catch {}
            }
            const next = JSON.stringify(state);
            settings.set("setup-fail", next);
            return col ? next : { value: next };
          }
          if (/UPDATE site_settings[\s\S]*json_set\(value, '\$\.alerted'/.test(sql)) {
            const [now, windowMs] = args;
            const prev = settings.get("setup-fail");
            if (!prev) return null;
            let parsed;
            try { parsed = JSON.parse(prev); } catch { return null; }
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
            if (Number(parsed.count || 0) < 3) return null;
            if (now - Number(parsed.alerted || 0) < windowMs) return null;
            const next = JSON.stringify({ ...parsed, alerted: now });
            settings.set("setup-fail", next);
            return col ? next : { value: next };
          }
          if (/SELECT value FROM site_settings WHERE key = 'setup-fail'/.test(sql)) {
            const v = settings.get("setup-fail") ?? null;
            return col ? v : (v ? { value: v } : null);
          }
          if (/SELECT value FROM site_settings WHERE key = 'site'/.test(sql)) {
            const v = settings.get("site") ?? null;
            return col ? v : (v ? { value: v } : null);
          }
          if (/SELECT value FROM site_settings WHERE key = 'hmac-key'/.test(sql)) {
            const v = settings.get("hmac-key") ?? null;
            return col ? v : (v ? { value: v } : null);
          }
          if (/FROM auth_sessions WHERE hash = \?1/.test(sql)) {
            return sessions.get(args[0]) ?? null;
          }
          return null;
        },
        async all() {
          if (/FROM aliases/.test(sql)) return { results: aliases };
          return { results: [] };
        },
        async run() {
          if (/INSERT INTO site_settings \(key, value\) VALUES \('site'/.test(sql)) {
            settings.set("site", args[0]);
          } else if (/DELETE FROM site_settings WHERE key = 'setup-fail'/.test(sql)) {
            settings.delete("setup-fail");
          } else if (/INSERT OR IGNORE INTO site_settings \(key, value\) VALUES \('hmac-key'/.test(sql)) {
            if (!settings.has("hmac-key")) settings.set("hmac-key", args[0]);
          }
          return { meta: { changes: 1 } };
        },
      };
      return stmt;
    },
  };
}

test("SEC-01: /cover URL allowlist blocks Discord attachments, ports, userinfo and non-HTTPS", () => {
  assert.equal(isCoverUrl("https://is1-ssl.mzstatic.com/image/thumb/a.jpg"), true);
  assert.equal(isCoverUrl("https://cdn-images.dzcdn.net/images/cover/abc/250x250.jpg"), true);
  assert.equal(isCoverUrl("https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg"), true);
  assert.equal(isCoverUrl("https://cdn.discordapp.com/app-icons/123/abc.png"), true);
  assert.equal(isCoverUrl("https://media.discordapp.net/app-assets/123/abc.png"), true);

  assert.equal(isCoverUrl("https://cdn.discordapp.com/attachments/1/2/evil.svg"), false);
  assert.equal(isCoverUrl("https://media.discordapp.net/external/abc/https/evil.example/a.svg"), false);
  assert.equal(isCoverUrl("http://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg"), false);
  assert.equal(isCoverUrl("https://i.ytimg.com:8443/vi/dQw4w9WgXcQ/mqdefault.jpg"), false);
  assert.equal(isCoverUrl("https://user@i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg"), false);
  assert.equal(isCoverUrl("https://evil.example/image/a.png"), false);
  assert.equal(isCoverUrl("https://i.ytimg.com/vi/%2e%2e/secret.jpg"), false);
  assert.equal(isCoverUrl("https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg?bust=1"), false);
  assert.equal(isCoverUrl("https://cdn.discordapp.com/app-icons/123/abc.png?size=128"), true);

  // coverFromInput only allows album art servers (iTunes, Deezer, YouTube), not Discord.
  assert.equal(coverFromInput("https://cdn.discordapp.com/app-icons/123/abc.png"), null);
  assert.deepEqual(coverFromInput("https://youtu.be/dQw4w9WgXcQ"), {
    url: "https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg",
    wide: true,
  });
});

test("SEC-01: serveCover blocks SVG, redirects, oversized files, and adds sandbox CSP", async () => {
  const origFetch = globalThis.fetch;
  try {
    // SVG response must be rejected
    globalThis.fetch = async (url, init) => {
      assert.equal(init.redirect, "manual");
      return new Response("<svg onload=alert(1)/>", { headers: { "content-type": "image/svg+xml" } });
    };
    const svgRes = await serveCover("https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg");
    assert.equal(svgRes.status, 404);

    // 3xx redirect response (with redirect: "manual") must be rejected with 404
    globalThis.fetch = async () => new Response(null, { status: 302, headers: { location: "https://evil.example/x.svg" } });
    const redirRes = await serveCover("https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg");
    assert.equal(redirRes.status, 404);

    // Oversized image must be rejected
    globalThis.fetch = async () => new Response("x", { headers: { "content-type": "image/png", "content-length": String(5 * 1024 * 1024) } });
    const bigRes = await serveCover("https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg");
    assert.equal(bigRes.status, 404);

    // Valid raster image returns sandbox CSP + CORP + nosniff
    globalThis.fetch = async () => new Response("pngdata", { headers: { "content-type": "image/png; charset=binary", "content-length": "7" } });
    const okRes = await serveCover("https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg");
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("content-type"), "image/png");
    assert.equal(okRes.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.equal(okRes.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.equal(okRes.headers.get("x-content-type-options"), "nosniff");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("SEC-02: renderMarkdown prevents two-pass link/bare-URL XSS, NUL injection, and emphasis-in-href", () => {
  const twoPass = renderMarkdown("[click](https://a.example/(https://b.example/x/onmouseover=alert(1))");
  assert.equal((twoPass.match(/<a /g) || []).length, 1);
  assert.ok(!/onmouseover=/i.test(twoPass.replace(/href="[^"]*"/g, "")));

  const jsScheme = renderMarkdown("[click](javascript:alert(1))");
  assert.ok(!/<a /i.test(jsScheme));

  const nulInject = renderMarkdown("`safe` and \u00000\u0000");
  assert.equal((nulInject.match(/<code>/g) || []).length, 1);

  const starsInUrl = renderMarkdown("https://example.com/**bold**/path");
  assert.ok(!/<a href="[^"]*<strong>/.test(starsInUrl));
});

test("SEC-03: public/_headers enforces sandbox CSP on SVGs and noindex on /generated/fix/*", () => {
  const headersFile = readFileSync(new URL("../public/_headers", import.meta.url), "utf8");
  assert.match(headersFile, /X-Content-Type-Options:\s*nosniff/);
  assert.match(headersFile, /\/generated\/icons\/\*[\s\S]*sandbox/);
  assert.match(headersFile, /\/icons\/\*[\s\S]*sandbox/);
  assert.match(headersFile, /\/generated\/fix\/\*[\s\S]*X-Robots-Tag:\s*noindex/);
});

test("SEC-04 & SEC-08: music.js enforces token split, rejects query token on admin, strips CORS on admin", async () => {
  const db = mockDb();
  const envSplit = { DB: db, SCROBBLE_TOKEN: "scrobble-secret-1234", MUSIC_ADMIN_TOKEN: "admin-secret-5678" };

  // SCROBBLE_TOKEN works on validate-token and returns CORS
  const valRes = await listenBrainz(new Request("https://mikubeam.de/1/validate-token", {
    headers: { authorization: "Token scrobble-secret-1234" },
  }), envSplit);
  assert.equal(valRes.status, 200);
  assert.equal(valRes.headers.get("access-control-allow-origin"), "*");

  // SCROBBLE_TOKEN is rejected on /1/admin/aliases when MUSIC_ADMIN_TOKEN is set, with NO CORS
  const deniedAdmin = await listenBrainz(new Request("https://mikubeam.de/1/admin/aliases", {
    headers: { authorization: "Token scrobble-secret-1234" },
  }), envSplit);
  assert.equal(deniedAdmin.status, 401);
  assert.equal(deniedAdmin.headers.get("access-control-allow-origin"), null);

  // MUSIC_ADMIN_TOKEN in query string is rejected on /1/admin/aliases
  const queryAdmin = await listenBrainz(new Request("https://mikubeam.de/1/admin/aliases?token=admin-secret-5678"), envSplit);
  assert.equal(queryAdmin.status, 401);

  // MUSIC_ADMIN_TOKEN in Authorization header succeeds on /1/admin/aliases with NO wildcard CORS
  const okAdmin = await listenBrainz(new Request("https://mikubeam.de/1/admin/aliases", {
    headers: { authorization: "Token admin-secret-5678" },
  }), envSplit);
  assert.equal(okAdmin.status, 200);
  assert.equal(okAdmin.headers.get("access-control-allow-origin"), null);

  // Fail-closed: SCROBBLE_TOKEN must NOT work on /1/admin/* even if MUSIC_ADMIN_TOKEN is unset
  const envNoAdmin = { DB: db, SCROBBLE_TOKEN: "scrobble-secret-1234" };
  const failClosed = await listenBrainz(new Request("https://mikubeam.de/1/admin/aliases", {
    headers: { authorization: "Token scrobble-secret-1234" },
  }), envNoAdmin);
  assert.equal(failClosed.status, 401);
  assert.equal(failClosed.headers.get("access-control-allow-origin"), null);

  // Cookie POST on /1/admin/aliases requires Origin === url.origin
  const noOriginPost = await listenBrainz(new Request("https://mikubeam.de/1/admin/aliases", {
    method: "POST",
    headers: { "sec-fetch-site": "same-origin", "content-type": "application/json" },
    body: JSON.stringify({ set: [] }),
  }), envSplit, { isOwner: async () => true });
  assert.equal(noOriginPost.status, 401);

  const okOriginPost = await listenBrainz(new Request("https://mikubeam.de/1/admin/aliases", {
    method: "POST",
    headers: { "sec-fetch-site": "same-origin", origin: "https://mikubeam.de", "content-type": "application/json" },
    body: JSON.stringify({ set: [] }),
  }), envSplit, { isOwner: async () => true });
  assert.equal(okOriginPost.status, 200);
});

test("SEC-07, SEC-12 & SEC-15: Auth CSRF, /auth/setup rate limit, SVG upload validation, WebAuthn parsers", async () => {
  const db = mockDb();
  const env = { DB: db, AUTH_SETUP_TOKEN: "0123456789abcdef0123456789abcdef" };
  const ui = { config: {}, esc: (s) => s, renderIcon: () => "", renderFooter: () => "", render: () => new Response("ok") };

  // Missing or foreign Origin or cross-site Sec-Fetch-Site must be 403
  const noOrigin = await handleAuth(new Request("https://mikubeam.de/auth/setup", { method: "POST", body: "{}" }), env, null, ui);
  assert.equal(noOrigin.status, 403);
  const crossSite = await handleAuth(new Request("https://mikubeam.de/auth/setup", {
    method: "POST",
    headers: { origin: "https://mikubeam.de", "sec-fetch-site": "cross-site" },
    body: "{}",
  }), env, null, ui);
  assert.equal(crossSite.status, 403);

  // 5 failed setup attempts -> 6th returns 429
  for (let i = 0; i < 5; i++) {
    const r = await handleAuth(new Request("https://mikubeam.de/auth/setup", {
      method: "POST",
      headers: { origin: "https://mikubeam.de", "sec-fetch-site": "same-origin", "content-type": "application/json" },
      body: JSON.stringify({ secret: "wrong-secret" }),
    }), env, null, ui);
    assert.equal(r.status, 400);
  }
  const locked = await handleAuth(new Request("https://mikubeam.de/auth/setup", {
    method: "POST",
    headers: { origin: "https://mikubeam.de", "sec-fetch-site": "same-origin", "content-type": "application/json" },
    body: JSON.stringify({ secret: env.AUTH_SETUP_TOKEN }),
  }), env, null, ui);
  assert.equal(locked.status, 429);

  // safeNext blocks open redirects and control characters
  assert.equal(safeNext("//evil.example"), "/admin");
  assert.equal(safeNext("/\\evil.example"), "/admin");
  assert.equal(safeNext("/admin\u0000"), "/admin");
  assert.equal(safeNext("/admin\u007f"), "/admin");
  assert.equal(safeNext("/admin/links"), "/admin/links");

  // SVG icon upload sanitizer rejects namespaced scripts, DOCTYPE, href, url()
  const enc = new TextEncoder();
  assert.equal(detectIconFormat(enc.encode('<svg viewBox="0 0 24 24"><path d="M0 0h1"/></svg>')).ext, "svg");
  for (const bad of [
    '<svg><svg:script>alert(1)</svg:script></svg>',
    '<svg><use href="https://evil.example/x.svg#a"/></svg>',
    '<!DOCTYPE svg><svg><path/></svg>',
    '<svg><![CDATA[<script>]]></svg>',
    '<svg style="fill:url(https://evil.example/x)"></svg>',
  ]) {
    let accepted = false;
    try {
      accepted = Boolean(detectIconFormat(enc.encode(bad)));
    } catch {
      accepted = false;
    }
    assert.equal(accepted, false, `Expected rejected SVG: ${bad}`);
  }

  // WebAuthn CBOR oversized array fails immediately instead of looping 2^32 times
  assert.throws(() => readCbor(new Uint8Array([0x9a, 0xff, 0xff, 0xff, 0xff])));
  // DER signature parser rejects trailing bytes and truncated input
  assert.throws(() => derToRaw(new Uint8Array([0x30, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01, 0x99])));
  assert.throws(() => derToRaw(new Uint8Array([0x30, 0x04])));
  // COSE key missing y coordinate throws AuthError
  assert.throws(() => coseToJwk(new Map([[1, 2], [3, -7], [-1, 1], [-2, new Uint8Array(32)]])));
});

test("SEC-09 & SEC-13: presence.js & watching.js fail closed on secrets, icons, and malformed thumbnails", async () => {
  assert.equal(await sameSecret(undefined, undefined), false);
  assert.equal(await sameSecret("", ""), false);
  assert.equal(await sameSecret("abc", "abc"), true);

  assert.equal(iconUrl("https://cdn.discordapp.com/app-icons/1/a.png"), "https://cdn.discordapp.com/app-icons/1/a.png");
  assert.equal(iconUrl("https://cdn.discordapp.com/attachments/1/2/x.png"), null);
  assert.equal(iconUrl("https://cdn.discordapp.com:8443/app-icons/1/a.png"), null);

  // Valid minimal JPEG / PNG bytes pass; broken base64 padding fails without throwing
  const validJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]).toString("base64");
  const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]).toString("base64");
  assert.equal(decodeThumb(validJpeg)?.type, "image/jpeg");
  assert.equal(decodeThumb(validPng)?.type, "image/png");
  assert.equal(decodeThumb("/9j/===="), null);
  assert.equal(decodeThumb(Buffer.from("<svg/>").toString("base64")), null);

  // saveWatching returns 400 on malformed thumbnail (instead of storing and crashing serveThumb)
  const res = await saveWatching(
    new Request("https://mikubeam.de/api/watching", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device: "pc", item: { title: "Test Video", thumb: "/9j/====" } }),
    }),
    { PRESENCE_TOKEN: "secret-1234567890", DB: mockDb() },
    async () => true,
  );
  assert.equal(res.status, 400);
});

test("SEC-14, SEC-16 & SEC-17: github, qr, weekly recaps, scripts & suspicious hardening", () => {
  assert.equal(validRepo("OctoMiku01/mikubeam.de"), "OctoMiku01/mikubeam.de");
  assert.equal(validRepo("OctoMiku01/.."), null);
  assert.equal(validRepo("OctoMiku01/."), null);
  assert.equal(linkRepo({ repo: "../admin" }), null);

  // QR SVG ignores injection in color/margin options
  const svg = qrSvg("phonepresence://setup?url=https://mikubeam.de&token=test", {
    dark: '"><script>alert(1)</script>',
    light: "red",
    margin: -5,
  });
  assert.ok(!svg.includes("<script>"));
  assert.ok(svg.includes('fill="#0c1416"'));
  assert.ok(svg.includes('fill="#ffffff"'));

  // Weekly recap defangs bare URLs and caps fields at <= 1024 chars
  assert.ok(!recapName("Check https://evil.example").includes("https://"));
  assert.ok(recapName("> quoted").startsWith("\\>"));
  const longSongs = Array.from({ length: 15 }, (_, i) => ({
    track: "*".repeat(80),
    artist: "_".repeat(80),
    plays: i + 1,
  }));
  assert.ok(topSongsField(longSongs).value.length <= 1024);
  assert.ok(capField("a\n".repeat(600), 1024).length <= 1024);

  // CLI site URL guard refuses plaintext http:// on remote hosts, allows https:// and loopback
  assert.throws(() => assertSafeSiteUrl("http://mikubeam.de"));
  assert.equal(assertSafeSiteUrl("https://mikubeam.de/"), "https://mikubeam.de");
  assert.equal(assertSafeSiteUrl("http://127.0.0.1:8787/"), "http://127.0.0.1:8787");

  // fixPage escapes back/backLabel and strips protocol-relative back URLs
  const html = fixPage({ prelude: "", nonce: "abc123", back: "//evil.example", backLabel: '<img src=x>' });
  assert.ok(!html.includes("//evil.example"));
  const html2 = fixPage({ prelude: "", nonce: "abc123", back: "/admin", backLabel: '<b>Admin</b>' });
  assert.ok(html2.includes("&lt;b&gt;Admin&lt;/b&gt;"));

  // fixCommand strips ANSI escape sequences
  const cmd = fixCommand("Art\x1b[31mist", "Track\nLine", { artist: "A", title: "B" });
  assert.ok(!cmd.includes("\x1b") && !cmd.includes("\n"));
});

test("SEC-05 & SEC-10: worker.js CSP/safeUrl and lobbybot.js sanitization", () => {
  // safeUrl rejects protocol-relative and dangerous schemes
  assert.equal(safeUrl("//evil.example"), "#");
  assert.equal(safeUrl("/\\evil.example"), "#");
  assert.equal(safeUrl("javascript:alert(1)"), "#");
  assert.equal(safeUrl("data:text/html,hi"), "#");
  assert.equal(safeUrl("https://mikubeam.de/mods"), "https://mikubeam.de/mods");
  assert.equal(safeUrl("/mods"), "/mods");

  // pageHeaders sets strict nonce CSP + clickjacking protection + non-public cache control
  const pubHeaders = pageHeaders("testnonce123");
  assert.equal(pubHeaders["x-frame-options"], "DENY");
  assert.equal(pubHeaders["cache-control"], "private, no-cache");
  assert.match(pubHeaders["content-security-policy"], /script-src 'nonce-testnonce123'/);
  assert.match(pubHeaders["content-security-policy"], /frame-ancestors 'none'/);
  assert.match(pubHeaders["content-security-policy"], /object-src 'none'/);
  assert.ok(!/script-src[^;]*unsafe-inline/.test(pubHeaders["content-security-policy"]));

  const adminHeaders = pageHeaders("adminnonce456", { admin: true, imgSrc: "'self' data:" });
  assert.equal(adminHeaders["cache-control"], "no-store");
  assert.equal(adminHeaders["x-robots-tag"], "noindex");
  assert.equal(adminHeaders["referrer-policy"], "same-origin");
  assert.match(adminHeaders["content-security-policy"], /img-src 'self' data:;/);

  // LobbyBot COSMETIC_ID, safeFortniteImage & cleanStatus
  assert.equal(COSMETIC_ID.test(".."), false);
  assert.equal(COSMETIC_ID.test("CID_001_Athena_Commando_F"), true);
  assert.equal(safeFortniteImage("https://fortnite-api.com/images/cosmetics/br/cid_001/icon.png"), "https://fortnite-api.com/images/cosmetics/br/cid_001/icon.png");
  assert.equal(safeFortniteImage("https://evil.example/a.png"), null);
  assert.equal(safeFortniteImage("javascript:alert(1)"), null);

  const cleaned = cleanStatus({
    name: "Bot\x00Name",
    me: { outfit: { bad: true }, backpack: "../etc", pickaxe: "Pickaxe_ID_001" },
    party: { botIsLeader: "yes", members: [{ id: "abc", outfit: 12345, name: "P1" }] },
  });
  assert.equal(cleaned.name, "Bot Name");
  assert.equal(cleaned.me.outfit, null);
  assert.equal(cleaned.me.backpack, null);
  assert.equal(cleaned.me.pickaxe, "Pickaxe_ID_001");
  assert.equal(cleaned.party.botIsLeader, false);
  assert.equal(cleaned.party.members[0].outfit, null);
});

test("TRANSIT: octilinear reversible schematic diagrams & traced geo edges across all 26 trips", () => {
  const byId = (rows) => Object.fromEntries(rows.map((row) => [row.id, row]));
  const lineById = byId(transitData.lines);
  const stationById = byId(transitData.stations);
  assert.equal(transitData.lines.filter((l) => isCityLine(l)).length, 12);

  for (const trip of transitData.trips) {
    const net = isCityLine(lineById[trip.line]) ? "city" : "region";
    for (let i = 1; i < trip.stops.length; i++) {
      const a = trip.stops[i - 1];
      const b = trip.stops[i];
      if (a === b) continue;
      const ptsAB = schematicSegment(stationById, a, b, net);
      const ptsBA = schematicSegment(stationById, b, a, net).reverse();
      assert.deepEqual(ptsAB, ptsBA, `${trip.id}: ${a} <-> ${b}`);
      assert.ok(ptsAB.flat().every(Number.isFinite));
      for (let j = 1; j < ptsAB.length; j++) {
        const dx = Math.abs(ptsAB[j][0] - ptsAB[j - 1][0]);
        const dy = Math.abs(ptsAB[j][1] - ptsAB[j - 1][1]);
        assert.ok(Math.min(dx, dy, Math.abs(dx - dy)) < 1e-4, `Non-octilinear ${trip.id} (${net}): ${a} -> ${b}`);
      }
      assert.ok(roundedPathD(offsetPolyline(ptsAB, 3), 10, true).startsWith("M "));
      const geoPts = tripEdgePoints(transitData, stationById, trip.id, a, b, i - 1, "topo-day", net);
      assert.ok(geoPts.length >= 2 && geoPts.flat().every(Number.isFinite), `Geo edge ${trip.id}[${i - 1}]`);
    }
  }
});

test("TRANSIT: route-page stop counts, platform groups and map calibration", () => {
  // Unique areas listed at https://gta6transit.com/routes/ for feed 1.5.
  const counts = {
    N02: 17, 1029: 17, 1618: 13, 1071: 9, 1024: 13, 1050: 11, 420: 13,
    1032: 10, A55: 9, LC: 5, 69: 4, FERRY: 2, STATE: 14, KEYS: 6, HAM: 8, CAP: 7,
    AML: 9, MA: 3, CEN: 3, MD: 10,
  };
  const { lines, trips, stations, signs, paths } = transitData;
  const parents = new Map(signs.map((s) => [s.id, s.parent]));
  const ids = new Set(stations.map((s) => s.id));
  assert.equal(stations.length, 134);
  assert.equal(transitData.signCount, 350);
  for (const line of lines) {
    const stops = trips.filter((t) => t.line === line.id).flatMap((t) => t.stops);
    assert.equal(new Set(stops).size, counts[line.id], line.id);
  }
  for (const t of trips) {
    assert.equal(t.signs.length, t.stops.length);
    t.stops.forEach((id, i) => {
      assert.ok(ids.has(id));
      assert.equal(parents.get(t.signs[i]), id, t.id);
    });
  }
  for (const t of trips) {
    const edges = paths[t.id];
    assert.equal(edges.length, t.stops.length - 1);
    edges.forEach((pts, i) => {
      assert.ok(pts.length >= 2 && pts.flat().every(Number.isFinite), t.id);
      if (i) assert.deepEqual(pts[0], edges[i - 1].at(-1), t.id);
    });
  }
  assert.deepEqual(paths.CEN_loop[0], paths.CEN_back[1].slice().reverse());
  assert.deepEqual(paths.CEN_loop[1], paths.CEN_back[0].slice().reverse());
  assert.deepEqual(paths.CEN_loop[2], paths.CEN_back[2].slice().reverse());
  for (const { g: [x, y] } of stations) assert.ok(x >= 0 && x < 850 && y >= 0 && y < 1100);
  assert.deepEqual(stations.find((s) => s.id === "s_stad").g, [525.31, 542.03]);
});

test("TRANSIT: Central closes both ways and repeated visits cannot skip Shoreline Park", () => {
  const options = { criteria: "fewest", modes: { rail: true } };
  const stops = ["s_stad", "s_civic", "s_vcc"];
  for (const from of stops) {
    for (const to of stops) {
      if (from === to) continue;
      const route = computeTransitRoute(transitData, from, to, options);
      assert.equal(route.legs[0].line.id, "CEN");
      assert.deepEqual(route.legs[0].stops, [from, to]);
    }
  }
  const north = computeTransitRoute(transitData, "s_civic", "s_arts", options);
  assert.deepEqual(north.legs[0].edgeIndexes, [11, 12, 13, 14]);
  assert.deepEqual(north.legs[0].stops, ["s_civic", "s_dtn", "s_shore", "s_dtn", "s_arts"]);
  const south = computeTransitRoute(transitData, "s_arts", "s_civic", options);
  assert.deepEqual(south.legs[0].stops, ["s_arts", "s_court", "s_civic"]);
});

test("TRANSIT: timetable simulation covers all 20 lines with continuous cycles, departure boards & route ETA", () => {
  const schedule = buildSimulationSchedule(transitData);
  const coveredLines = new Set(schedule.cycles.map((c) => c.line.id));
  assert.equal(coveredLines.size, 20);
  assert.ok(schedule.vehicles.length >= 30);

  for (const cycle of schedule.cycles) {
    assert.ok(cycle.segments.length >= 2);
    assert.equal(cycle.segments[0].from, cycle.segments[cycle.segments.length - 1].to, cycle.id);
    assert.ok(cycle.cycleMin > 0 && cycle.headwayMin > 0);
  }

  const mdCycle = schedule.cycles.find((c) => c.id === "MD_loop");
  const mdHeadsigns = new Set(mdCycle.segments.map((s) => s.headsign));
  assert.ok(mdHeadsigns.has("Peacock Bay"));
  assert.ok(mdHeadsigns.has("Crosstown (via Shoreline Park)"));

  const sampleVeh = schedule.vehicles[0];
  let sawBoarding = false;
  let sawMoving = false;
  for (let m = 0; m < sampleVeh.cycle.cycleMin; m += 0.15) {
    const ev = evaluateVehicle(sampleVeh, m);
    if (ev.status === "boarding") sawBoarding = true;
    if (ev.status === "moving") sawMoving = true;
    assert.ok(ev.frac >= 0 && ev.frac <= 1);
  }
  assert.ok(sawBoarding && sawMoving);

  const vccDeps = getStationDepartures(schedule, "s_vcc", 845.2, { limit: 6 });
  assert.equal(vccDeps.length, 6);
  for (let i = 1; i < vccDeps.length; i++) {
    assert.ok(vccDeps[i].etaMin >= vccDeps[i - 1].etaMin);
  }

  const upcoming = getVehicleUpcomingStops(schedule, sampleVeh.id, 845.2, 5);
  assert.equal(upcoming.length, 5);
  for (let i = 1; i < upcoming.length; i++) {
    assert.ok(upcoming[i].etaMin >= upcoming[i - 1].etaMin);
  }

  const route = computeTransitRoute(transitData, "s_pgell", "c_dalton");
  const nextDep = getNextRouteDeparture(schedule, route, 845.2);
  assert.ok(nextDep && nextDep.line.id === route.legs[0].line.id);
  assert.match(nextDep.depTimeStr, /^\d{2}:\d{2}$/);
  assert.match(nextDep.arrTimeStr, /^\d{2}:\d{2}$/);
  assert.equal(formatSimClock(845), "14:05");
});

test("TRANSIT: vehicle ids are unique and the timetable continues seamlessly at midnight", () => {
  const schedule = buildSimulationSchedule(transitData);
  assert.equal(new Set(schedule.vehicles.map((v) => v.id)).size, schedule.vehicles.length);
  for (const veh of schedule.vehicles) assert.equal(schedule.vehicleById[veh.id], veh);

  for (const cycle of schedule.cycles) {
    const perDay = 1440 / cycle.cycleMin;
    assert.ok(Math.abs(perDay - Math.round(perDay)) < 1e-9, cycle.id);
    assert.ok(Math.abs(cycle.segments.at(-1).endMin - cycle.cycleMin) < 1e-9, cycle.id);
    cycle.segments.forEach((seg, i) => {
      assert.ok(Math.abs(seg.endMin - seg.startMin - seg.durMin) < 1e-9, `${cycle.id}[${i}]`);
      if (i) assert.ok(Math.abs(seg.startMin - cycle.segments[i - 1].endMin) < 1e-9, `${cycle.id}[${i}]`);
    });
    const localTime = (veh, min) => (min + veh.offsetMin) % cycle.cycleMin;
    for (const veh of cycle.vehicles) {
      const gap = Math.abs(localTime(veh, 1440) - localTime(veh, 0));
      assert.ok(Math.min(gap, cycle.cycleMin - gap) < 1e-6, veh.id);
    }
  }
});

test("TRANSIT: arrival times include the wait for connections", () => {
  const schedule = buildSimulationSchedule(transitData);
  for (const trip of transitData.trips) assert.ok(Number.isInteger(trip.waitMin) && trip.waitMin >= 1, trip.id);

  for (const from of ["s_pgell", "c_washisl", "c_ne17", "s_teq"]) {
    for (const to of ["c_dalton", "s_ambrosia", "s_southwind"]) {
      const route = computeTransitRoute(transitData, from, to);
      for (const simMin of [0, 483.3, 600, 1112.7, 1438]) {
        const dep = getNextRouteDeparture(schedule, route, simMin);
        // Riding the legs one after the other must give the same arrival
        let t = simMin;
        let rides = 0;
        for (const leg of route.legs) {
          if (leg.type === "walk") {
            t += leg.min;
            continue;
          }
          const ride = getNextRouteDeparture(schedule, { legs: [leg] }, t + (rides++ ? 1 : 0));
          t = ride.arriveMin;
        }
        assert.ok(Math.abs(dep.arriveMin - t) < 1e-6, `${from} -> ${to} @ ${simMin}`);
        assert.equal(dep.arrTimeStr, formatSimClock(t));
        assert.ok(dep.travelMin > 0 && dep.etaMin >= 0);
      }
    }
  }
});

test("TRANSIT: the old /transit address redirects to /gta6-transit and keeps the query", async () => {
  for (const [from, to] of [
    ["/transit", "/gta6-transit"],
    ["/transit/", "/gta6-transit"],
    ["/transit?from=s_draper&to=s_capri", "/gta6-transit?from=s_draper&to=s_capri"],
  ]) {
    const res = await worker.fetch(new Request(`https://mikubeam.de${from}`), { DB: mockDb() }, { waitUntil() {} });
    assert.equal(res.status, 301);
    assert.equal(res.headers.get("location"), `https://mikubeam.de${to}`);
  }
});

test("TRANSIT: /gta6-transit GTFS directed routing, sign lookup, area mapping and strict CSP compliance", () => {
  assert.equal(areaOf("/gta6-transit"), "transit");
  assert.equal(areaOf("/gta6-transit/"), "transit");
  assert.equal(areaOf("/transit"), "transit");
  assert.equal(areaOf("/transit/"), "transit");

  // Full GTFS network checks
  assert.ok(transitData.stations.length >= 134);
  assert.ok(transitData.signs.length >= 340);
  assert.equal(transitData.lines.length, 20);
  assert.equal(transitData.trips.length, 26);

  // Every directed pair of stop areas from hubs must be reachable and match exact optimal cost
  // against an independent linear-scan Dijkstra reference across all 3 routing criteria.
  const refAdj = new Map();
  const refAdd = (u, v, e) => {
    let list = refAdj.get(u);
    if (!list) {
      list = [];
      refAdj.set(u, list);
    }
    list.push({ ...e, targetKey: v });
  };
  const refWaitByTrip = Object.fromEntries(transitData.trips.map((t) => [t.id, t.waitMin]));
  const refLineById = Object.fromEntries(transitData.lines.map((l) => [l.id, l]));
  for (const trip of transitData.trips) {
    const line = refLineById[trip.line];
    const stops = trip.stops;
    const isClosedLoop = stops.length > 2 && stops[0] === stops[stops.length - 1];
    const posKey = (i) => `${trip.id}|${isClosedLoop && i === stops.length - 1 ? 0 : i}`;
    for (let i = 0; i < stops.length - 1; i++) {
      refAdd(posKey(i), posKey(i + 1), { type: "ride", min: line.stepMin, fare: 0 });
    }
    for (let i = 0; i < stops.length; i++) {
      if (isClosedLoop && i === stops.length - 1) continue;
      const s = stops[i];
      refAdd(`${s}|HUB`, posKey(i), { type: "board", min: trip.waitMin, fare: line.fare });
      refAdd(posKey(i), `${s}|HUB`, { type: "alight", min: 0, fare: 0 });
    }
  }
  for (const tr of transitData.transfers ?? []) {
    refAdd(`${tr.from}|HUB`, `${tr.to}|HUB`, { type: "walk", min: tr.min || 3, fare: 0 });
  }
  const refEdgeCost = (e, criteria) => {
    if (criteria === "fewest") return (e.type === "board" ? 1000 : 0) + (e.type === "walk" ? 120 : 0) + e.min;
    if (criteria === "cheapest") return e.fare * 100 + e.min + (e.type === "board" ? 5 : 0);
    return e.min + (e.type === "board" ? 2 : 0);
  };
  const refShortestFrom = (fromId, criteria) => {
    const startKey = `${fromId}|HUB`;
    const dist = new Map([[startKey, 0]]);
    const pq = [{ key: startKey, cost: 0 }];
    while (pq.length) {
      let best = 0;
      for (let i = 1; i < pq.length; i++) if (pq[i].cost < pq[best].cost) best = i;
      const cur = pq.splice(best, 1)[0];
      if (cur.cost > (dist.get(cur.key) ?? Infinity)) continue;
      for (const e of refAdj.get(cur.key) ?? []) {
        const nc = cur.cost + refEdgeCost(e, criteria);
        if (nc < (dist.get(e.targetKey) ?? Infinity)) {
          dist.set(e.targetKey, nc);
          pq.push({ key: e.targetKey, cost: nc });
        }
      }
    }
    return dist;
  };
  const routeObjectiveCost = (route, criteria) => route.legs.reduce((sum, l) => {
    if (l.type === "walk") return sum + (criteria === "fewest" ? 120 : 0) + l.min;
    const bMin = refWaitByTrip[l.tripId];
    if (criteria === "fewest") return sum + 1000 + bMin + l.min;
    if (criteria === "cheapest") return sum + l.fare * 100 + bMin + 5 + l.min;
    return sum + bMin + 2 + l.min;
  }, 0);

  const hubs = transitData.stations.filter((s) => s.hub);
  for (const criteria of ["fastest", "fewest", "cheapest"]) {
    for (const a of hubs) {
      const optimal = refShortestFrom(a.id, criteria);
      for (const b of transitData.stations) {
        if (a.id === b.id) continue;
        const r = computeTransitRoute(transitData, a.id, b.id, { criteria });
        assert.ok(r && r.legs.length > 0, `Unreachable (${criteria}): ${a.id} -> ${b.id}`);
        assert.equal(
          routeObjectiveCost(r, criteria),
          optimal.get(`${b.id}|HUB`),
          `Suboptimal route (${criteria}): ${a.id} -> ${b.id}`,
        );
      }
    }
  }

  // Routing by individual street signs (p_*) resolves parent stop area & returns board/alight sign IDs
  const signRoute = computeTransitRoute(transitData, "p_vcia_circular_a", "p_atlantic_ave_a");
  assert.ok(signRoute && signRoute.legs.length > 0);
  assert.ok(signRoute.legs.some((l) => l.type === "ride" && l.boardSign && l.alightSign));

  // Direct Amloco ride Draper Island -> Capri
  const sample = computeTransitRoute(transitData, "s_draper", "s_capri");
  assert.equal(sample.transfers, 0);
  assert.equal(sample.legs[0].line.id, "AML");

  // Generated HTML has no inline event handlers (strict nonce CSP) and cites all CC BY 4.0 sources
  const page = transitPage({ name: "OctoMiku01", meta: { title: "OctoMiku01" } }, {
    esc: (s) => String(s),
    renderIcon: () => "<svg></svg>",
    renderFooter: () => "<footer></footer>",
    jsonForScript: (v) => JSON.stringify(v).replace(/</g, "\\u003c"),
  });
  const html = page.content(() => "");
  assert.equal(/\son[a-z]+\s*=/i.test(html), false);
  assert.ok(html.includes("GTA6transit.com"));
  assert.ok(html.includes("gtadb.org"));
  assert.ok(html.includes("fbritoferreira/gta6"));
  assert.ok(html.includes("tr-pop-deps") && html.includes("tr-vehicle-card"));
  assert.ok(page.script && !page.script.includes("</script>"));
  assert.match(page.externalScript, /^\/generated\/transit\/app\.js/);

  // Dynamic OG tags for shared route & stop deep links; invalid params fall back safely
  const helpers = {
    esc: (s) => String(s),
    renderIcon: () => "<svg></svg>",
    renderFooter: () => "<footer></footer>",
    jsonForScript: (v) => JSON.stringify(v).replace(/</g, "\\u003c"),
  };
  const routePage = transitPage({ name: "OctoMiku01" }, helpers, new URLSearchParams({ from: "s_draper", to: "s_capri" }));
  assert.equal(routePage.path, "/gta6-transit?from=s_draper&to=s_capri");
  assert.match(routePage.title, /Draper Island → Capri/);
  assert.match(routePage.description, /direct/);
  assert.match(routePage.description, /Amloco/);

  const stopPage = transitPage({ name: "OctoMiku01" }, helpers, new URLSearchParams({ stop: "s_vcc" }));
  assert.equal(stopPage.path, "/gta6-transit?stop=s_vcc");
  assert.match(stopPage.title, /Vice City Central/);
  assert.match(stopPage.description, /Lines:/);

  const badPage = transitPage({ name: "OctoMiku01" }, helpers, new URLSearchParams({ from: "<script>", to: "javascript:alert(1)" }));
  assert.equal(badPage.path, "/gta6-transit");
  assert.equal(badPage.title.includes("<script>"), false);
});

test("VPM: /vpm area guard, vcc:// builder, semver sorting and URL sanitization", () => {
  assert.equal(areaOf("/vpm"), "vpm");
  assert.equal(areaOf("/vpm/"), "vpm");

  assert.equal(
    vccAddRepoUrl("https://vpm.mikubeam.de/index.json"),
    "vcc://vpm/addRepo?url=https%3A%2F%2Fvpm.mikubeam.de%2Findex.json",
  );
  assert.equal(vccAddRepoUrl("javascript:alert(1)"), "#");
  assert.equal(vccAddRepoUrl("http://insecure.example/index.json"), "#");

  assert.ok(compareSemver("1.2.0", "1.10.0") < 0);
  assert.ok(compareSemver("1.0.0", "1.0.0-beta.2") > 0);
  assert.ok(compareSemver("1.0.0-beta.10", "1.0.0-beta.2") > 0);

  const parsed = parseVpmIndex({
    name: "OctoMiku01's VRChat Tools",
    url: "https://vpm.mikubeam.de/index.json",
    packages: {
      "de.mikubeam.test": {
        versions: {
          "0.9.0": { name: "de.mikubeam.test", displayName: "Test", version: "0.9.0", url: "https://example.com/0.9.0.zip" },
          "1.0.0": {
            name: "de.mikubeam.test",
            displayName: "Test Tool",
            version: "1.0.0",
            description: "Hello",
            url: "javascript:alert(1)",
            documentationUrl: "https://github.com/OctoMiku01/test",
            vpmDependencies: { "com.vrchat.worlds": ">=3.7.0" },
            keywords: ["vrchat"],
          },
        },
      },
    },
  });
  assert.equal(parsed.packages.length, 1);
  assert.equal(parsed.packages[0].version, "1.0.0");
  assert.equal(parsed.packages[0].url, null);
  assert.equal(parsed.packages[0].documentationUrl, "https://github.com/OctoMiku01/test");
  assert.equal(parsed.packages[0].versions.length, 2);
});

test("AUDIT-2026: cache-key validation, prototype-lookup guards, headers, and stream/field caps", async () => {
  // H1: /fortnite/card.png accepts static, year, and auto-archived season IDs and rejects arbitrary strings
  assert.equal(plausibleFortniteWindow(""), "season");
  assert.equal(plausibleFortniteWindow("season"), "season");
  assert.equal(plausibleFortniteWindow("lifetime"), "season");
  assert.equal(plausibleFortniteWindow("2026"), "2026");
  assert.equal(plausibleFortniteWindow("ch7-ms1"), "ch7-ms1");
  assert.equal(plausibleFortniteWindow("ch-8-season-1"), "ch-8-season-1");
  assert.equal(plausibleFortniteWindow("ch-8-season-ms1"), "ch-8-season-ms1");
  assert.equal(plausibleFortniteWindow("ch-8-season-1-2"), "ch-8-season-1-2");
  assert.equal(plausibleFortniteWindow("season-44"), "season-44");
  assert.equal(plausibleFortniteWindow("season-until-2026-12-31"), "season-until-2026-12-31");
  assert.equal(plausibleFortniteWindow("season-2026-12-31"), "season-2026-12-31");
  assert.equal(plausibleFortniteWindow("CH-8-SEASON-1"), null);
  assert.equal(plausibleFortniteWindow("random-bust-123"), null);
  assert.equal(plausibleFortniteWindow("ch-8-season-" + "1".repeat(60)), null);
  {
    const db = mockDb();
    const origPrepare = db.prepare.bind(db);
    let hitFortniteDb = false;
    let hitCache = false;
    db.prepare = (sql) => {
      if (/fortnite/i.test(sql)) hitFortniteDb = true;
      return origPrepare(sql);
    };
    const hadCaches = "caches" in globalThis;
    const origCaches = globalThis.caches;
    globalThis.caches = {
      default: {
        async match() { hitCache = true; return null; },
        async put() { hitCache = true; },
      },
    };
    try {
      const res = await worker.fetch(
        new Request(`https://mikubeam.de/fortnite/card.png?window=ch-8-season-${"1".repeat(60)}`),
        { DB: db },
        { waitUntil() {} },
      );
      assert.equal(res.status, 404);
      assert.equal(hitCache, false, "Overlong window must be rejected before Cache API");
      assert.equal(hitFortniteDb, false, "Overlong window must be rejected before D1");
    } finally {
      if (hadCaches) globalThis.caches = origCaches;
      else delete globalThis.caches;
    }
  }

  // Admin blocklist accepts 100 Japanese entries (>16 KB URL-encoded) and rejects >256 KB chunked streams with 413
  {
    const db = mockDb();
    const token = "valid-session-token-for-blocklist-test";
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
    const hash = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
    const now = Date.now();
    db.sessions.set(hash, { hash, device: "Test", created: now, last_seen: now, expires: now + 3600_000 });
    const jpSongs = Array.from({ length: 100 }, (_, i) => `初音ミクと巡音ルカ – ワールドイズマイン完全版第${i + 1}曲`).join("\r\n");
    const body = new URLSearchParams({ games: "", songs: jpSongs }).toString();
    assert.ok(Buffer.byteLength(body) > 16 * 1024, "Expected URL-encoded Japanese blocklist > 16 KB");
    const res = await handleAuth(new Request("https://mikubeam.de/admin/blocklist", {
      method: "POST",
      headers: {
        origin: "https://mikubeam.de",
        "sec-fetch-site": "same-origin",
        cookie: `__Host-mb_session=${token}`,
        "content-type": "application/x-www-form-urlencoded",
        "content-length": String(Buffer.byteLength(body)),
      },
      body,
    }), { DB: db }, null, { config: {} });
    assert.equal(res.status, 303);
    const saved = JSON.parse(db.settings.get("site"));
    assert.equal(saved.blockSongs.length, 100);

    // Chunked / no Content-Length form body exceeding 256 KB is rejected with 413
    const oversizedStream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("games=&songs=" + "a".repeat(260 * 1024)));
        controller.close();
      },
    });
    const tooBigForm = await handleAuth(new Request("https://mikubeam.de/admin/blocklist", {
      method: "POST",
      duplex: "half",
      headers: {
        origin: "https://mikubeam.de",
        "sec-fetch-site": "same-origin",
        cookie: `__Host-mb_session=${token}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: oversizedStream,
    }), { DB: db }, null, { config: {} });
    assert.equal(tooBigForm.status, 413);

    // Oversized JSON body returns 413 (not 400)
    const tooBigJson = await handleAuth(new Request("https://mikubeam.de/auth/setup", {
      method: "POST",
      headers: {
        origin: "https://mikubeam.de",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify({ secret: "x".repeat(20 * 1024) }),
    }), { DB: db, AUTH_SETUP_TOKEN: "0123456789abcdef0123456789abcdef" }, null, { config: {} });
    assert.equal(tooBigJson.status, 413);
  }

  // Setup secret Discord alert updates $.alerted atomically without clobbering $.count
  {
    const db = mockDb();
    let webhookCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).startsWith("https://discord.com/api/webhooks/")) webhookCalls++;
      return new Response(null, { status: 204 });
    };
    try {
      const env = {
        DB: db,
        AUTH_SETUP_TOKEN: "0123456789abcdef0123456789abcdef",
        DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/123456789/abcdef",
      };
      const ui = { config: {}, esc: (s) => s, renderIcon: () => "", renderFooter: () => "", render: () => new Response("ok") };
      for (let i = 0; i < 5; i++) {
        const r = await handleAuth(new Request("https://mikubeam.de/auth/setup", {
          method: "POST",
          headers: { origin: "https://mikubeam.de", "sec-fetch-site": "same-origin", "content-type": "application/json" },
          body: JSON.stringify({ secret: "wrong-secret" }),
        }), env, null, ui);
        assert.equal(r.status, 400);
      }
      assert.equal(webhookCalls, 1);
      assert.equal(JSON.parse(db.settings.get("setup-fail")).count, 5);
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  // Real SQLite test: alert UPDATE refuses to alert if setup-fail raced back to count < 3
  {
    const raw = new DatabaseSync(":memory:");
    let raceInjected = false;
    let alertUpdateTried = false;
    let webhookCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).startsWith("https://discord.com/api/webhooks/")) webhookCalls++;
      return new Response(null, { status: 204 });
    };
    const sqliteDb = {
      async batch(stmts) {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        return out;
      },
      prepare(sql) {
        let args = [];
        const stmt = {
          bind(...a) { args = a; return stmt; },
          async first(col) {
            if (/UPDATE site_settings[\s\S]*json_set\(value, '\$\.alerted'/.test(sql)) {
              alertUpdateTried = true;
              if (!raceInjected) {
                raceInjected = true;
                // Simulate a concurrent success + fresh 1st failure resetting setup-fail to count = 1.
                raw.prepare("UPDATE site_settings SET value = ?1 WHERE key = 'setup-fail'")
                  .run(JSON.stringify({ count: 1, since: Date.now(), alerted: 0 }));
              }
            }
            const row = raw.prepare(sql).get(...args);
            if (!row) return null;
            return col ? (row[col] ?? null) : row;
          },
          async all() { return { results: raw.prepare(sql).all(...args) }; },
          async run() {
            const info = raw.prepare(sql).run(...args);
            return { meta: { changes: Number(info.changes ?? 0) } };
          },
        };
        return stmt;
      },
    };
    try {
      const env = {
        DB: sqliteDb,
        AUTH_SETUP_TOKEN: "0123456789abcdef0123456789abcdef",
        DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/123456789/abcdef",
      };
      const ui = { config: {}, esc: (s) => s, renderIcon: () => "", renderFooter: () => "", render: () => new Response("ok") };
      const attempt = () => handleAuth(new Request("https://mikubeam.de/auth/setup", {
        method: "POST",
        headers: { origin: "https://mikubeam.de", "sec-fetch-site": "same-origin", "content-type": "application/json" },
        body: JSON.stringify({ secret: "wrong-secret" }),
      }), env, null, ui);

      for (let i = 0; i < 3; i++) assert.equal((await attempt()).status, 400);
      assert.equal(alertUpdateTried, true);
      assert.equal(webhookCalls, 0, "Stale alert UPDATE must not fire when count raced back to 1");
      const afterRace = JSON.parse(raw.prepare("SELECT value FROM site_settings WHERE key = 'setup-fail'").get().value);
      assert.equal(afterRace.count, 1);
      assert.equal(afterRace.alerted, 0);

      // Two more failures bring the fresh window to count = 3 and trigger the alert normally.
      assert.equal((await attempt()).status, 400);
      assert.equal(webhookCalls, 0);
      assert.equal((await attempt()).status, 400);
      assert.equal(webhookCalls, 1);
      const afterThird = JSON.parse(raw.prepare("SELECT value FROM site_settings WHERE key = 'setup-fail'").get().value);
      assert.equal(afterThird.count, 3);
      assert.ok(afterThird.alerted > 0);
    } finally {
      globalThis.fetch = origFetch;
      raw.close();
    }
  }

  // M6: Prototype property lookups rejected in transit-router and discord-leader
  assert.equal(computeTransitRoute(transitData, "toString", "constructor"), null);
  const leader = summarizeDiscordLeader([{ role: "toString", active: 1, updated: Date.now() }], Date.now(), "toString");
  assert.equal(leader.leader, null);
  assert.equal(leader.active.length, 0);

  // L1: public/_headers includes X-Frame-Options: DENY
  const headersFile = readFileSync(new URL("../public/_headers", import.meta.url), "utf8");
  assert.match(headersFile, /X-Frame-Options:\s*DENY/);

  // L7: parseVpmIndex blocks cleartext http:// download URLs
  const vpmHttp = parseVpmIndex({
    packages: {
      "de.mikubeam.http": {
        versions: { "1.0.0": { name: "de.mikubeam.http", version: "1.0.0", url: "http://insecure.example/a.zip" } },
      },
    },
  });
  assert.equal(vpmHttp.packages[0].url, null);

  // L8: yearAgoField caps Discord embed field at <= 1024 chars
  const hugeAgo = {
    label: "1 – 7 Jan 2025",
    plays: 500,
    songs: Array.from({ length: 10 }, (_, i) => ({ name: "*".repeat(80), artist: "_".repeat(80), plays: 50 - i })),
  };
  const field = yearAgoField(hugeAgo, { name: recapName, plays: (n) => `${n} plays` });
  assert.ok(field.value.length <= 1024);

  // M7: iconUrl rejects encoded traversal and unexpected query parameters, allows ?size=
  assert.equal(iconUrl("https://cdn.discordapp.com/app-icons/1/%2e%2e/a.png"), null);
  assert.equal(iconUrl("https://cdn.discordapp.com/app-icons/1/a.png?size=128"), "https://cdn.discordapp.com/app-icons/1/a.png?size=128");
  assert.equal(iconUrl("https://cdn.discordapp.com/app-icons/1/a.png?bust=1"), null);

  // Deploy hook allowlist accepts Cloudflare Workers Builds / Pages hooks and rejects arbitrary URLs
  assert.equal(
    safeDeployHookUrl("https://api.cloudflare.com/client/v4/workers/builds/deploy_hooks/abc-123_XYZ"),
    "https://api.cloudflare.com/client/v4/workers/builds/deploy_hooks/abc-123_XYZ",
  );
  assert.equal(
    safeDeployHookUrl("https://api.cloudflare.com/client/v4/pages/webhooks/deploy_hooks/abc-123"),
    "https://api.cloudflare.com/client/v4/pages/webhooks/deploy_hooks/abc-123",
  );
  assert.equal(safeDeployHookUrl("https://evil.example/client/v4/workers/builds/deploy_hooks/abc"), null);
  assert.equal(safeDeployHookUrl("https://api.cloudflare.com/client/v4/workers/builds/deploy_hooks/abc/"), null);
  assert.equal(safeDeployHookUrl("https://api.cloudflare.com/client/v4/workers/builds/deploy_hooks/abc?x=1"), null);
  assert.equal(safeDeployHookUrl("https://api.cloudflare.com/client/v4/workers/builds/deploy_hooks/abc#frag"), null);
  assert.equal(safeDeployHookUrl("http://api.cloudflare.com/client/v4/workers/builds/deploy_hooks/abc"), null);

  // Setup secret recovers cleanly when stored setup-fail value is malformed JSON
  {
    const db = mockDb();
    db.settings.set("setup-fail", "not-json");
    const env = { DB: db, AUTH_SETUP_TOKEN: "0123456789abcdef0123456789abcdef" };
    const ui = { config: {}, esc: (s) => s, renderIcon: () => "", renderFooter: () => "", render: () => new Response("ok") };
    const r = await handleAuth(new Request("https://mikubeam.de/auth/setup", {
      method: "POST",
      headers: { origin: "https://mikubeam.de", "sec-fetch-site": "same-origin", "content-type": "application/json" },
      body: JSON.stringify({ secret: "wrong-secret" }),
    }), env, null, ui);
    assert.equal(r.status, 400);
    assert.equal(JSON.parse(db.settings.get("setup-fail")).count, 1);
  }

  // M7: serveCover rejects chunked response exceeding 2 MiB when streamed
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024));
        controller.enqueue(new Uint8Array(1024 * 1024));
        controller.enqueue(new Uint8Array(1024));
        controller.close();
      },
    }), { headers: { "content-type": "image/png" } });
    const res = await serveCover("https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg");
    await assert.rejects(() => res.arrayBuffer());
  } finally {
    globalThis.fetch = origFetch;
  }
});
