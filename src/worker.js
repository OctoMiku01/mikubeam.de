import config from "../config.json";
// Local copies of fonts, brand icons and avatar, written by scripts/assets.mjs at build time.
import assets from "./generated/assets.json";

// The avatar as served from mikubeam.de itself (falls back to the configured URL).
const AVATAR = assets.avatar || config.avatar;
import { getAllStats, linkRepo } from "./github.js";
import { countVisit } from "./counter.js";
import { catchUpCovers, getArtistPage, setCoverEpoch, getMusicPage, getNow, getSongPage, getStreak, getTopGames, getTopSongs, getVoicePage, getYearPage, lookupCover, rememberCover, serveCover } from "./now.js";
import { renderMarkdown } from "./markdown.js";
import { privacyContent } from "./privacy.js";
import { fromDesktopProgram, savePresence } from "./presence.js";
import { getDiscordLeader, updateDiscordLeader } from "./discord-leader.js";
import { getWatching, pruneThumbs, saveWatching, serveThumb } from "./watching.js";
import { getFortnite, refreshFortnite, touchFortniteLive } from "./fortnite.js";
import { lobbybotSocket } from "./lobbybot.js";
// EXPERIMENT: Durable Object of the lobby bot (lobbybot.js); has to be exported by the main module.
export { LobbyBot } from "./lobbybot.js";
import { renderCard } from "./fortnite-card.js";
// Finished seasons, copied once from Fortnite Tracker (the APIs have no past seasons).
import pastSeasons from "./fortnite-seasons.json";
import { fortniteYears as yearsOf, pastSeasonList, topSeasons, yearHash } from "./fortnite-years.js";
// Recap images of the Fortnite years, drawn at build time ({ built, years: { "2026": "<hash>" } },
// scripts/fortnite-years.mjs).
import yearImageList from "./generated/fortnite-years.json";
const yearImages = yearImageList.years ?? {};
import { activeNotice, areaOf, getLinksConfig, getSession, getSettings, handleAuth, isAuthPath, needsLogin, safeNext, serveIcon, visitorFilter } from "./auth.js";
import { checkScrobbles } from "./watchdog.js";
import { CHECK_MINUTE, SEND_HOUR as WEEKLY_HOUR, sendWeeklyRecap } from "./weekly.js";
import { SEND_HOUR as MONTHLY_HOUR, sendMonthlyRecap } from "./monthly.js";
import { ensureSchema, getMusic, listenBrainz, localOffset, RANGES, videoId, yearStart } from "./music.js";
import { transitPage as renderTransitPage } from "./transit.js";
import { getVpmListing, vccAddRepoUrl, VPM_LISTING_URL, VPM_REPO_URL, VPM_SITE_URL } from "./vpm.js";
// Whether a cron run at `ms` falls into a recap's busy window (Berlin time): Sunday from the weekly
// check (19:50) to 10 minutes after sending (20:00), and the 1st of a month in the 10 minutes after
// the monthly recap's hour. Two runs each besides the check, in case a run is late or fails.
function recapRun(ms) {
  const d = new Date(ms + localOffset(ms));
  const minute = d.getUTCHours() * 60 + d.getUTCMinutes();
  if (d.getUTCDay() === 0 && minute >= CHECK_MINUTE && minute < WEEKLY_HOUR * 60 + 10) return true;
  return d.getUTCDate() === 1 && minute >= MONTHLY_HOUR * 60 && minute < MONTHLY_HOUR * 60 + 10;
}

// Date shown under the privacy policy; update it whenever src/privacy.js changes.
const PRIVACY_UPDATED = "21. Dezember 2026";

const worker = {
  // Cron trigger (wrangler.jsonc): looks up covers whose search failed earlier, warns on Discord
  // when no scrobbles have come in for two days (watchdog.js), and sends the weekly recap on Sunday
  // evening (weekly.js) and the monthly one on the 1st (monthly.js).
  // All of a run shares the 10 ms CPU limit, so the cover catch-up pauses in the few runs where a
  // recap checks or sends (recapRun); it catches up 5 minutes later.
  async scheduled(event, env, ctx) {
    // Indexes, triggers and running totals (music.js) first – the recaps read song_totals. Once set
    // up this is a single flag lookup per worker instance.
    const schema = ensureSchema(env).catch((err) => console.warn(`Schema: ${err.message}`));
    const after = (task) => ctx.waitUntil(schema.then(task));
    ctx.waitUntil(schema);
    if (!recapRun(event.scheduledTime ?? Date.now())) {
      after(() => catchUpCovers(env).catch((err) => console.warn(`Cover catch-up: ${err.message}`)));
      // Fortnite stats (fortnite.js): at most one refresh an hour, skipped in the recap runs too.
      after(() => refreshFortnite(config, env).catch((err) => console.warn(`Fortnite: ${err.message}`)));
      after(() => rebuildYearImages(env, event.scheduledTime ?? Date.now()).catch((err) => console.warn(`Fortnite year images: ${err.message}`)));
    }
    after(() => checkScrobbles(env));
    // Unused video thumbnails of the "Watching" row (watching.js), once a day at 03:00 UTC.
    const at = new Date(event.scheduledTime ?? Date.now());
    if (at.getUTCHours() === 3 && at.getUTCMinutes() < 5) after(() => pruneThumbs(env).catch((err) => console.warn(`Watching thumbnails: ${err.message}`)));
    after(() => sendWeeklyRecap(env));
    after(() => sendMonthlyRecap(env));
  },

  // Everything except the login pages; access = { session, hidden, filter } from serve() below.
  async route(request, env, ctx, access) {
    const { pathname, origin, searchParams } = new URL(request.url);
    // Games from the owner's Discord status, sent by the desktop program discord-presence.
    if (pathname === "/api/presence" && request.method === "POST") {
      return savePresence(request, env);
    }
    // The video the owner is watching, sent by the desktop program pc-presence (watching.js).
    if (pathname === "/api/watching" && request.method === "POST") {
      return saveWatching(request, env, fromDesktopProgram);
    }
    // Leader lease for Discord RPC/Gateway failover (primary → pc → phone).
    if (pathname === "/api/discord-leader") {
      if (request.method === "POST") return updateDiscordLeader(request, env, fromDesktopProgram);
      if (request.method === "GET") return getDiscordLeader(request, env, fromDesktopProgram);
    }
    // EXPERIMENT: the lobby bot program's WebSocket (lobbybot.js).
    if (pathname === "/api/lobbybot") return lobbybotSocket(request, env);
    // Songs from the owner's scrobbler apps (ListenBrainz API). A new song's cover is looked up
    // right away, so the page and the desktop program find it in the cache.
    if (pathname.startsWith("/1/")) {
      return listenBrainz(request, env, {
        onNowPlaying: (artist, track, url) => ctx.waitUntil(lookupCover(artist, track, env, videoId(url)).catch(() => {})),
        // /1/admin/… also takes the owner's login (the history page /admin/music).
        isOwner: () => getSession(request, env, ctx),
      });
    }
    // A cover the desktop program found itself after the site's search failed: { artist, track, url }.
    if (pathname === "/api/cover" && request.method === "POST") {
      if (!(await fromDesktopProgram(request, env))) return new Response("Not Found", { status: 404 });
      if (Number(request.headers.get("content-length") || 0) > 4096) return new Response("Payload Too Large", { status: 413 });
      const raw = await request.text();
      if (raw.length > 4096) return new Response("Payload Too Large", { status: 413 });
      let body = null;
      try { body = JSON.parse(raw); } catch {}
      const cleanStr = (v, max) => String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
      const artist = cleanStr(body?.artist, 200);
      const track = cleanStr(body?.track, 200);
      const url = cleanStr(body?.url, 1000);
      if (!artist || !track || !url) return new Response("Bad Request", { status: 400 });
      const kept = await rememberCover(artist, track, url, env).catch((err) => {
        console.warn(`Remember cover: ${err.message}`);
        return false;
      });
      return Response.json({ kept }, { headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "DENY" } });
    }
    if (pathname.startsWith("/watching/")) return serveThumb(pathname, env, ctx);
    if (pathname.startsWith("/icon/")) return serveIcon(pathname, env, ctx);
    // The recent matches as an HTML fragment for the auto-refresh switch on /fortnite (one row read).
    if (pathname === "/fortnite/recent") {
      const fn = await getFortnite(config, env);
      return new Response(renderRecentList(fn?.recent, () => "", fn?.infinite, fn?.runsOn === false), {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
          "referrer-policy": "strict-origin-when-cross-origin",
          "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
        },
      });
    }
    // The archived seasons, for the build script that draws the year images (scripts/fortnite-years.mjs).
    if (pathname === "/fortnite/archive.json") {
      const fn = await getFortnite(config, env);
      return Response.json({ archive: fn?.archive ?? [] }, {
        headers: {
          "cache-control": "public, max-age=300",
          vary: "Cookie",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
        },
      });
    }
    // The Fortnite link preview image (season stats), see fortniteCardResponse.
    if (pathname === "/fortnite/card.png") {
      return fortniteCardResponse(env, ctx, origin, searchParams.get("window") || "", access);
    }
    // The Music link preview image (listening stats / year in review), see musicCardResponse.
    if (pathname === "/music/card.png") {
      return musicCardResponse(env, ctx, origin, searchParams, access);
    }
    // /music/artist/<name>: one artist's plays, songs and history (a 404 page if never scrobbled).
    const artistName = /^\/music\/artist\/([^/]+)\/?$/.exec(pathname)?.[1];
    if (artistName) return artistResponse(config, origin, env, ctx, artistName);
    // /music/voice/<name>: the songs and artists of one voice synthesizer (from the VocaDB sync).
    const voiceName = /^\/music\/voice\/([^/]+)\/?$/.exec(pathname)?.[1];
    if (voiceName) return voiceResponse(config, origin, env, ctx, voiceName);
    // /music/song/<artist>/<track>: one song's plays and history ("/" in a name is sent as %2F).
    const songParts = /^\/music\/song\/([^/]+)\/([^/]+)\/?$/.exec(pathname);
    if (songParts) return songResponse(config, origin, env, ctx, songParts[1], songParts[2]);
    // /music/2026: the year in review, for any year from 2002 (Last.fm's start) up to now.
    const reviewYear = Number(/^\/music\/(\d{4})\/?$/.exec(pathname)?.[1]);
    const isReviewYear = reviewYear >= 2002 && reviewYear <= new Date(Date.now() + 3_600_000).getUTCFullYear();
    // The transit map's old address: shared route and stop links keep working.
    if (pathname === "/transit" || pathname === "/transit/") {
      return Response.redirect(`${origin}/gta6-transit${new URL(request.url).search}`, 301);
    }
    const page = pathname === "/" || pathname === "/index.html"
      ? homePage
      : pathname === "/mods" || pathname === "/mods/"
        ? modsPage
        : pathname === "/vpm" || pathname === "/vpm/"
          ? vpmPage
          : pathname === "/datenschutz" || pathname === "/privacy"
            ? privacyPage
            : pathname === "/music" || pathname === "/music/"
              ? musicPage
              : pathname === "/fortnite" || pathname === "/fortnite/"
                ? fortnitePage
                : pathname === "/gta6-transit" || pathname === "/gta6-transit/"
                  ? transitPage
                  : isReviewYear
                  ? yearPage
                  : null;
    if (page) {
      // Only the start page counts visitors and shows the "right now" box; all lookups run at once.
      const isHome = page === homePage;
      const isMusic = page === musicPage || page === yearPage;
      const isFortnite = page === fortnitePage;
      const isTransit = page === transitPage;
      const isVpm = page === vpmPage;
      // Boxes the owner hid from visitors (/admin) are neither looked up nor shown.
      const show = (box) => !access.hidden.includes(box);
      const { filter } = access;
      const liveLinks = isMusic || isFortnite || isTransit || isVpm ? { custom: false } : await getLinksConfig(env, config);
      const pageConfig = liveLinks.custom ? { ...config, socials: liveLinks.socials, links: liveLinks.links } : config;
      const [stats, visitors, now, topSongs, topGames, music, streak, fortnite, vpm] = await Promise.all([
        // Only /mods needs the release notes; leaving them out keeps the other pages light.
        // /music, /fortnite, /gta6-transit and /vpm show no links, so they need no GitHub data at all.
        isMusic || isFortnite || isTransit || isVpm ? {} : getAllStats(pageConfig.links ?? [], env, ctx, { notes: page === modsPage }),
        // The owner's own visits (logged in) aren't counted.
        isHome && config.counter ? countVisit(request, env, ctx, "home", { count: !access.session }) : null,
        isHome && config.now && show("now") ? getNow(config, env, ctx).then((n) => forVisitors(n, filter)) : null,
        isHome && config.now && show("topSongs")
          ? getTopSongs(config, env, ctx, filter ? { skip: (t) => filter.songBlocked(t.artist, t.name), extra: filter.extraSongs } : {})
          : null,
        isHome && config.now && show("topGames")
          ? getTopGames(config, env, filter ? { skip: (g) => filter.gameBlocked(g.name), extra: filter.extraGames } : {})
          : null,
        page === musicPage ? getMusicPage(config, env, ctx, searchParams.get("range"))
          : page === yearPage ? getYearPage(config, env, ctx, reviewYear) : null,
        isHome && config.now && show("topSongs") ? getStreak(config, env) : null,
        // A single stored row (fortnite.js), refreshed hourly by the cron run.
        (isHome && show("fortnite")) || isFortnite ? getFortnite(config, env) : null,
        isVpm ? getVpmListing(ctx) : null,
      ]);
      // /fortnite?window=season or =<past season id>; checked against the known seasons on the page.
      const fnRange = (searchParams.get("window") || "lifetime").slice(0, 60);
      return htmlResponse(pageConfig, origin, page(pageConfig, stats, { visitors, now, topSongs, topGames, music, year: reviewYear, streak, fortnite, fnRange, vpm, searchParams, owner: Boolean(access.session), hidden: access.hidden, notice: access.notice }));
    }
    // Atom feed of the latest mod releases, built from the same GitHub data as /mods.
    if (pathname === "/feed.xml") {
      const liveLinks = await getLinksConfig(env, config);
      const pageConfig = liveLinks.custom ? { ...config, socials: liveLinks.socials, links: liveLinks.links } : config;
      const stats = await getAllStats(pageConfig.links ?? [], env, ctx, { notes: true });
      return new Response(renderFeed(pageConfig, origin, stats), {
        headers: {
          "content-type": "application/atom+xml; charset=utf-8",
          "cache-control": "public, max-age=600",
          vary: "Cookie",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
          "content-security-policy": "default-src 'none'; sandbox",
        },
      });
    }
    // "Right now" box as an HTML fragment; the start page reloads it every 30 seconds.
    if (pathname === "/now" && config.now) {
      return new Response(access.hidden.includes("now") ? "" : renderNow(forVisitors(await getNow(config, env, ctx), access.filter)), {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
          "referrer-policy": "strict-origin-when-cross-origin",
          "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
        },
      });
    }
    // Cover lookup for the desktop program (only with its token, so strangers can't use up the
    // YouTube search quota).
    if (pathname === "/api/cover") {
      if (!(await fromDesktopProgram(request, env))) return new Response("Not Found", { status: 404 });
      const params = new URL(request.url).searchParams;
      const artist = (params.get("artist") || "").slice(0, 200);
      const track = (params.get("track") || "").slice(0, 200);
      if (!artist || !track) return new Response("Bad Request", { status: 400 });
      try {
        // The program asks for the song playing right now; its video (if any) gives the thumbnail.
        const current = await getMusic(env).catch(() => null);
        const video = current?.artist === artist && current?.name === track ? videoId(current.url) : null;
        return Response.json(await lookupCover(artist, track, env, video), { headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } });
      } catch (err) {
        console.warn(`API cover: ${err.message}`);
        // Search failed for now (not "no cover"): the program falls back to its own search.
        return new Response("Cover search failed", { status: 502, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } });
      }
    }
    // The current song for the desktop program's Discord status (same token as /api/presence).
    if (pathname === "/api/now-playing") {
      if (!(await fromDesktopProgram(request, env))) return new Response("Not Found", { status: 404 });
      return Response.json({ track: await getMusic(env) }, { headers: { "cache-control": "no-store" } });
    }
    // The video being watched, for the desktop program's Discord status ("Watching …", same token).
    if (pathname === "/api/watching-now") {
      if (!(await fromDesktopProgram(request, env))) return new Response("Not Found", { status: 404 });
      const watching = await getWatching(env).catch(() => null);
      const withUrl = (v) => (v ? { ...v, thumb: v.thumb ? origin + v.thumb : null } : null);
      return Response.json({ item: withUrl(watching?.item), secondary: withUrl(watching?.secondary) }, { headers: { "cache-control": "no-store" } });
    }
    if (pathname === "/cover") {
      return serveCover(new URL(request.url).searchParams.get("src"));
    }
    // Browsers and crawlers request /favicon.ico on their own; point them at the PNG.
    if (pathname === "/favicon.ico") {
      return Response.redirect(`${origin}/favicon.png`, 301);
    }
    // Static files from public/ never reach the worker, so anything else is a 404.
    return new Response("Not Found", { status: 404, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "DENY" } });
  },
};

// Entry point: the login pages first, then the access check (auth.js), then the site itself.
// Visitors without the session cookie cost nothing extra here: the settings are cached per worker
// instance and the session is only looked up when the cookie is there.
async function serve(request, env, ctx) {
  try {
    const url = new URL(request.url);
    if (isAuthPath(url.pathname)) {
      return await handleAuth(request, env, ctx, {
        config,
        esc,
        renderIcon,
        renderFooter,
        render: (page, { status = 200 } = {}) => htmlResponse(config, url.origin, page, {
          status,
          admin: true,
          imgSrc: page.path === "/admin/lobbybot"
            ? "'self' data: https://fortnite-api.com"
            : page.path === "/admin/links"
              ? "'self' data: https:"
              : "'self' data:",
        }),
      });
    }
    const area = areaOf(url.pathname);
    let session = null;
    let settings = null;
    let locked = false;
    if (area !== "api" && area !== "public") {
      [settings, session] = await Promise.all([getSettings(env), getSession(request, env, ctx)]);
      // Settings unreadable (database trouble, nothing cached): don't guess, a private site would go public.
      if (!settings && !session) {
        return new Response("Temporarily unavailable", {
          status: 503,
          headers: { "retry-after": "30", "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "DENY" },
        });
      }
      locked = !!settings && needsLogin(settings, area);
      // Covers set by hand on /admin/covers change this, so cached covers are looked up again.
      if (settings) setCoverEpoch(settings.coverEpoch);
      if (locked && !session) {
        const page = (request.method === "GET" || request.method === "HEAD")
          && !["/now", "/cover", "/feed.xml", "/fortnite/recent", "/fortnite/card.png", "/fortnite/archive.json", "/music/card.png"].includes(url.pathname)
          && !url.pathname.startsWith("/watching/")
          && !url.pathname.startsWith("/icon/");
        return page
          ? new Response(null, { status: 302, headers: { location: `/login?next=${encodeURIComponent(safeNext(url.pathname + url.search, "/"))}`, "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "DENY" } })
          : new Response("Login required", { status: 401, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "DENY" } });
      }
    }
    // Visitors: hidden boxes and the owner's privacy choices for the "right now" box (auth.js).
    const res = await worker.route(request, env, ctx, {
      session,
      locked,
      hidden: session ? [] : settings?.hidden ?? [],
      filter: session ? null : visitorFilter(settings),
      notice: activeNotice(settings),
    });
    // A page the owner opens counts as activity for the 5-minute Fortnite checks (fortnite.js).
    if (session && request.headers.get("sec-fetch-mode") === "navigate") ctx.waitUntil(touchFortniteLive(env));
    if (!session && !locked) return res;
    // Personal or protected: no shared or later reuse of the response.
    const out = new Response(res.body, res);
    out.headers.set("cache-control", "private, no-store");
    if (!session || !(out.headers.get("content-type") || "").startsWith("text/html")) return out;
    // Logged in: a small link to /admin in the top left corner of every page.
    return new HTMLRewriter().on("body", {
      element(body) {
        body.append('<a class="admin-chip" href="/admin" title="Verwaltung">Admin</a>', { html: true });
      },
    }).transform(out);
  } catch (err) {
    console.error(`Unhandled error: ${err?.message || err}`);
    return new Response("Internal Server Error", {
      status: 500,
      headers: { "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "DENY" },
    });
  }
}

export default {
  scheduled: (event, env, ctx) => worker.scheduled(event, env, ctx),
  fetch: serve,
};

// Built-in icons (Feather style). Anything else is looked up on simpleicons.org by slug.
const BUILTIN_ICONS = {
  mail: '<path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  globe: '<circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>',
  heart: '<path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78L12 21.23l8.84-8.84a5.5 5.5 0 0 0 0-7.78z"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
  package: '<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/>',
  "arrow-left": '<line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/>',
  // Fortnite year cards (Lucide shapes).
  timer: '<line x1="10" y1="2" x2="14" y2="2"/><line x1="12" y1="14" x2="15" y2="11"/><circle cx="12" cy="14" r="8"/>',
  gamepad: '<line x1="6" y1="11" x2="10" y2="11"/><line x1="8" y1="9" x2="8" y2="13"/><line x1="15" y1="12" x2="15.01" y2="12"/><line x1="18" y1="10" x2="18.01" y2="10"/><path d="M17.32 5H6.68a4 4 0 0 0-3.98 3.59l-.9 7.4a2.5 2.5 0 0 0 2.5 2.81c.9 0 1.7-.45 2.2-1.2L8 16h8l1.5 1.6c.5.75 1.3 1.2 2.2 1.2a2.5 2.5 0 0 0 2.5-2.81l-.9-7.4A4 4 0 0 0 17.32 5z"/>',
  trophy: '<path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6"/><path d="M18 9h1.5a2.5 2.5 0 0 0 0-5H18"/><path d="M4 22h16"/><path d="M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22"/><path d="M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22"/><path d="M18 2H6v7a6 6 0 0 0 12 0V2Z"/>',
  crosshair: '<circle cx="12" cy="12" r="10"/><line x1="22" y1="12" x2="18" y2="12"/><line x1="6" y1="12" x2="2" y2="12"/><line x1="12" y1="6" x2="12" y2="2"/><line x1="12" y1="22" x2="12" y2="18"/>',
  rss: '<path d="M4 11a9 9 0 0 1 9 9"/><path d="M4 4a16 16 0 0 1 16 16"/><circle cx="5" cy="19" r="1"/>',
  train: '<rect x="4" y="3" width="16" height="16" rx="3"/><path d="M4 11h16"/><path d="M12 3v8"/><path d="m8 19-2 3"/><path d="m18 22-2-3"/><circle cx="8.5" cy="15" r="1"/><circle cx="15.5" cy="15" r="1"/>',
};

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Only allow harmless URL schemes (no javascript:, data:, or protocol-relative //evil.example).
export function safeUrl(url) {
  const value = String(url ?? "").trim();
  if (/^(?:https?:\/\/|mailto:|tel:|\/(?![/\\])|#)/i.test(value)) return value;
  return "#";
}

// CSS values come from the config; strip characters that could break out of the declaration.
function css(value) {
  return String(value ?? "").replace(/[;{}<>]/g, "");
}

// Icon used as a mask so it takes the current text color (and the accent color on hover).
function maskIcon(url) {
  const clean = String(url).replace(/['"()\\\s]/g, "");
  return `<span class="icon brand" style="--icon:url('${esc(clean)}')" aria-hidden="true"></span>`;
}

// tint: true colors any image icon, false keeps original colors; by default only SVGs are colored.
function renderIcon(icon, tint) {
  if (!icon) return "";
  if (Object.hasOwn(BUILTIN_ICONS, icon)) {
    return `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${BUILTIN_ICONS[icon]}</svg>`;
  }
  if (/^(https?:|\/)/.test(icon)) {
    const url = safeUrl(icon);
    if (tint ?? /\.svg($|\?|#)/i.test(url)) return maskIcon(url);
    return `<img class="icon" src="${esc(url)}" alt="" aria-hidden="true">`;
  }
  // Brand icon from Simple Icons.
  const slug = icon.toLowerCase().replace(/[^a-z0-9]/g, "");
  return maskIcon(Object.hasOwn(assets.icons, slug) ? assets.icons[slug] : `https://cdn.simpleicons.org/${slug}`);
}

function isExternal(url) {
  return /^https?:/i.test(url);
}

// Returns attributes that make an element take part in the staggered entrance animation.
function animator() {
  let index = 0;
  return (kind = "rise") => ` data-anim="${kind}" style="--i:${index++}"`;
}

// 950 -> "950", 1234 -> "1.2k", 1500000 -> "1.5M"
function compactNumber(n) {
  if (n < 1000) return String(n);
  const [value, unit] = n < 1e6 ? [n / 1e3, "k"] : [n / 1e6, "M"];
  return `${value < 10 ? value.toFixed(1).replace(/\.0$/, "") : Math.round(value)}${unit}`;
}

// Small line under a project: latest version(s), stars and downloads from GitHub.
function renderStats(stats) {
  if (!stats) return "";
  const parts = [];
  const { versions } = stats;
  if (versions.length) {
    const mcs = versions.map((v) => v.mc).filter(Boolean);
    if (new Set(versions.map((v) => v.version)).size === 1) {
      // Same version for every Minecraft version: "v1.1.0 · MC 26.3 / 26.2"
      parts.push(`<span class="chip">v${esc(versions[0].version)}${mcs.length ? ` · MC ${esc(mcs.join(" / "))}` : ""}</span>`);
    } else {
      // Different versions: one chip each, "v0.5.7 · MC 26.3" "v0.4.17 · MC 26.2"
      for (const v of versions) {
        parts.push(`<span class="chip">v${esc(v.version)}${v.mc ? ` · MC ${esc(v.mc)}` : ""}</span>`);
      }
    }
  }
  if (stats.stars > 0) {
    parts.push(`<span class="stat" title="GitHub stars">★ ${compactNumber(stats.stars)}</span>`);
  }
  if (stats.downloads > 0) {
    parts.push(`<span class="stat" title="Downloads on GitHub">↓ ${compactNumber(stats.downloads)}</span>`);
  }
  return parts.length ? `<span class="link-meta">${parts.join("")}</span>` : "";
}

function renderLink(link, anim, stats = {}, compact = false) {
  if (link.type === "header") {
    return `<h2 class="section"${anim()}>${esc(link.label)}</h2>`;
  }
  const repo = linkRepo(link);
  const url = safeUrl(link.url);
  const external = isExternal(url);
  const target = external ? ' target="_blank" rel="noopener noreferrer"' : "";
  const classes = ["link", link.highlight ? "highlight" : "", compact ? "link-compact" : ""].filter(Boolean).join(" ");
  const arrowSvg = external
    ? '<svg class="link-arrow-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 11 11 5"/><path d="M6.25 5H11v4.75"/></svg>'
    : '<svg class="link-arrow-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8h9"/><path d="m8.75 4.25 3.75 3.75-3.75 3.75"/></svg>';
  return `<a class="${classes}" href="${esc(url)}"${target}${anim()}>
        <span class="link-icon">${renderIcon(link.icon, link.tint)}</span>
        <span class="link-text">
          <span class="link-label">${esc(link.label)}</span>
          ${link.description ? `<span class="link-desc">${esc(link.description)}</span>` : ""}
          ${repo ? renderStats(stats[repo]) : ""}
        </span>
        <span class="link-arrow" aria-hidden="true">${arrowSvg}</span>
      </a>`;
}

// Group consecutive simple links (no description, repo stats, or highlight) into a 2-column grid.
function renderLinks(links, anim, stats = {}) {
  const out = [];
  let compactRun = [];
  const flush = () => {
    if (!compactRun.length) return;
    if (compactRun.length >= 2) {
      out.push(`<div class="link-grid">\n      ${compactRun.map((l) => renderLink(l, anim, stats, true)).join("\n      ")}\n    </div>`);
    } else {
      out.push(renderLink(compactRun[0], anim, stats));
    }
    compactRun = [];
  };
  for (const item of links) {
    const isCompact = item.type !== "header" && !item.description && !linkRepo(item) && !item.highlight;
    if (isCompact) {
      compactRun.push(item);
    } else {
      flush();
      out.push(renderLink(item, anim, stats));
    }
  }
  flush();
  return out.join("\n      ");
}

function renderSocial(social, anim) {
  const url = safeUrl(social.url);
  const target = isExternal(url) ? ' target="_blank" rel="noopener noreferrer"' : "";
  const label = esc(social.label || social.icon);
  return `<a class="social" href="${esc(url)}"${target} aria-label="${label}" title="${label}"${anim("pop")}>${renderIcon(social.icon, social.tint)}</a>`;
}

// Embeds (Discord, Twitter, ...) need absolute URLs, so resolve paths like "/banner.jpg".
function absoluteUrl(url, origin) {
  const value = safeUrl(url);
  return value.startsWith("/") ? origin + value : value;
}

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

// Readable text color on top of an accent color (WCAG relative luminance).
function inkFor(hex) {
  const channel = (i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
  return luminance > 0.5 ? "#1b1b1b" : "#ffffff";
}

// Pixel art leek for the easter egg (diagonal, black outline): one character per pixel, "." is transparent.
const LEEK_PIXELS = [
  "................K....KK....",
  "...............KDK..KGDK...",
  "..............KGDK.KHGK....",
  "..............KGDKKHGK.....",
  "..............KDDKKGDK...K.",
  "..............KDKKHGK..KKHK",
  ".............KGDKHGDKKKHGDK",
  ".............KGDHGGKKHHGDK.",
  ".............KGHHGDHHGGKK..",
  "............KGDHGHHGGDKKKK.",
  "............KGHGHHGGDKGGGDK",
  "............KHHHGGDDDDDDKK.",
  "...........KLLGGGDDDDDKK...",
  "..........KYYLLGDDDKKK.....",
  ".........KVYYYGGKKK........",
  "........KVWWYYLK...........",
  ".......KVWWWWLK............",
  "......KVWWWWSK.............",
  ".....KVWWWWSK..............",
  "....KVWWWWSK...............",
  "...KVWWWWSK................",
  "..KVWWWWSK.................",
  ".KVWWWWSK..................",
  "KEEWWWSK...................",
  "KEEEWSK....................",
  "KEEEEK.....................",
  ".KEEK......................",
  "..KK.......................",
];
// Miku-style negi (long green onion): tube that splits into three cut-off ends, the main one hollow.
const NEGI_PIXELS = [
  ".....KKKKK............",
  "....KPPOOPK...........",
  "....KPOOODDK..........",
  "....KHHGGDDK..........",
  ".....KHGGGDK..........",
  ".....KHGGGDK..........",
  ".....KHHGGDK..........",
  ".....KHHGGDDK.........",
  "......KHGGDDK.........",
  "..KK..KHGGDDKK........",
  ".KPDKKKHGGGDPPK.......",
  "KPPGDDKHHGGDHPPK......",
  "KPHGGDDHHGGDGGK.......",
  ".KKHGGGDHGGDDDK.......",
  "...KHHGGHGGDDDK.......",
  "....KHHGHHLLDDK.......",
  ".....KHHHHLLDK........",
  "......KKHHLLGGK.......",
  "........KLGGGGK.......",
  "........KLLGGGK.......",
  "........KLLGGGK.......",
  ".........KLGGGGK......",
  ".........KLLGGGK......",
  ".........KLLGLGK......",
  "..........KLLLGK......",
  "..........KLLLGGK.....",
  "..........KLLLLGK.....",
  "...........KLLLGK.....",
  "...........KLLLLLK....",
  "...........KYYYYLK....",
  "............KYYYLK....",
  "............KYYYLK....",
  "............KYYYSSK...",
  ".............KVWWSK...",
  ".............KVWWSK...",
  ".............KVVWSK...",
  "..............KVWSSK..",
  "..............KVWWSK..",
  "..............KVWWSK..",
  "..............KVVWSK..",
  "...............KVWWSK.",
  "...............KVWWSK.",
  "...............KVVWSK.",
  "................KVWEK.",
  "................KEEEEK",
  "................KEEEEK",
  ".................KEEK.",
  "..................KK..",
];
const LEEK_COLORS = {
  K: "#141414", // outline
  D: "#1d6a2b", // dark leaf green
  G: "#2f9a3c", // leaf green
  H: "#5cc552", // leaf highlight
  L: "#9fdc4a", // lime band
  Y: "#d8f1b2", // pale green
  W: "#eef4e6", // white stalk
  V: "#ffffff", // stalk highlight
  S: "#bccab0", // stalk shadow
  E: "#e8e3a2", // yellowish root end
  O: "#0a2410", // hollow inside of a cut tube
  P: "#b7e886", // light rim of a cut end
};

// Turns the pixel rows into an SVG, merging same-colored runs into one rect each.
function pixelArtSvg(rows, colors) {
  let rects = "";
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length;) {
      const ch = row[x];
      let end = x + 1;
      while (row[end] === ch) end++;
      if (colors[ch]) rects += `<rect x="${x}" y="${y}" width="${end - x}" height="1" fill="${colors[ch]}"/>`;
      x = end;
    }
  });
  return `<svg viewBox="0 0 ${rows[0].length} ${rows.length}" shape-rendering="crispEdges" aria-hidden="true">${rects}</svg>`;
}
// [svg, width in px]: drawn at 2 screen pixels per pixel so the edges stay crisp.
const LEEK_SPRITES = [LEEK_PIXELS, NEGI_PIXELS].map((rows) => [pixelArtSvg(rows, LEEK_COLORS), rows[0].length * 2]);

// JSON that is safe to put inside a <script> tag.
const jsonForScript = (value) => JSON.stringify(value).replace(/</g, "\\u003c");

// Discord & co. cache embed images per URL. The banner is generated from the config,
// so a hash of the config as ?v= makes them fetch the new image after every change.
function configVersion(c) {
  let hash = 0x811c9dc5;
  for (const ch of JSON.stringify(c)) {
    hash = Math.imul(hash ^ ch.charCodeAt(0), 0x01000193);
  }
  return (hash >>> 0).toString(36);
}
const CONFIG_VERSION = configVersion(config);

// Start page: profile, socials and all links.
// "You are visitor no. 000042" with each digit in its own little glowing box.
function renderCounter(visitors, anim) {
  if (typeof visitors !== "number") return "";
  const digits = String(visitors).padStart(6, "0");
  const slot = anim();
  return `<div class="counter" title="${esc(visitors.toLocaleString("en-US"))} visits">
      <span class="counter-label"${slot}>you are visitor no.</span>
      <span class="counter-digits"${slot} aria-label="${visitors}">${[...digits].map((d) => `<span>${d}</span>`).join("")}</span>
    </div>`;
}

// "3 min ago", "2 h ago"
function timeAgo(ms) {
  const minutes = Math.max(1, Math.round((Date.now() - ms) / 60000));
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours} h ago` : `${Math.round(hours / 24)} d ago`;
}


// Position in a video: "4:05", "1:02:09".
function clock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

// "25 min", "1 h 20 min"
function duration(ms) {
  const minutes = Math.max(1, Math.floor((Date.now() - ms) / 60000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

// The "right now" data as visitors may see it (filter from auth.js visitorFilter, null = all):
// during a pause no music, games or videos; blocked songs and games never; and a song, game or video
// from the latest pause stays hidden afterwards as "last listened / played / watched" too. The
// Twitch row stays.
function forVisitors(now, filter) {
  if (!now || !filter) return now;
  let { music, games, watching } = now;
  if (watching) {
    watching = {
      item: filter.paused ? null : watching.item,
      secondary: filter.paused ? null : watching.secondary,
      last: watching.last && !filter.paused && !filter.inPause(watching.last.endedAt) ? watching.last : null,
    };
  }
  if (music && (filter.paused || filter.songBlocked(music.artist, music.name) || filter.inPause(music.playedAt))) music = null;
  if (games) {
    const playing = filter.paused ? [] : (games.games ?? []).filter((g) => !filter.gameBlocked(g.name));
    const last = games.last && !filter.paused && !filter.gameBlocked(games.last.name) && !filter.inPause(games.last.endedAt) ? games.last : null;
    games = { games: playing, last };
  }
  return { ...now, music, games, watching };
}

// Inner HTML of the "right now" box; empty when there is nothing to show.
function renderNow(now, anim = () => "") {
  if (!now) return "";
  const slot = anim();
  const rows = [];
  const { twitch, music, games, watching } = now;
  if (twitch?.live) {
    const details = [twitch.game, `${compactNumber(twitch.viewers ?? 0)} watching`].filter(Boolean).join(" · ");
    rows.push(`<a class="now-row now-live" href="${esc(safeUrl(twitch.url))}" target="_blank" rel="noopener noreferrer"${slot}>
        <span class="live-badge"><span class="live-dot"></span>LIVE</span>
        <span class="now-text"><span class="now-title">${esc(twitch.title)}</span><span class="now-sub">${esc(details)}</span></span>
      </a>`);
  }
  // Games from Discord; the one being streamed is already in the LIVE row. When nothing is played,
  // the last game takes their place – like the last song, however long ago that was.
  const streamed = twitch?.live ? String(twitch.game ?? "").toLowerCase() : null;
  const playing = (games?.games ?? []).filter((g) => g.name.toLowerCase() !== streamed);
  const gameRow = (game, label, sub) => `<div class="now-row now-game"${slot}>
        ${game.icon
          ? `<img class="cover" src="${esc(game.icon)}" alt="" width="44" height="44" loading="lazy">`
          : `<span class="cover cover-empty">🎮</span>`}
        <span class="now-text"><span class="now-label">${esc(label)}</span><span class="now-title">${esc(game.name)}</span>${sub ? `<span class="now-sub">${esc(sub)}</span>` : ""}</span>
      </div>`;
  for (const game of playing) {
    const label = game.start ? `Playing · ${duration(game.start)}` : "Playing";
    rows.push(gameRow(game, label, [game.details, game.state].filter(Boolean).join(" · ")));
  }
  const last = games?.last;
  if (!playing.length && last?.name && !(games.games ?? []).length) {
    rows.push(gameRow(last, last.endedAt ? `Last played · ${timeAgo(last.endedAt)}` : "Last played", last.details));
  }
  // The video being watched (pc-presence), or otherwise the last one – like the last game.
  const video = watching?.item ?? watching?.last;
  if (video?.title) {
    // Watching: where in the video (counted on in the browser, see the page script), or for a live
    // stream / unknown length how long already. Paused: the position stands still.
    let label;
    if (watching.item) {
      const { position: pos, duration: length, paused } = video;
      const where = pos != null && length
        ? `<span class="vt" data-pos="${pos}" data-dur="${length}"${paused ? "" : " data-run"}>${clock(pos)} / ${clock(length)}</span>`
        : esc(duration(video.start));
      label = `${paused ? "Paused" : "Watching"} · ${where}`;
    } else {
      label = esc(video.endedAt ? `Last watched · ${timeAgo(video.endedAt)}` : "Last watched");
    }
    const devIcon = (d) => (d === "phone"
      ? '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="2" width="12" height="20" rx="2.5"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>'
      : '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>');
    const devPill = (video.device === "pc" || video.device === "phone")
      ? `<span class="now-device">${devIcon(video.device)}${watching.item ? `on ${video.device === "phone" ? "Phone" : "PC"}` : video.device === "phone" ? "Phone" : "PC"}</span>`
      : "";
    const secondary = watching.item && watching.secondary?.title
      ? `<span class="now-secondary">${devIcon(watching.secondary.device)}<span>${esc(`${watching.secondary.paused ? "Paused on" : "Also on"} ${watching.secondary.device === "phone" ? "Phone" : "PC"}: ${watching.secondary.title}`)}</span></span>`
      : "";
    rows.push(`<div class="now-row now-video"${slot}>
        ${video.thumb
          ? `<img class="cover" src="${esc(video.thumb)}" alt="" width="44" height="44" loading="lazy">`
          : `<span class="cover cover-empty">📺</span>`}
        <span class="now-text"><span class="now-label-row"><span class="now-label">${label}</span>${devPill}</span><span class="now-title">${esc(video.title)}</span>${video.channel ? `<span class="now-sub">${esc(video.channel)}</span>` : ""}${secondary}</span>
      </div>`);
  }
  // The current song, or otherwise the last one played – however long ago that was.
  if (music?.name) {
    const label = music.playing ? "Listening to" : music.playedAt ? `Last listened · ${timeAgo(music.playedAt)}` : "Last listened";
    rows.push(`<a class="now-row now-music${music.playing ? " playing" : ""}" href="${esc(safeUrl(music.url))}" target="_blank" rel="noopener noreferrer"${slot}>
        ${music.cover
          // Square cover; 16:9 YouTube thumbnails are cropped to their center, where the album art sits.
          ? `<img class="cover" src="${esc(music.cover)}" alt="" width="44" height="44" loading="lazy">`
          : `<span class="cover cover-empty">♪</span>`}
        <span class="now-text"><span class="now-label">${esc(label)}</span><span class="now-title">${esc(music.name)}</span><span class="now-sub">${esc(music.artist)}</span></span>
        ${music.playing ? '<span class="eq" aria-hidden="true"><i></i><i></i><i></i></span>' : ""}
      </a>`);
  }
  return rows.join("\n      ");
}

// "Top songs this week": rank, cover, title, artist and play count, linked to YouTube.
function renderTopSongs(songs, anim, streak) {
  if (!songs?.length) return "";
  // "🔥 13 days in a row" from 2 days on; the tooltip says since when.
  const streakLine = streak?.days >= 2
    ? `<p class="streak"${anim()} title="${esc(`Music every day since ${dayLabel(streak.since)}`)}">🔥 ${streak.days} days in a row</p>`
    : "";
  return `<h2 class="section"${anim()}>Top songs this week</h2>
    ${streakLine}
    <ol class="top-songs"${anim()}>
      ${songs.map((s, i) => `<li><a href="${esc(safeUrl(s.url))}" target="_blank" rel="noopener noreferrer">
        <span class="rank">${i + 1}</span>
        ${s.cover ? `<img class="cover" src="${esc(s.cover)}" alt="" width="40" height="40" loading="lazy">` : `<span class="cover cover-empty">♪</span>`}
        <span class="now-text"><span class="now-title">${esc(s.name)}</span><span class="now-sub">${esc(s.artist)}</span></span>
        <span class="plays" title="Plays in the last 7 days">${s.plays}×</span>
      </a></li>`).join("\n      ")}
      <li class="more"><a href="/music">All music stats →</a></li>
    </ol>`;
}

// "3 h 20 min", "45 min"
function playTime(ms) {
  const minutes = Math.max(1, Math.round(ms / 60000));
  const hours = Math.floor(minutes / 60);
  if (!hours) return `${minutes} min`;
  return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

// "Top games this week": rank, icon, name and play time from the Discord status.
function renderTopGames(games, anim) {
  if (!games?.length) return "";
  return `<h2 class="section"${anim()}>Top games this week</h2>
    <ol class="top-songs top-games"${anim()}>
      ${games.map((g, i) => `<li><div class="top-row">
        <span class="rank">${i + 1}</span>
        ${g.icon ? `<img class="cover" src="${esc(g.icon)}" alt="" width="40" height="40" loading="lazy">` : `<span class="cover cover-empty">🎮</span>`}
        <span class="now-text"><span class="now-title">${esc(g.name)}</span></span>
        <span class="plays" title="Play time in the last 7 days">${playTime(g.ms)}</span>
      </div></li>`).join("\n      ")}
    </ol>`;
}

// ---------- Fortnite: box on the start page and /fortnite (data from fortnite.js) ----------

// Past seasons from Fortnite Tracker carry their K/D as a number (kd), the API's stats the deaths.
const kd = (s) => (s.kd != null ? s.kd : s.deaths ? s.kills / s.deaths : s.kills).toFixed(2);
const winRate = (s) => `${(s.matches ? (s.wins / s.matches) * 100 : 0).toFixed(1)} %`;
const FN_MODES = { solo: "Solo", duo: "Duos", trio: "Trios", squad: "Squads", ltm: "Other modes" };
const FN_INPUTS = { keyboardMouse: "Keyboard & mouse", gamepad: "Controller", touch: "Touch" };

// Start page: two rows of the same four numbers – wins, win rate, K/D and matches – for lifetime
// and the current season (a short note while the season has no matches), then the link to
// /fortnite. Left out until the first refresh has stored any stats.
function renderFortniteBox(fn, anim) {
  const o = fn?.lifetime?.overall;
  if (!o) return "";
  const s = fn.season?.overall;
  const mini = (value, label, title = "") => `<div${title ? ` title="${esc(title)}"` : ""}><strong>${esc(value)}</strong><span>${esc(label)}</span></div>`;
  const row = (st, what) => `<div class="fn-mini" role="group" aria-label="${what}">
        ${mini(compactNumber(st.wins), "Wins", `${st.wins.toLocaleString("en-US")} Victory Royales (${what.toLowerCase()})`)}
        ${mini(winRate(st), "Win rate")}
        ${mini(kd(st), "K/D", `${st.kills.toLocaleString("en-US")} kills (${what.toLowerCase()})`)}
        ${mini(compactNumber(st.matches), "Matches", `${st.matches.toLocaleString("en-US")} matches (${what.toLowerCase()})`)}
      </div>`;
  const level = fn.level ? ` · level ${fn.level}` : "";
  return `<h2 class="section"${anim()}>Fortnite</h2>
    <div class="fn-box"${anim()}>
      <p class="fn-row-label">Lifetime</p>
      ${row(o, "Lifetime")}
      <p class="fn-row-label">This season${esc(level)}</p>
      ${s ? row(s, "This season") : `<p class="fn-season">No matches yet</p>`}
      <a class="fn-more" href="/fortnite">All Fortnite stats →</a>
    </div>`;
}

function homePage(c, stats, { visitors, now, topSongs, topGames, streak, fortnite, hidden = [], notice = null } = {}) {
  const bio = esc(c.bio).replace(/\n/g, "<br>");
  return {
    path: "/",
    loader: true,
    content: (anim) => `
    ${AVATAR ? `<img class="avatar" src="${esc(safeUrl(AVATAR))}" alt="${esc(c.name)}" width="112" height="112"${anim("avatar")}>` : ""}
    <h1${anim()}>${esc(c.name)}</h1>
    ${c.handle ? `<p class="handle"${anim()}>${esc(c.handle)}</p>` : ""}
    ${c.bio ? `<p class="bio"${anim()}>${bio}</p>` : ""}
    ${notice ? `<p class="status-note"${anim()}>${notice.link
      ? `<a href="${esc(safeUrl(notice.link))}"${/^https?:/i.test(notice.link) ? ' target="_blank" rel="noopener noreferrer"' : ""}>${esc(notice.text)}</a>`
      : esc(notice.text)}</p>` : ""}
    ${c.socials?.length ? `<nav class="socials" aria-label="Social Media">
      ${c.socials.map((s) => renderSocial(s, anim)).join("\n      ")}
    </nav>` : ""}
    ${c.now && !hidden.includes("now") ? `<div class="now" aria-live="polite">${renderNow(now, anim)}</div>` : ""}
    ${topSongs?.length || topGames?.length || fortnite?.lifetime ? `<div class="top-wrap">${renderTopSongs(topSongs, anim, streak)}${renderFortniteBox(fortnite, anim)}${renderTopGames(topGames, anim)}</div>` : ""}
    <div class="links">
      ${renderLinks(c.links ?? [], anim, stats)}
    </div>
    ${c.counter && !hidden.includes("counter") ? renderCounter(visitors, anim) : ""}
    ${renderFooter(c, anim)}`,
  };
}

const formatDate = (iso) =>
  new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

const formatSize = (bytes) =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

// One card on /mods: description, facts and a download button per Minecraft version.
function renderModCard(link, stats, anim) {
  const description = link.description || stats?.description || "";
  const repoUrl = safeUrl(stats?.url || link.url);
  const facts = [];
  if (stats?.downloads > 0) facts.push(`↓ ${compactNumber(stats.downloads)} downloads`);
  if (stats?.stars > 0) facts.push(`★ ${compactNumber(stats.stars)}`);
  if (stats?.updatedAt) facts.push(`Updated ${formatDate(stats.updatedAt)}`);
  if (stats?.license) facts.push(esc(stats.license));

  const rows = (stats?.versions ?? []).map((v) => {
    const label = `${v.mc ? `<span class="mc">MC ${esc(v.mc)}</span>` : ""}<span class="ver">v${esc(v.version)}</span>`;
    const button = v.jar
      ? `<a class="dl" href="${esc(safeUrl(v.jar.url))}" title="${esc(v.jar.name)}">${renderIcon("download")}<span>Download</span><small>${formatSize(v.jar.size)}</small></a>`
      : `<a class="dl secondary" href="${esc(safeUrl(v.url))}" target="_blank" rel="noopener noreferrer">Release page</a>`;
    return `<li class="release">${label}${button}</li>`;
  });

  // "What's new": the notes of the newest Minecraft version's release (versions are sorted by MC
  // version), unless another one came out more than a day later. Collapsed by default.
  const DAY_MS = 24 * 60 * 60 * 1000;
  const newest = (stats?.versions ?? []).reduce(
    (best, v) => (best && Date.parse(v.date) - Date.parse(best.date) <= DAY_MS ? best : v),
    null,
  );
  const notes = newest?.notes ? renderMarkdown(newest.notes) : "";
  const whatsNew = notes
    ? `<details class="notes">
          <summary>What's new in v${esc(newest.version)}${newest.mc ? ` <span>(MC ${esc(newest.mc)})</span>` : ""}</summary>
          <div class="notes-body">${notes}</div>
        </details>`
    : "";

  return `<article class="mod"${anim()}>
        <header>
          <h3>${esc(link.label)}</h3>
          ${description ? `<p>${esc(description)}</p>` : ""}
          ${facts.length ? `<p class="facts">${facts.join("<span aria-hidden=\"true\"> · </span>")}</p>` : ""}
        </header>
        ${rows.length
          ? `<ul class="releases">${rows.join("")}</ul>`
          : `<p class="empty">No release info right now – see GitHub.</p>`}
        ${whatsNew}
        <footer>
          <a href="${esc(repoUrl)}" target="_blank" rel="noopener noreferrer">${renderIcon("github")}Source</a>
          <a href="${esc(repoUrl)}/releases" target="_blank" rel="noopener noreferrer">All versions</a>
        </footer>
      </article>`;
}

// Footer on every page: the configured text plus the link to the privacy policy.
function renderFooter(c, anim) {
  const parts = [c.footer ? esc(c.footer) : "", '<a href="/datenschutz">Datenschutz</a>'].filter(Boolean);
  return `<footer${anim()}>${parts.join('<span aria-hidden="true"> · </span>')}</footer>`;
}

// ---------- /music: listening statistics from the scrobbles in D1 ----------

const RANGE_ORDER = ["week", "month", "year", "all"];
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// "45 min", "3 h 20 min", "37 h"
function listenTime(ms) {
  const minutes = Math.round(ms / 60000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 10 && minutes % 60 ? `${hours} h ${minutes % 60} min` : `${compactNumber(Math.round(minutes / 60))} h`;
}

// A local (Berlin) date as "1 Dec, 18:45".
function localDateTime(ms) {
  const d = new Date(ms + localOffset(ms));
  const time = `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
  return `${d.getUTCDate()} ${MONTH_NAMES[d.getUTCMonth()]}, ${time}`;
}

// The bars of the activity chart: every day or month of the range, empty ones included.
function chartBars(chart, range) {
  const now = Date.now();
  const plays = new Map(chart.buckets.map((b) => [b.key, b.plays]));
  if (chart.unit === "day") {
    const days = range === "week" ? 7 : 30;
    const today = Math.floor((now + localOffset(now)) / 86_400_000);
    return Array.from({ length: days }, (_, i) => {
      const day = today - days + 1 + i;
      const d = new Date(day * 86_400_000);
      return {
        plays: plays.get(day) ?? 0,
        label: days === 7 ? WEEKDAY_NAMES[d.getUTCDay()] : String(d.getUTCDate()),
        title: `${WEEKDAY_NAMES[d.getUTCDay()]} ${d.getUTCDate()} ${MONTH_NAMES[d.getUTCMonth()]}`,
      };
    });
  }
  const local = new Date(now + localOffset(now));
  const current = local.getUTCFullYear() * 12 + local.getUTCMonth();
  const keys = [...plays.keys()].sort();
  const first = range === "year" || !keys.length
    ? current - 11
    : Math.min(current, Number(keys[0].slice(0, 4)) * 12 + Number(keys[0].slice(5, 7)) - 1);
  const months = [];
  for (let m = first; m <= current; m++) {
    const year = Math.floor(m / 12);
    const key = `${year}-${String((m % 12) + 1).padStart(2, "0")}`;
    months.push({ year, plays: plays.get(key) ?? 0, label: MONTH_NAMES[m % 12], title: `${MONTH_NAMES[m % 12]} ${year}` });
  }
  if (months.length <= 36) return months;
  // Many years of history: one bar per year.
  const years = new Map();
  for (const m of months) years.set(m.year, (years.get(m.year) ?? 0) + m.plays);
  return [...years].map(([year, total]) => ({ plays: total, label: String(year), title: String(year) }));
}

// A round scale for the y-axis: the top value and the steps up to it (about 4 of them,
// in steps of 1, 2 or 5 × 10ⁿ), e.g. max 52 → 0, 20, 40, 60.
function axisTicks(max) {
  const rough = Math.max(1, max / 4);
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map((f) => f * power).find((v) => v >= rough);
  const top = Math.max(step, Math.ceil(max / step) * step);
  const ticks = [];
  for (let v = 0; v <= top; v += step) ticks.push(v);
  return { top, ticks };
}

// Bar chart with a y-axis ("Plays", round steps and grid lines). With few bars, each bar also
// shows its exact number; otherwise the number is in the tooltip. Each bar's number is b.plays;
// unit names it for the axis and tooltips (e.g. matches on /fortnite).
function renderBars(bars, what, anim, unit = { axis: "Plays", one: "play", many: "plays" }) {
  const max = Math.max(1, ...bars.map((b) => b.plays));
  const { top, ticks } = axisTicks(max);
  const step = bars.length <= 14 ? 1 : Math.ceil(bars.length / 8);
  const counts = bars.length <= 12;
  const peak = bars.reduce((best, b) => (b.plays > best.plays ? b : best), bars[0]);
  const summary = peak?.plays ? `${what}: most ${unit.many} ${peak.title} (${peak.plays})` : `${what}: no ${unit.many}`;
  const y = (v) => `${((v / top) * 100).toFixed(1)}%`;
  const axisWidth = String(top).length;
  return `<figure class="chart"${anim()}>
      <figcaption class="y-title">${esc(unit.axis)}</figcaption>
      <div class="chart-grid${counts ? " with-counts" : ""}" style="--axis:${axisWidth}ch">
        <div class="y-axis" aria-hidden="true">${ticks.map((t) => `<span style="--y:${y(t)}">${compactNumber(t)}</span>`).join("")}</div>
        <div class="plot">
          <div class="grid-lines" aria-hidden="true">${ticks.map((t) => `<i style="--y:${y(t)}"></i>`).join("")}</div>
          <div class="bars" role="img" aria-label="${esc(summary)}">
            ${bars.map((b) => `<span class="bar" style="--h:${y(b.plays)}" title="${esc(`${b.title}: ${b.plays} ${b.plays === 1 ? unit.one : unit.many}`)}">${counts && b.plays ? `<b>${compactNumber(b.plays)}</b>` : ""}</span>`).join("")}
          </div>
        </div>
        <div></div>
        <div class="bar-labels" aria-hidden="true">${bars.map((b, i) => `<span>${i % step === 0 ? esc(b.label) : ""}</span>`).join("")}</div>
      </div>
    </figure>`;
}

// Heatmap of plays by weekday (rows, Monday first) and hour (columns, local time), in 5 shades
// of the accent colour; the exact number is in each cell's tooltip.
const HEAT_SHADES = [0, 0.3, 0.5, 0.75, 1];
function renderHeatmap(grid, anim) {
  const max = Math.max(1, ...grid.flat());
  const shade = (n) => (n ? HEAT_SHADES[Math.min(4, Math.ceil((n / max) * 4))] : 0);
  let peak = { plays: 0 };
  grid.forEach((row, d) => row.forEach((plays, h) => { if (plays > peak.plays) peak = { plays, d, h }; }));
  const summary = peak.plays
    ? `Plays by day and hour: most on ${LONG_WEEKDAYS_MON_FIRST[peak.d]} between ${peak.h}:00 and ${peak.h + 1}:00 (${peak.plays})`
    : "Plays by day and hour: no plays";
  const cells = grid.map((row, d) => `<span class="heat-day">${WEEKDAYS_MON_FIRST[d]}</span>${row.map((plays, h) =>
    `<i style="--a:${shade(plays)}" title="${WEEKDAYS_MON_FIRST[d]} ${h}:00–${h + 1}:00: ${plays} ${plays === 1 ? "play" : "plays"}"></i>`).join("")}`).join("");
  const hours = Array.from({ length: 8 }, (_, i) => `<span>${i * 3}</span>`).join("");
  return `<figure class="chart heatmap"${anim()}>
      <div class="heat-grid" role="img" aria-label="${esc(summary)}">${cells}<span></span>${hours}</div>
      <figcaption class="heat-legend" aria-hidden="true">Less ${HEAT_SHADES.map((a) => `<i style="--a:${a}"></i>`).join("")} More</figcaption>
    </figure>`;
}

// "Voices": plays per voice synthesizer (Hatsune Miku, Kasane Teto …) as horizontal bars, from the
// VocaDB facts scripts/vocadb-sync.mjs stores; plus how many of the plays have a known voice. Left
// out while nothing is known (before the first sync, or a cached page from before).
function renderVoices(voices, totalPlays, anim) {
  return renderShares("Voices", "voice", voices, totalPlays, anim, { link: voicePath });
}

// "Genres": the same for the songs' genres (VocaDB tags, two per song at most).
function renderGenres(genres, totalPlays, anim) {
  return renderShares("Genres", "genre", genres, totalPlays, anim);
}

// Horizontal bars of plays per name ({ list: [{ name, plays }], plays: plays with any name known }).
// link(name) = the page a name links to; caption replaces the "known for" note.
function renderShares(heading, noun, data, totalPlays, anim, { link = null, caption = null } = {}) {
  if (!data?.list?.length) return "";
  const max = Math.max(1, ...data.list.map((v) => v.plays));
  const share = totalPlays ? Math.round((data.plays / totalPlays) * 100) : 0;
  const rows = data.list.map((v) => {
    const pct = data.plays ? Math.round((v.plays / data.plays) * 100) : 0;
    return `<li title="${esc(`${v.name}: ${v.plays} ${v.plays === 1 ? "play" : "plays"} (${pct} % of the plays with a known ${noun})`)}">
        ${link ? `<a class="voice-name" href="${esc(link(v.name))}">${esc(v.name)}</a>` : `<span class="voice-name">${esc(v.name)}</span>`}
        <span class="voice-bar" aria-hidden="true"><i style="--w:${((v.plays / max) * 100).toFixed(1)}%"></i></span>
        <span class="voice-plays">${compactNumber(v.plays)}</span>
      </li>`;
  }).join("");
  const Noun = noun[0].toUpperCase() + noun.slice(1);
  return `<h2 class="section"${anim()}>${heading}</h2>
    <figure class="chart voices"${anim()}>
      <ol class="voice-list">${rows}</ol>
      <figcaption class="voice-note">${caption ? esc(caption) : `${Noun} known for ${share} % of the plays`} · from <a href="https://vocadb.net" target="_blank" rel="noopener noreferrer">VocaDB</a></figcaption>
    </figure>`;
}

// "Release years": plays by the year the songs came out (every year from the oldest to the newest,
// empty ones included), and the oldest song played. Left out while no year is known.
function renderReleaseYears(releases, anim) {
  if (!releases?.years?.length) return "";
  const plays = new Map(releases.years.map((y) => [y.year, y.plays]));
  const first = releases.years[0].year;
  const last = releases.years.at(-1).year;
  const bars = [];
  for (let year = first; year <= last; year++) bars.push({ plays: plays.get(year) ?? 0, label: String(year), title: `Songs from ${year}` });
  const o = releases.oldest;
  const oldest = o
    ? `<p class="oldest-song"${anim()}>Oldest song: <a href="${esc(songPath(o.artist, o.name))}">${esc(o.name)}</a> – ${esc(o.artist)} (${o.year})</p>`
    : "";
  return `<h2 class="section"${anim()}>Release years</h2>
    ${renderBars(bars, "Plays by release year", anim)}
    ${oldest}`;
}

// GitHub-style 365/366-day activity heatmap for /music/<year>, built from play_hours and frozen
// inside year_reviews for past years.
function renderYearCalendar(year, calendar, anim) {
  if (!Array.isArray(calendar) || !calendar.length) return "";
  const max = Math.max(1, ...calendar);
  const shade = (n) => (n ? HEAT_SHADES[Math.min(4, Math.ceil((n / max) * 4))] : 0);
  const firstDate = new Date(Date.UTC(year, 0, 1));
  const lead = (firstDate.getUTCDay() + 6) % 7; // Monday = 0
  const totalCols = Math.ceil((lead + calendar.length) / 7);
  const activeDays = calendar.filter((n) => n > 0).length;
  let peak = { day: 0, plays: 0 };
  calendar.forEach((plays, i) => { if (plays > peak.plays) peak = { day: i, plays }; });
  const dayText = (idx) => {
    const d = new Date(Date.UTC(year, 0, 1 + idx));
    return `${d.getUTCDate()} ${MONTH_NAMES[d.getUTCMonth()]} ${year}`;
  };
  const summary = peak.plays
    ? `Daily listening activity in ${year}: ${activeDays} active days, peak ${peak.plays} ${peak.plays === 1 ? "play" : "plays"} on ${dayText(peak.day)}`
    : `Daily listening activity in ${year}: no plays`;
  // Month label above the column containing the 1st of each month.
  const monthLabels = [];
  let cursor = 0;
  for (let m = 0; m < 12; m++) {
    const col = Math.floor((lead + cursor) / 7) + 1;
    monthLabels.push(`<span style="grid-column:${col}">${MONTH_NAMES[m]}</span>`);
    cursor += new Date(Date.UTC(year, m + 1, 0)).getUTCDate();
  }
  const cells = [];
  for (let i = 0; i < lead; i++) cells.push('<i class="cal-pad" aria-hidden="true"></i>');
  for (let i = 0; i < calendar.length; i++) {
    const plays = calendar[i];
    cells.push(`<i style="--a:${shade(plays)}" title="${esc(`${dayText(i)}: ${plays} ${plays === 1 ? "play" : "plays"}`)}"></i>`);
  }
  const dayCol = ["Mon", "", "Wed", "", "Fri", "", ""].map((d) => `<span>${d}</span>`).join("");
  return `<h2 class="section"${anim()}>Daily activity</h2>
    <figure class="chart cal-heatmap"${anim()}>
      <div class="cal-scroll" role="img" aria-label="${esc(summary)}">
        <div class="cal-inner" style="--cols:${totalCols}">
          <div class="cal-months" aria-hidden="true">${monthLabels.join("")}</div>
          <div class="cal-body">
            <div class="cal-days" aria-hidden="true">${dayCol}</div>
            <div class="cal-grid">${cells.join("")}</div>
          </div>
        </div>
      </div>
      <figcaption class="heat-legend" aria-hidden="true">Less ${HEAT_SHADES.map((a) => `<i style="--a:${a}"></i>`).join("")} More</figcaption>
    </figure>`;
}

// "A year ago this week / month": the top songs of the same window 52 weeks earlier (yearago.js),
// only on the 7- and 30-day ranges and only when there were plays then.
function renderYearAgo(ago, range, anim) {
  if (!ago?.songs?.length) return "";
  return `<h2 class="section"${anim()}>A year ago this ${range === "month" ? "month" : "week"}</h2>
    <p class="year-ago-note"${anim()}>${esc(ago.label)} · ${compactNumber(ago.plays)} ${ago.plays === 1 ? "play" : "plays"}</p>
    ${renderRankList(ago.songs.map((s) => ({ url: songPath(s.artist, s.name), cover: s.cover, title: s.name, sub: s.artist, meta: `${s.plays}×`, metaTitle: `Plays (${ago.label})` })), anim, { className: "year-ago" })}`;
}

// "Newly discovered" (first played within 30 days) & "Haven't heard in a while" (≥10 plays, >6 months ago),
// read cheaply from song_totals.
function renderDiscovery(discovered, forgotten, anim) {
  const hasNew = discovered?.length > 0;
  const hasOld = forgotten?.length > 0;
  if (!hasNew && !hasOld) return "";
  const cards = [];
  if (hasNew) {
    cards.push(`<section><h2 class="section"${anim()}>Newly discovered</h2>
      <p class="year-ago-note"${anim()}>First heard in the last 30 days</p>
      ${renderRankList(discovered.map((s) => ({
        url: songPath(s.artist, s.name), cover: s.cover, title: s.name, sub: s.artist,
        meta: `${s.plays}×`, metaTitle: `First heard ${dateLabel(s.first)}`,
      })), anim, { ranked: false })}</section>`);
  }
  if (hasOld) {
    cards.push(`<section><h2 class="section"${anim()}>Haven't heard in a while</h2>
      <p class="year-ago-note"${anim()}>10+ plays · last heard over 6 months ago</p>
      ${renderRankList(forgotten.map((s) => ({
        url: songPath(s.artist, s.name), cover: s.cover, title: s.name, sub: s.artist,
        meta: `${s.plays}×`, metaTitle: `Last heard ${dateLabel(s.last)}`,
      })), anim, { ranked: false })}</section>`);
  }
  return cards.length === 2 ? `<div class="top-grid">${cards.join("\n      ")}</div>` : cards[0];
}

// A ranked list like "Top songs this week": [{ url, cover, title, sub, meta, metaTitle }].
function renderRankList(items, anim, { ranked = true, className = "" } = {}) {
  return `<ol class="top-songs${className ? ` ${className}` : ""}"${anim()}>
      ${items.map((item, i) => `<li><a href="${esc(safeUrl(item.url))}"${isExternal(item.url) ? ' target="_blank" rel="noopener noreferrer"' : ""}>
        ${ranked ? `<span class="rank">${i + 1}</span>` : ""}
        ${item.cover ? `<img class="cover" src="${esc(item.cover)}" alt="" width="40" height="40" loading="lazy">` : `<span class="cover cover-empty">♪</span>`}
        <span class="now-text"><span class="now-title">${esc(item.title)}</span>${item.sub ? `<span class="now-sub">${esc(item.sub)}</span>` : ""}</span>
        ${item.eq ? '<span class="eq" aria-hidden="true"><i></i><i></i><i></i></span>' : ""}
        ${item.trend ? `<span class="trend ${item.trend.cls}" title="${esc(item.trend.title)}">${esc(item.trend.text)}</span>` : ""}
        <span class="plays"${item.metaTitle ? ` title="${esc(item.metaTitle)}"` : ""}>${esc(item.meta)}</span>
      </a></li>`).join("\n      ")}
    </ol>`;
}

// A trend from getMusicStats as a small badge: ▲3 / ▼2 / NEW / ▲ (from below the top 100);
// nothing when the place didn't change. period = "7 days" etc.
function trendBadge(trend, period) {
  if (!trend || trend.kind === "same") return null;
  const previous = `the previous ${period}`;
  const places = (n) => `${n} ${n === 1 ? "place" : "places"}`;
  if (trend.kind === "new") return { cls: "new", text: "NEW", title: `First played in the last ${period}` };
  if (trend.kind === "in") return { cls: "up", text: "▲", title: `Not in the top 100 of ${previous}` };
  if (trend.kind === "up") return { cls: "up", text: `▲${trend.by}`, title: `Up ${places(trend.by)} compared to ${previous}` };
  return { cls: "down", text: `▼${trend.by}`, title: `Down ${places(trend.by)} compared to ${previous}` };
}

function renderMusic(m, anim) {
  const { stats, range } = m;
  const t = stats.totals;
  const period = RANGES[range].label;
  const tabSlot = anim();
  const tabs = `<nav class="tabs" aria-label="Time range">
      ${RANGE_ORDER.map((r) => `<a href="/music${r === "week" ? "" : `?range=${r}`}"${r === range ? ' aria-current="page"' : ""}${tabSlot}>${esc(RANGES[r].label)}</a>`).join("")}
    </nav>`;
  const tileSlot = anim();
  const tile = (value, label, title = "") => `<div class="tile"${title ? ` title="${esc(title)}"` : ""}${tileSlot}><strong>${esc(value)}</strong><span>${esc(label)}</span></div>`;
  const recent = [
    ...(m.nowPlaying ? [{ url: m.nowPlaying.url, cover: m.nowPlaying.cover, title: m.nowPlaying.name, sub: m.nowPlaying.artist, meta: "now", eq: true }] : []),
    ...m.recent.map((s) => ({
      url: s.url, cover: s.cover, title: s.name, sub: s.artist,
      meta: Date.now() - s.played < 86_400_000 ? timeAgo(s.played) : localDateTime(s.played),
      metaTitle: localDateTime(s.played),
    })),
  ];
  const recentHtml = recent.length ? `<h2 class="section"${anim()}>Recently played</h2>
    ${renderRankList(recent, anim, { ranked: false, className: "recent" })}` : "";
  if (!t.plays) {
    return `${tabs}
    <p class="empty-note"${anim()}>Nothing scrobbled in the last ${esc(period.toLowerCase())} yet.</p>
    ${recentHtml}`;
  }
  const playsWord = (n) => `${n}×`;
  return `${tabs}
    <div class="tiles">
      ${tile(compactNumber(t.plays), "Plays")}
      ${tile(`${t.estimated ? "≈ " : ""}${listenTime(t.ms)}`, "Listening time", t.estimated ? "Estimated for songs without a known length" : "")}
      ${tile(compactNumber(t.songs), "Songs")}
      ${tile(compactNumber(t.artists), "Artists")}
    </div>
    <h2 class="section"${anim()}>${stats.chart.unit === "day" ? "Plays per day" : "Plays per month"}</h2>
    ${renderBars(chartBars(stats.chart, range), stats.chart.unit === "day" ? "Plays per day" : "Plays per month", anim)}
    <h2 class="section"${anim()}>Time of day</h2>
    ${renderBars(stats.hours.map((plays, h) => ({ plays, label: String(h), title: `${h}:00–${h + 1}:00` })), "Plays by hour", anim)}
    <h2 class="section"${anim()}>Day and hour</h2>
    ${stats.heatmap ? renderHeatmap(stats.heatmap, anim) : ""}
    ${renderVoices(stats.voices, t.plays, anim)}
    ${renderGenres(stats.genres, t.plays, anim)}
    ${renderReleaseYears(stats.releases, anim)}
    <div class="top-grid">
      <section><h2 class="section"${anim()}>Top songs</h2>
      ${renderRankList(stats.topSongs.map((s) => ({ url: songPath(s.artist, s.name), cover: s.cover, title: s.name, sub: s.artist, meta: playsWord(s.plays), metaTitle: `Plays (${period})`, trend: trendBadge(s.trend, period.toLowerCase()) })), anim)}</section>
      <section><h2 class="section"${anim()}>Top artists</h2>
      ${renderRankList(stats.topArtists.map((a) => ({ url: artistPath(a.name), cover: a.cover, title: a.name, sub: `${a.songs} ${a.songs === 1 ? "song" : "songs"}`, meta: playsWord(a.plays), metaTitle: `Plays (${period})`, trend: trendBadge(a.trend, period.toLowerCase()) })), anim)}</section>
    </div>
    ${renderYearAgo(stats.yearAgo, range, anim)}
    ${renderDiscovery(stats.discovered, stats.forgotten, anim)}
    ${recentHtml}`;
}

// Credit for VocaDB: some corrections of artist and song names (scripts/lib/song-lookup.mjs)
// come from its database, which is CC BY 4.0 and asks for a link back.
const musicCredit = (anim) => `<p class="credit"${anim()}>Some artist and song names corrected with data from <a href="https://vocadb.net" target="_blank" rel="noopener noreferrer">VocaDB</a> (<a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener noreferrer">CC BY 4.0</a>).</p>`;

// ---------- /music/card.png: link preview card for /music and /music/<year> ----------

const MUSIC_CARD_LOOK = 2;
const MUSIC_CARD_RANGE = { week: "Last 7 days", month: "Last 30 days", year: "Last 12 months", all: "All time" };

function peakDayAndHour(weekdays, hours) {
  const bestIdx = (list) => {
    let best = -1;
    let max = 0;
    list.forEach((v, i) => {
      if (v > max) {
        max = v;
        best = i;
      }
    });
    return best;
  };
  const d = bestIdx(weekdays ?? []);
  const h = bestIdx(hours ?? []);
  return [
    d >= 0 ? LONG_WEEKDAYS_MON_FIRST[d] : "–",
    h >= 0 ? `${String(h).padStart(2, "0")}:00` : "–",
  ];
}

function musicCard(m) {
  const t = m?.stats?.totals;
  if (!t) return null;
  const weekdays = m.stats.heatmap ? m.stats.heatmap.map((row) => row.reduce((a, b) => a + b, 0)) : [];
  const [favDay, peakHour] = peakDayAndHour(weekdays, m.stats.hours);
  const n = (v) => (v >= 1e6 ? compactNumber(v) : (v ?? 0).toLocaleString("en-US"));
  const range = m.range && MUSIC_CARD_RANGE[m.range] ? m.range : "week";
  return {
    query: range === "week" ? "" : `range=${range}`,
    name: MUSIC_CARD_RANGE[range],
    values: [n(t.plays), t.plays ? listenTime(t.ms) : "0 min", n(t.songs), n(t.artists), favDay, peakHour],
  };
}

function musicYearCard(r, year) {
  const t = r?.totals;
  if (!t) return null;
  const [favDay, peakHour] = peakDayAndHour(r.weekdays, r.hours);
  const n = (v) => (v >= 1e6 ? compactNumber(v) : (v ?? 0).toLocaleString("en-US"));
  return {
    query: `year=${year}`,
    name: `${year} in music`,
    values: [n(t.plays), t.plays ? listenTime(t.ms) : "0 min", n(t.songs), n(t.artists), favDay, peakHour],
  };
}

function musicCardVersion(card) {
  let h = 2166136261;
  for (const ch of `${MUSIC_CARD_LOOK}|${CONFIG_VERSION}|${card.name}|${card.values.join("|")}`) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return (h >>> 0).toString(36);
}

async function musicCardResponse(env, ctx, origin, searchParams, access = {}) {
  const cache = caches.default;
  const cacheable = !access.locked && !access.session;
  const rawYear = searchParams.get("year");
  const currentYear = new Date(Date.now() + 3_600_000).getUTCFullYear();
  let yr = null;
  let range = "week";
  if (rawYear) {
    yr = Number(rawYear);
    if (!Number.isInteger(yr) || yr < 2002 || yr > currentYear) return new Response("Not Found", { status: 404 });
  } else {
    const reqRange = searchParams.get("range");
    if (reqRange && Object.hasOwn(RANGES, reqRange)) range = reqRange;
  }
  // Canonical cache key: ignores arbitrary/random query params so attackers can't bust the cache.
  const ttl = yr && yr < currentYear ? 86400 : 300;
  const key = new Request(`https://cache.mikubeam.internal/card/music/${yr ? `y-${yr}` : `r-${range}`}`);
  if (cacheable) {
    const hit = await cache.match(key);
    if (hit) return hit;
  }
  const card = yr
    ? musicYearCard(await getYearPage(config, env, ctx, yr), yr)
    : musicCard(await getMusicPage(config, env, ctx, range));
  if (!card) return new Response("Not Found", { status: 404 });
  const png = await renderCard(env, origin, card.name, card.values, "/generated/music-card.bin");
  const res = new Response(png, {
    headers: { "content-type": "image/png", "cache-control": `public, max-age=${ttl}`, vary: "Cookie", "x-content-type-options": "nosniff", "x-frame-options": "DENY" },
  });
  if (cacheable) ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

// /music: top songs and artists, listening activity and the latest songs.
function musicPage(c, _stats, { music } = {}) {
  const name = c.meta?.title || c.name;
  const card = musicCard(music);
  return {
    path: music?.range && music.range !== "week" ? `/music?range=${encodeURIComponent(music.range)}` : "/music",
    title: `Music · ${name}`,
    description: `What ${name} has been listening to: top songs, top artists and listening activity.`,
    image: card ? `/music/card.png?${card.query ? `${card.query}&` : ""}v=${musicCardVersion(card)}` : null,
    wide: true,
    content: (anim) => `
    <a class="back" href="/"${anim()}>${renderIcon("arrow-left")}${esc(name)}</a>
    <h1${anim()}>Music</h1>
    <p class="bio"${anim()}>What I've been listening to, counted from my own scrobbles.</p>
    ${music ? `${renderYearLinks(music.stats.firstEver, anim)}
    ${renderMusic(music, anim)}` : `<p class="empty-note"${anim()}>The music statistics aren't available right now.</p>`}
    ${musicCredit(anim)}
    ${renderFooter(c, anim)}`,
  };
}

// "Recent matches" on /fortnite: worked out from the change between two refreshes (fortnite.js),
// newest first. A single match shows its placement, kills and time; several matches of a mode
// between two refreshes are one grouped row.
const FN_MODE_ONE = { solo: "Solo", duo: "Duos", squad: "Squads", ltm: "Other mode" };
// "Recent matches" with an auto-refresh switch (shown by the script in renderPage, which reloads
// the list from /fortnite/recent every minute while it is on). The owner also gets a switch for
// the 5-minute checks without the Discord status (fortnite.js); liveUntil: when they run out.
function renderRecentMatches(recent, anim, { owner = false, liveUntil = null, run = null, paused = false } = {}) {
  const switchSlot = anim();
  const fast = owner
    ? `<button type="button" class="fn-live fn-fast" aria-pressed="${liveUntil ? "true" : "false"}" data-until="${liveUntil ?? ""}" hidden${switchSlot}><span class="fn-live-dot" aria-hidden="true"></span>5-min checks</button>`
    : "";
  return `<h2 class="section"${anim()}>Recent matches</h2>
    <div class="fn-switches">
      <button type="button" class="fn-live fn-auto" aria-pressed="false" hidden${switchSlot}><span class="fn-live-dot" aria-hidden="true"></span>Auto-refresh</button>
      ${fast}
    </div>
    <div class="fn-recent-list">${renderRecentList(recent, anim, run, paused)}</div>`;
}

// Best and current Infinite run (fortnite.js, trackRuns), above the recent matches.
function renderRuns(run, anim, paused = false) {
  if (!run?.best) return "";
  const slot = anim();
  const wins = (n) => `${n} ${n === 1 ? "win" : "wins"}`;
  const title = `Victory Royales in a row (Infinite): any other result ends a run, pauses don't. Counted from the matches tracked here since ${dateLabel(run.since ?? run.bestAt)}.`;
  return `<div class="fn-runs" title="${esc(title)}">
      <div class="fn-run"${slot}><strong>👑 ${esc(wins(run.best))}</strong><span>Best Infinite run · ${esc(dateLabel(run.bestAt))}</span></div>
      ${run.current > 0 ? `<div class="fn-run${paused ? "" : " fn-run-live"}"${slot}><strong>${esc(wins(run.current))}</strong><span>Current run${run.current === run.best ? " · record" : ""}${paused ? " · paused" : ""}</span></div>` : ""}
    </div>`;
}

// The list itself (also the answer of /fortnite/recent, then without animation).
function renderRecentList(recent, anim, run = null, paused = false) {
  const runs = renderRuns(run, anim, paused);
  if (!recent?.length) {
    return `${runs}<p class="empty-note"${anim()}>No matches tracked yet – the next one shows up here a few minutes after it ends.</p>`;
  }
  const plural = (n, one, many = `${one}s`) => `${compactNumber(n)} ${n === 1 ? one : many}`;
  const rows = recent.slice(0, 15).map((m, i) => {
    const mode = FN_MODE_ONE[m.mode] ?? m.mode;
    // Epic counts the minutes of the whole match, also the part before joining it (Infinite Royale
    // drops players into running matches). A match can't have lasted longer than the time since the
    // previous one arrived, so the duration is capped there and marked as approximate.
    const older = recent[i + 1];
    const gap = older ? Math.max(1, Math.round((m.at - older.at) / 60_000)) : Infinity;
    const capped = m.minutes > gap;
    const duration = m.minutes > 0 ? (capped ? `~${listenTime(gap * 60_000)}` : listenTime(m.minutes * 60_000)) : "";
    const single = m.matches === 1;
    const place = m.top === 1 ? "Victory Royale" : m.top ? `Top ${m.top}` : "";
    const badge = m.wins > 0 ? "👑" : m.top ? "🏅" : "🎮";
    const title = single ? [mode, place].filter(Boolean).join(" · ") : `${plural(m.matches, "match", "matches")} · ${mode}`;
    const sub = [
      single ? "" : plural(m.wins, "win"),
      plural(m.kills, "kill"),
      duration,
      FN_INPUTS[m.input] ?? "",
    ].filter(Boolean).join(" · ");
    const when = Date.now() - m.at < 86_400_000 ? timeAgo(m.at) : localDateTime(m.at);
    return `<li data-at="${m.at}"><div class="top-row${m.wins > 0 ? " fn-win" : ""}">
        <span class="cover cover-empty" aria-hidden="true">${badge}</span>
        <span class="now-text"><span class="now-title">${esc(title)}</span><span class="now-sub"${capped ? ` title="${esc(`Epic counts ${listenTime(m.minutes * 60_000)}, the whole match from its start – at most ${listenTime(gap * 60_000)} since the previous match`)}"` : ""}>${esc(sub)}</span></span>
        <span class="plays" title="${esc(localDateTime(m.at))}">${esc(when)}</span>
      </div></li>`;
  });
  return `${runs}<ol class="top-songs recent fn-recent"${anim()}>
      ${rows.join("\n      ")}
    </ol>
    <p class="year-ago-note fn-sum"${anim()}>Checked every 5 minutes while I'm playing; several matches in between are grouped.</p>`;
}

// All finished seasons, newest first: the ones the cron run archived (fortnite.js) and the ones
// copied from Fortnite Tracker (fortnite-seasons.json).
function allPastSeasons(fn) {
  return pastSeasonList(fn?.archive, pastSeasons?.seasons);
}

// Years (/fortnite?window=2025, the "Years" menu and table), counted in fortnite-years.js.
const fortniteYears = (fn) => yearsOf(allPastSeasons(fn));

// "5 Dec 2026" for a day written as 2026-12-05.
const isoLabel = (iso) => `${Number(iso.slice(8, 10))} ${MONTH_NAMES[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}`;

// A <details> list of links for the tabs, so it works without JavaScript. Its button names the
// entry shown, otherwise the label.
function fortniteMenu(label, items, range, slot = "") {
  if (!items.length) return "";
  const chosen = items.find((p) => p.id === range);
  return `<details class="season-menu">
        <summary${chosen ? ' aria-current="page"' : ""}${slot}>${esc(chosen ? chosen.name : label)} <span aria-hidden="true">▾</span></summary>
        <ul class="season-list">
          ${items.map((p) => `<li><a href="/fortnite?window=${encodeURIComponent(p.id)}"${p.id === range ? ' aria-current="page"' : ""}>${esc(p.name)}<small>${compactNumber(p.overall.matches)} ${p.overall.matches === 1 ? "match" : "matches"}</small></a></li>`).join("\n          ")}
        </ul>
      </details>`;
}

// Tabs "Lifetime" and "This season", then a menu with every past season that has stats and one
// with the years.
function renderFortniteTabs(range, past, years, current, anim) {
  const slot = anim();
  return `<nav class="tabs fn-tabs" aria-label="Time range">
      <a href="/fortnite"${range === "lifetime" ? ' aria-current="page"' : ""}${slot}>Lifetime</a>
      <a href="/fortnite?window=season"${range === "season" ? ' aria-current="page"' : ""}${current ? ` title="${esc(current)}"` : ""}${slot}>This season</a>
      ${fortniteMenu("Past seasons", past, range, slot)}
      ${fortniteMenu("Years", years, range, slot)}
    </nav>`;
}

// A year as a recap card: name and year, the win rate as the big number, four big tiles and the
// most played seasons as cards with their share of the year's matches (Fortnite Tracker has the time
// per season, the career screen doesn't, so matches it is). The card colors come from the season id,
// so a season keeps its color in every year view.
function renderYearReview(fn, year, anim) {
  const o = year.overall;
  const hours = Math.round(o.minutes / 60);
  const tile = (icon, value, label, title = "") => `<div class="fn-wrap-tile"${title ? ` title="${esc(title)}"` : ""}><strong>${esc(value)}</strong><span>${renderIcon(icon)}${esc(label)}</span></div>`;
  const cards = topSeasons(year).map((s) => {
    const { parts, pct } = s;
    const href = `/fortnite?window=${encodeURIComponent(s.id)}`;
    const big = s.title || parts.short || s.name;
    return `<li><a class="fn-wrap-card" href="${href}" title="${esc(`${s.name}${s.title ? ` – ${s.title}` : ""}: ${s.matches} of ${o.matches} matches`)}">
          <span class="fn-wrap-pct">${esc(pct)}</span>
          <span class="fn-wrap-art" style="--h:${s.hue};--len:${Math.max(6, ...big.split(/\s+/).map((w) => w.length))}" data-mark="${esc(parts.mark)}"><strong>${esc(big)}</strong><small>${esc(s.title ? parts.label : parts.chapter ? `Chapter ${parts.chapter}` : "")}</small></span>
          <span class="fn-wrap-pill">${compactNumber(s.matches)}<span class="fn-wrap-pill-word"> ${s.matches === 1 ? "match" : "matches"}</span></span>
        </a></li>`;
  });
  return `<section class="fn-wrap"${anim()}>
      <div class="fn-wrap-head">
        <h2 class="fn-wrap-title"><span class="fn-wrap-name">${esc(fn.name || "My")}'s</span><span>Fortnite recap</span><span>${year.year}</span></h2>
        <div class="fn-wrap-big"><strong>${esc(winRate(o).replace(" %", "%"))}</strong><span>Win rate</span></div>
      </div>
      <div class="fn-wrap-tiles">
        ${tile("timer", `${hours}${year.untimed ? "+" : ""}`, hours === 1 ? "Hour" : "Hours", year.untimed ? "Plus the time of the season from the career screen, which has none on record" : "Time in matches")}
        ${tile("gamepad", compactNumber(o.matches), o.matches === 1 ? "Match" : "Matches", o.matches.toLocaleString("en-US"))}
        ${tile("trophy", compactNumber(o.wins), o.wins === 1 ? "Win" : "Wins", `${o.wins.toLocaleString("en-US")} Victory Royales · K/D ${kd(o)}`)}
        ${tile("crosshair", compactNumber(o.kills), o.kills === 1 ? "Kill" : "Kills", `${o.kills.toLocaleString("en-US")} · ${(o.matches ? o.kills / o.matches : 0).toFixed(2)} per match`)}
      </div>
      ${cards.length ? `<h3 class="fn-wrap-sub">Most played seasons<small>by % of matches</small></h3>
      <ol class="fn-wrap-seasons" style="--n:${cards.length}">
        ${cards.join("\n        ")}
      </ol>` : ""}
    </section>`;
}

// When the year's link preview image was built (at the last deploy); a year that changed since
// gets a new one from the next automatic build (rebuildYearImages, at most once a week).
function renderImageNote(year, anim) {
  const built = yearImageList.built;
  if (!built) return "";
  const current = yearImages[year.id] === yearHash(year, config.fortnite?.name);
  return `<p class="year-ago-note fn-sum fn-built"${anim()}>Link preview image built ${esc(localDateTime(built))}${current ? "" : " – the year has changed since, a new one is built automatically (at most once a week)"}.</p>`;
}

// The seasons a year is made of, under its tiles.
function renderYearNote(year, anim) {
  const items = [...year.seasons].reverse().map((s) => {
    return `<a href="/fortnite?window=${encodeURIComponent(s.id)}">${esc(s.name)}</a> (${esc(`${isoLabel(s.start)} – ${isoLabel(s.end)}`)})`;
  });
  return `<p class="year-ago-note fn-sum"${anim()}>${year.seasons.length === 1 ? "Season" : "Seasons"} in ${year.year}: ${items.join(", ")}. A season counts towards the year most of it ran in and shows up once it has ended; the sums don't match the lifetime stats exactly.</p>
    ${renderImageNote(year, anim)}`;
}

// /fortnite: lifetime, the current season or a past one (tabs and menu), with the modes; for
// lifetime and the current season also recent matches and input devices, for lifetime the last
// 30 days.
function renderFortnite(fn, range, anim, owner = false) {
  const past = allPastSeasons(fn);
  const years = fortniteYears(fn);
  const year = years.find((y) => y.id === range);
  const chosen = past.find((p) => p.id === range) ?? year;
  if (!chosen && range !== "season") range = "lifetime";
  const tabs = renderFortniteTabs(range, past, years, fn.seasonName, anim);
  const w = chosen ?? fn[range];
  if (!w?.overall) {
    return `${tabs}
    <p class="empty-note"${anim()}>${range === "season" ? "No matches this season yet." : "No stats yet."}</p>`;
  }
  const o = w.overall;
  // The eighth tile: players outlived (API), the top 3/5/10 placements (Fortnite Tracker) or the
  // matches in the top 10 % (in-game career, which shows no time either: top 25 % instead).
  const pct = (n) => (o.matches ? ` (${((n / o.matches) * 100).toFixed(1)} % of the matches)` : "");
  // A year: the number of seasons in it instead.
  const tileSlot = anim();
  const last = year
    ? musicTile(String(year.seasons.length), year.seasons.length === 1 ? "Season" : "Seasons", year.seasons.map((s) => s.name).join(", "), tileSlot)
    : o.outlived != null
      ? musicTile(compactNumber(o.outlived), "Players outlived", o.outlived.toLocaleString("en-US"), tileSlot)
      : o.top10pct != null
        ? musicTile(compactNumber(o.top10pct), "Top 10 %", `Matches finished in the top 10 %${pct(o.top10pct)}`, tileSlot)
        : musicTile(compactNumber(o.topSmall ?? 0), "Top 3 / 5 / 10", "Placements in the top 3 (squads), top 5 (duos) or top 10 (solo)", tileSlot);
  const time = o.minutes != null
    ? musicTile(listenTime(o.minutes * 60_000), "Time in matches", year?.untimed ? `Without the ${year.untimed === 1 ? "season" : `${year.untimed} seasons`} from the career screen, which has no time on record` : "", tileSlot)
    : musicTile(compactNumber(o.top25pct ?? 0), "Top 25 %", `Matches finished in the top 25 %${pct(o.top25pct ?? 0)}`, tileSlot);
  const tiles = `<div class="tiles fn-tiles">
      ${musicTile(compactNumber(o.wins), "Wins", `${o.wins.toLocaleString("en-US")} Victory Royales`, tileSlot)}
      ${musicTile(winRate(o), "Win rate", "", tileSlot)}
      ${musicTile(compactNumber(o.kills), "Kills", o.kills.toLocaleString("en-US"), tileSlot)}
      ${musicTile(kd(o), "K/D", "Kills per death", tileSlot)}
      ${musicTile(compactNumber(o.matches), "Matches", o.matches.toLocaleString("en-US"), tileSlot)}
      ${time}
      ${musicTile(o.matches ? (o.kills / o.matches).toFixed(2) : "0.00", "Kills per match", "", tileSlot)}
      ${last}
    </div>`;
  const note = year ? renderYearNote(year, anim) : chosen
    ? `<p class="year-ago-note fn-sum"${anim()}>${chosen.source === "tracker"
      ? `From <a href="https://fortnitetracker.com" target="_blank" rel="noopener noreferrer">Fortnite Tracker</a>, matchmaking playlists only – counted differently from lifetime.`
      : chosen.source === "ingame"
        ? "From the career screen in the game: Zero Build without ranked only. K/D counts one elimination per match without a win."
        : `Archived when the season ended (${esc(dateLabel(chosen.ended))}).`}</p>`
    : "";
  const modeRows = Object.entries(FN_MODES).filter(([key]) => w.modes?.[key]).map(([key, label]) => {
    const m = w.modes[key];
    return `<tr><th scope="row">${label}</th><td>${compactNumber(m.matches)}</td><td>${compactNumber(m.wins)}</td><td>${winRate(m)}</td><td>${compactNumber(m.kills)}</td><td>${kd(m)}</td></tr>`;
  });
  const modes = modeRows.length ? `<h2 class="section"${anim()}>Modes</h2>
    <figure class="chart fn-modes"${anim()}>
      <table>
        <thead><tr><th scope="col">Mode</th><th scope="col">Matches</th><th scope="col">Wins</th><th scope="col">Win rate</th><th scope="col">Kills</th><th scope="col">K/D</th></tr></thead>
        <tbody>${modeRows.join("")}</tbody>
      </table>
    </figure>` : "";
  // Share of the matches per input device, as bars like the voices on /music.
  const inputs = Object.entries(FN_INPUTS).filter(([key]) => w.inputs?.[key]).map(([key, label]) => ({ label, ...w.inputs[key] }));
  const inputTotal = inputs.reduce((sum, i) => sum + i.matches, 0);
  const inputMax = Math.max(1, ...inputs.map((i) => i.matches));
  const inputHtml = inputs.length ? `<h2 class="section"${anim()}>Input devices</h2>
    <figure class="chart voices fn-inputs"${anim()}>
      <ol class="voice-list">${inputs.map((i) => `<li title="${esc(`${i.label}: ${i.matches} matches, ${i.wins} wins, ${i.kills} kills`)}">
        <span class="voice-name">${esc(i.label)}</span>
        <span class="voice-bar" aria-hidden="true"><i style="--w:${((i.matches / inputMax) * 100).toFixed(1)}%"></i></span>
        <span class="voice-plays">${Math.round((i.matches / inputTotal) * 100)} %</span>
      </li>`).join("")}</ol>
      <figcaption class="voice-note">Share of the matches</figcaption>
    </figure>` : "";
  return `${tabs}
    ${year ? renderYearReview(fn, year, anim) : tiles}
    ${note}
    ${chosen ? "" : renderRecentMatches(fn.recent, anim, { owner, liveUntil: fn.liveUntil, run: fn.infinite, paused: fn.runsOn === false })}
    ${modes}
    ${inputHtml}
    ${range === "lifetime" ? renderFortniteHistory(fn, anim) : ""}`;
}

// "Last 30 days": matches per day, from the daily lifetime totals the cron run keeps. Until there
// are two days of totals there is nothing to compare, so only a note says since when it counts.
function renderFortniteHistory(fn, anim) {
  const days = fn.history ?? [];
  if (days.length < 2) {
    return fn.since ? `<h2 class="section"${anim()}>Last 30 days</h2>
    <p class="empty-note"${anim()}>Counting matches per day since ${esc(dayLabel(fn.since))} – the chart fills up from the next day on.</p>` : "";
  }
  const sum = (key) => days.reduce((total, d) => total + d[key], 0);
  const bars = days.map((d) => {
    const date = new Date(d.day * 86_400_000);
    return {
      plays: d.matches,
      label: String(date.getUTCDate()),
      title: `${WEEKDAY_NAMES[date.getUTCDay()]} ${dayLabel(d.day)} (${d.wins} ${d.wins === 1 ? "win" : "wins"}, ${d.kills} ${d.kills === 1 ? "kill" : "kills"})`,
    };
  });
  const matches = sum("matches");
  return `<h2 class="section"${anim()}>Last ${days.length} days</h2>
    ${renderBars(bars, "Matches per day", anim, { axis: "Matches", one: "match", many: "matches" })}
    <p class="year-ago-note fn-sum"${anim()}>${compactNumber(matches)} ${matches === 1 ? "match" : "matches"} · ${compactNumber(sum("wins"))} wins · ${compactNumber(sum("kills"))} kills · ${esc(listenTime(sum("minutes") * 60_000))} in matches</p>`;
}

// "Past seasons": matches per finished season as bars, oldest first; the menu at the top opens
// each one. Fortnite Tracker counts matchmaking playlists only, so its seasons don't add up to the
// lifetime stats – the note says so.
const seasonShort = (name) => {
  const m = /^Ch\.(\d+) (Mini )?Season (\S+)$/.exec(name);
  return m ? `${m[1]}.${m[2] ? "M" : ""}${m[3]}` : name.replace(/^Infinite, Season /, "I.").replace(/^Season until /, "");
};
// "Years": one row per year, each opening its page. Shown above the past seasons on every tab.
function renderFortniteYears(fn, range, anim) {
  const years = fortniteYears(fn);
  if (!years.length) return "";
  const rows = years.map((y) => `<tr><th scope="row"><a href="/fortnite?window=${y.id}"${y.id === range ? ' aria-current="page"' : ""}>${y.year}</a></th><td title="${esc(y.seasons.map((s) => s.name).join(", "))}">${y.seasons.length}</td><td>${compactNumber(y.overall.matches)}</td><td>${compactNumber(y.overall.wins)}</td><td>${winRate(y.overall)}</td><td>${compactNumber(y.overall.kills)}</td><td>${kd(y.overall)}</td></tr>`);
  return `<h2 class="section"${anim()}>Years</h2>
    <figure class="chart fn-modes fn-years"${anim()}>
      <table>
        <thead><tr><th scope="col">Year</th><th scope="col">Seasons</th><th scope="col">Matches</th><th scope="col">Wins</th><th scope="col">Win rate</th><th scope="col">Kills</th><th scope="col">K/D</th></tr></thead>
        <tbody>${rows.join("")}</tbody>
      </table>
    </figure>
    <p class="year-ago-note fn-sum"${anim()}>Added up from the finished seasons; each one counts towards the year most of it ran in. Open a year for its modes and seasons.</p>`;
}

function renderPastSeasons(fn, anim) {
  const seasons = allPastSeasons(fn);
  if (!seasons.length) return "";
  const bars = [...seasons].reverse().map((s) => ({ plays: s.overall.matches, label: seasonShort(s.name), title: `${s.name} (${s.overall.wins} ${s.overall.wins === 1 ? "win" : "wins"})` }));
  return `<h2 class="section"${anim()}>Past seasons</h2>
    ${renderBars(bars, "Matches per season", anim, { axis: "Matches", one: "match", many: "matches" })}
    <p class="year-ago-note fn-sum"${anim()}>Pick a season in the menu at the top. Seasons up to Ch.7 Season 3 from <a href="https://fortnitetracker.com" target="_blank" rel="noopener noreferrer">Fortnite Tracker</a> (matchmaking playlists only), Ch.7 Mini Season 1 from the career screen in the game (Zero Build), later ones archived from Fortnite-API at the end of each season.</p>`;
}

// The season shown on the link preview image (/fortnite/card.png): a linked past season, otherwise
// the current one. Returns { id, name, values } with the six tile values, or null without stats.
function fortniteCard(fn, range) {
  if (!fn) return null;
  const year = fortniteYears(fn).find((y) => y.id === range);
  const chosen = allPastSeasons(fn).find((p) => p.id === range) ?? year;
  const name = year ? `Year ${year.year}` : chosen ? chosen.name : fn.seasonName || "This season";
  const s = (chosen ? chosen.overall : fn.season?.overall) ?? { matches: 0, wins: 0, kills: 0, deaths: 0, minutes: 0 };
  const n = (v) => (v >= 1e6 ? compactNumber(v) : (v ?? 0).toLocaleString("en-US"));
  const values = [n(s.matches), n(s.wins), winRate(s), n(s.kills), kd(s), s.minutes != null ? listenTime(s.minutes * 60_000) : "–"];
  return { id: chosen?.id ?? null, name, values };
}

// Short hash of the card's content for its URL, so Discord & co. load a new image when it changes.
// CARD_LOOK: raise when the card's design changes (scripts/fortnite-card.mjs), for the same reason.
const CARD_LOOK = 4;
function cardVersion(card) {
  let h = 2166136261;
  for (const ch of `${CARD_LOOK}|${CONFIG_VERSION}|${card.name}|${card.values.join("|")}`) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return (h >>> 0).toString(36);
}

// The year images are drawn at build time (scripts/fortnite-years.mjs). When a year no longer matches
// its image – a season was archived – the cron run starts a new build through the Workers Builds
// deploy hook (secret DEPLOY_HOOK_URL, Settings → Builds → Deploy Hooks, branch main), so the
// preview is ready without a push. Checked once an hour (one row read); at most one build every
// 7 days, counted from the last build (a push too) or the last call of the hook (flag fortnite-rebuild).
const REBUILD_GAP_MS = 7 * 24 * 60 * 60 * 1000;
export function safeDeployHookUrl(raw) {
  try {
    const u = new URL(String(raw ?? "").trim());
    if (u.protocol !== "https:" || u.port !== "" || u.username || u.password || u.search || u.hash) return null;
    if (u.hostname !== "api.cloudflare.com") return null;
    if (!/^\/client\/v4\/(?:workers\/builds|pages\/webhooks)\/deploy_hooks\/[\w-]+$/.test(u.pathname)) return null;
    return u.href;
  } catch {
    return null;
  }
}

async function rebuildYearImages(env, now) {
  if (!env.DEPLOY_HOOK_URL || !env.DB || new Date(now).getUTCMinutes() >= 5) return;
  const hook = safeDeployHookUrl(env.DEPLOY_HOOK_URL);
  if (!hook) {
    console.warn("Fortnite year images: DEPLOY_HOOK_URL rejected (expected Cloudflare deploy hook URL)");
    return;
  }
  const fn = await getFortnite(config, env);
  if (!fn) return;
  const owner = config.fortnite?.name;
  const stale = yearsOf(allPastSeasons(fn)).filter((y) => yearImages[y.id] !== yearHash(y, owner));
  if (!stale.length) return;
  const db = env.DB;
  await db.prepare("CREATE TABLE IF NOT EXISTS flags (name TEXT PRIMARY KEY, until INTEGER NOT NULL)").run();
  const flag = await db.prepare("SELECT until FROM flags WHERE name = 'fortnite-rebuild'").first();
  if ((flag && flag.until > now) || now - (yearImageList.built ?? 0) < REBUILD_GAP_MS) return;
  await db.prepare("INSERT OR REPLACE INTO flags (name, until) VALUES ('fortnite-rebuild', ?1)").bind(now + REBUILD_GAP_MS).run();
  try {
    const res = await fetch(hook, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(10_000) });
    res.body?.cancel?.().catch(() => {});
    console.log(`Fortnite year images out of date (${stale.map((y) => y.id).join(", ")}): deploy hook answered ${res.status}`);
  } catch {
    console.warn("Fortnite year images: deploy hook request failed");
  }
}

const KNOWN_PAST_SEASON_IDS = new Set((pastSeasons?.seasons ?? []).map((s) => s.id));
export function plausibleFortniteWindow(raw) {
  if (!raw || raw === "season" || raw === "lifetime") return "season";
  if (raw.length > 64) return null;
  if (KNOWN_PAST_SEASON_IDS.has(raw)) return raw;
  const yr = Number(raw);
  if (/^\d{4}$/.test(raw) && yr >= 2017 && yr <= new Date(Date.now() + 3_600_000).getUTCFullYear() + 1) return raw;
  if (/^(?:ch\d+-m?s\d+|og-s\d+|ch-[a-z0-9]+(?:-[a-z0-9]+){0,3}-season-[a-z0-9]+(?:-[a-z0-9]+){0,3}|season-(?:\d{1,4}|(?:until-)?\d{4}-\d{2}-\d{2}))(?:-2)*$/.test(raw)) return raw;
  return null;
}

// /fortnite/card.png: rendered in a few ms (fortnite-card.js) and kept in the edge cache under a
// canonical window key, so random query strings can't bypass the cache and burn CPU/D1.
async function fortniteCardResponse(env, ctx, origin, range, access = {}) {
  const win = plausibleFortniteWindow(String(range || "").trim());
  if (!win) return new Response("Not Found", { status: 404, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "DENY" } });
  const cache = caches.default;
  const cacheable = !access.locked && !access.session;
  const key = new Request(`https://cache.mikubeam.internal/card/fortnite/${encodeURIComponent(win)}`);
  if (cacheable) {
    const hit = await cache.match(key);
    if (hit) return hit;
  }
  const card = fortniteCard(await getFortnite(config, env), win);
  if (!card || (win !== "season" && card.id !== win)) {
    return new Response("Not Found", { status: 404, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "DENY" } });
  }
  const png = await renderCard(env, origin, card.name, card.values);
  const ttl = card.id && card.id !== "season" ? 86400 : 300;
  const res = new Response(png, {
    headers: { "content-type": "image/png", "cache-control": `public, max-age=${ttl}`, vary: "Cookie", "x-content-type-options": "nosniff", "x-frame-options": "DENY" },
  });
  if (cacheable) ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

function fortnitePage(c, _stats, { fortnite, fnRange, owner = false } = {}) {
  const name = c.meta?.title || c.name;
  const fn = fortnite?.lifetime ? fortnite : null;
  const card = fortniteCard(fn, fnRange);
  const year = fn ? fortniteYears(fn).find((y) => y.id === fnRange) : null;
  const yearHashNow = year ? yearHash(year, c.fortnite?.name) : null;
  const yearImage = year && yearImages[year.id] === yearHashNow ? `/generated/fortnite-years/${year.id}-${yearHashNow}.jpg` : null;
  // Stats set to private (or the API down): the last good numbers stay, with a note.
  const stale = fortnite?.error
    ? { private: "The stats are set to private in Fortnite right now", "not found": "The account wasn't found", "no matches": "No Battle Royale matches on record yet", unavailable: "Fortnite-API isn't reachable right now" }[fortnite.error]
    : "";
  const updated = fn?.updated ? `updated ${timeAgo(fn.updated)}` : "";
  return {
    path: card?.id ? `/fortnite?window=${encodeURIComponent(card.id)}` : "/fortnite",
    title: `Fortnite · ${name}`,
    description: `${name}'s Fortnite Battle Royale stats: wins, kills, K/D and matches per mode.`,
    // Link previews show the season's stats as an image; a year its recap, drawn at build time,
    // as long as that image still matches the year (otherwise the stats card).
    image: yearImage ?? (card ? `/fortnite/card.png?${card.id ? `window=${encodeURIComponent(card.id)}&` : ""}v=${cardVersion(card)}` : null),
    imageSize: yearImage ? [1080, 1080] : null,
    wide: true,
    content: (anim) => `
    <a class="back" href="/"${anim()}>${renderIcon("arrow-left")}${esc(name)}</a>
    <h1${anim()}>Fortnite</h1>
    <p class="bio"${anim()}>My Battle Royale stats${fn?.name ? ` as <strong>${esc(fn.name)}</strong>` : ""}${fn?.level ? ` · level ${fn.level} this season` : ""}.</p>
    ${stale ? `<p class="empty-note"${anim()}>${esc(stale)}${fn ? " – showing the last known stats" : ""}.</p>` : ""}
    ${fn ? renderFortnite(fn, fnRange, anim, owner) : stale ? "" : `<p class="empty-note"${anim()}>The Fortnite stats aren't available yet.</p>`}
    ${fn ? renderFortniteYears(fn, fnRange, anim) : ""}
    ${renderPastSeasons(fortnite, anim)}
    <p class="credit"${anim()}>Stats from <a href="https://fortnite-api.com" target="_blank" rel="noopener noreferrer">Fortnite-API</a>${updated ? ` · ${esc(updated)}` : ""}. Not affiliated with Epic Games.</p>
    ${renderFooter(c, anim)}`,
  };
}

// ---------- /music/<year>: the year in review ----------

const WEEKDAYS_MON_FIRST = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const LONG_WEEKDAYS_MON_FIRST = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const LONG_MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

// A local day number (days since 1970, Berlin time) as "23 Nov".
function dayLabel(day) {
  const d = new Date(day * 86_400_000);
  return `${d.getUTCDate()} ${MONTH_NAMES[d.getUTCMonth()]}`;
}

// A moment as a local date, "5 Nov 2026".
function dateLabel(ms) {
  const d = new Date(ms + localOffset(ms));
  return `${d.getUTCDate()} ${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

const localYear = (ms) => new Date(ms + localOffset(ms)).getUTCFullYear();

function musicTile(value, label, title = "", attr = "") {
  return `<div class="tile"${title ? ` title="${esc(title)}"` : ""}${attr}><strong>${esc(value)}</strong><span>${esc(label)}</span></div>`;
}

// Links to the year in review, one per year since the first scrobble, newest first.
// On /music they read "2026 in review"; on a year page they switch between the years.
function renderYearLinks(firstEver, anim, active = null) {
  const now = Date.now();
  const last = localYear(now);
  const first = firstEver ? Math.min(last, localYear(firstEver)) : last;
  const years = [];
  for (let y = last; y >= first; y--) years.push(y);
  if (active && years.length < 2) return "";
  const slot = anim();
  return `<nav class="tabs${active ? "" : " review-links"}" aria-label="Year in review">
      ${years.map((y) => `<a href="/music/${y}"${y === active ? ' aria-current="page"' : ""}${slot}>${active ? y : `✦ ${y} in review`}</a>`).join("")}
    </nav>`;
}

function renderYear(r, anim) {
  const { year, totals: t } = r;
  if (!t.plays) {
    return `<p class="empty-note"${anim()}>No scrobbles in ${year}${r.current ? " yet" : ""}.</p>`;
  }
  // The history starts during this year (e.g. the Last.fm import from November 2026).
  const lateStart = r.since && r.since > yearStart(year) && localYear(r.since) === year;
  const note = lateStart
    ? `<p class="empty-note"${anim()}>My scrobbles here start on ${esc(dateLabel(r.since))}, so ${year} only counts from then.</p>`
    : "";
  const peak = (list) => list.reduce((best, v, i) => (v > list[best] ? i : best), 0);
  const month = peak(r.months);
  const hour = peak(r.hours);
  const weekday = peak(r.weekdays);
  const { streak, busiest, active, span } = r.days;
  const plays = (n) => `${compactNumber(n)} ${n === 1 ? "play" : "plays"}`;
  const tileSlot = anim();
  const hlSlot = anim();
  const highlights = [
    musicTile(MONTH_NAMES[month], `Busiest month · ${plays(r.months[month])}`, `${LONG_MONTH_NAMES[month]} ${year}`, hlSlot),
    busiest ? musicTile(dayLabel(busiest.day), `Busiest day · ${plays(busiest.plays)}`, "", hlSlot) : "",
    musicTile(`${streak.length} ${streak.length === 1 ? "day" : "days"}`, "Longest streak",
      streak.length ? `Music every day from ${dayLabel(streak.from)} to ${dayLabel(streak.to)}` : "", hlSlot),
    musicTile(`${active} / ${span}`, "Days with music", lateStart ? `Days since ${dateLabel(r.since)}` : `Days of ${year}${r.current ? " so far" : ""}`, hlSlot),
    musicTile(`${String(hour).padStart(2, "0")}:00`, "Favourite hour", `Most plays between ${hour}:00 and ${hour + 1}:00`, hlSlot),
    musicTile(LONG_WEEKDAYS_MON_FIRST[weekday], "Favourite day", "", hlSlot),
  ].join("");
  const single = (song, meta, metaTitle) => song
    ? renderRankList([{ url: songPath(song.artist, song.name), cover: song.cover, title: song.name, sub: song.artist, meta, metaTitle }], anim, { ranked: false })
    : "";
  const playsWord = (n) => `${n}×`;
  return `${note}
    <div class="tiles">
      ${musicTile(compactNumber(t.plays), "Plays", "", tileSlot)}
      ${musicTile(`${t.estimated ? "≈ " : ""}${listenTime(t.ms)}`, "Listening time", t.estimated ? "Estimated for songs without a known length" : "", tileSlot)}
      ${musicTile(compactNumber(t.songs), "Songs", "", tileSlot)}
      ${musicTile(compactNumber(t.artists), "Artists", "", tileSlot)}
    </div>
    <h2 class="section"${anim()}>Highlights</h2>
    <div class="tiles highlights">${highlights}</div>
    <div class="top-grid">
      <section><h2 class="section"${anim()}>On repeat</h2>
      ${single(r.onRepeat, r.onRepeat && `${playsWord(r.onRepeat.plays)} · ${dayLabel(r.onRepeat.day)}`, "Most plays of one song on a single day")}</section>
      <section><h2 class="section"${anim()}>${lateStart ? "First scrobble" : `First song of ${year}`}</h2>
      ${single(r.first, r.first && dateLabel(r.first.played), r.first && localDateTime(r.first.played))}</section>
    </div>
    <h2 class="section"${anim()}>Plays per month</h2>
    ${renderBars(r.months.map((n, i) => ({ plays: n, label: MONTH_NAMES[i], title: `${MONTH_NAMES[i]} ${year}` })), "Plays per month", anim)}
    ${renderYearCalendar(year, r.calendar, anim)}
    <h2 class="section"${anim()}>Day of the week</h2>
    ${renderBars(r.weekdays.map((n, i) => ({ plays: n, label: WEEKDAYS_MON_FIRST[i], title: LONG_WEEKDAYS_MON_FIRST[i] })), "Plays by day of the week", anim)}
    <h2 class="section"${anim()}>Day and hour</h2>
    ${r.heatmap ? renderHeatmap(r.heatmap, anim) : ""}
    ${renderVoices(r.voices, r.totals.plays, anim)}
    ${renderGenres(r.genres, r.totals.plays, anim)}
    ${renderReleaseYears(r.releases, anim)}
    <div class="top-grid">
      <section><h2 class="section"${anim()}>Top songs</h2>
      ${renderRankList(r.topSongs.map((s) => ({ url: songPath(s.artist, s.name), cover: s.cover, title: s.name, sub: s.artist, meta: playsWord(s.plays), metaTitle: `Plays in ${year}` })), anim)}</section>
      <section><h2 class="section"${anim()}>Top artists</h2>
      ${renderRankList(r.topArtists.map((a) => ({ url: artistPath(a.name), cover: a.cover, title: a.name, sub: `${a.songs} ${a.songs === 1 ? "song" : "songs"}`, meta: playsWord(a.plays), metaTitle: `Plays in ${year}` })), anim)}</section>
    </div>
    <h2 class="section"${anim()}>Song of the month</h2>
    ${renderRankList(r.monthSongs.map((s) => ({ url: songPath(s.artist, s.name), cover: s.cover, title: s.name, sub: s.artist, meta: `${MONTH_NAMES[s.month - 1]} · ${playsWord(s.plays)}`, metaTitle: `Most played in ${LONG_MONTH_NAMES[s.month - 1]} (${plays(s.plays)})` })), anim, { ranked: false, className: "recent" })}`;
}

// /music/<year>: the year in music – totals, highlights, charts and the top songs and artists.
function yearPage(c, _stats, { music, year } = {}) {
  const name = c.meta?.title || c.name;
  const current = year === localYear(Date.now());
  const card = musicYearCard(music, year);
  return {
    path: `/music/${year}`,
    title: `${year} in music · ${name}`,
    description: `${name}'s year in music ${year}: top songs, top artists and highlights.`,
    image: card ? `/music/card.png?year=${year}&v=${musicCardVersion(card)}` : null,
    wide: true,
    content: (anim) => `
    <a class="back" href="/music"${anim()}>${renderIcon("arrow-left")}Music</a>
    <h1${anim()}>${year} in music</h1>
    <p class="bio"${anim()}>${current ? "My year in music so far" : "My year in music"}, counted from my own scrobbles.</p>
    ${music ? `${renderYearLinks(music.since, anim, year)}
    ${renderYear(music, anim)}` : `<p class="empty-note"${anim()}>The year in review isn't available right now.</p>`}
    ${musicCredit(anim)}
    ${renderFooter(c, anim)}`,
  };
}

// ---------- /music/artist/<name>: one artist ----------

// Links to the pages of an artist, a song and a voice. Names are matched case-insensitively there,
// so any spelling works. A name "." or ".." would be a path step for the browser (also as %2E), so
// it gets an encoded space appended, which fromPath() trims off again.
const pathPart = (name) => `${encodeURIComponent(name)}${/^\.{1,2}$/.test(name) ? "%20" : ""}`;
const artistPath = (name) => `/music/artist/${pathPart(name)}`;
const songPath = (artist, track) => `/music/song/${pathPart(artist)}/${pathPart(track)}`;
const voicePath = (name) => `/music/voice/${pathPart(name)}`;

// A name from the URL, cut to 200 characters like the scrobbles themselves; null for invalid
// URL encoding.
function fromPath(encoded) {
  try {
    return decodeURIComponent(encoded).trim().slice(0, 200) || null;
  } catch {
    return null;
  }
}

// Per-response 128-bit CSP nonce (base64url) so every inline <script> runs without 'unsafe-inline'.
function makeNonce() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// serve() switches cache-control to "private, no-store" for the owner and for protected pages.
// Vary: Cookie keeps a browser from showing its cached visitor copy after logging in or out.
export function pageHeaders(nonce, { admin = false, imgSrc = "'self' data: https:" } = {}) {
  return {
    "content-type": "text/html; charset=utf-8",
    // Nonced HTML must never be cached in shared proxies (CSP Level 3 requires unique per-response nonces).
    "cache-control": admin ? "no-store" : "private, no-cache",
    ...(admin ? { "x-robots-tag": "noindex" } : { vary: "Cookie" }),
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": admin ? "same-origin" : "strict-origin-when-cross-origin",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
    "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src ${imgSrc}; connect-src 'self'; form-action 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'`,
  };
}

function htmlResponse(c, origin, page, { status = 200, admin = false, imgSrc } = {}) {
  const nonce = makeNonce();
  return new Response(renderPage(c, origin, page, nonce), {
    status,
    headers: pageHeaders(nonce, { admin, imgSrc }),
  });
}

// A detail page, or the 404 page when the names were never scrobbled (or aren't valid URL
// encoding). data = the loader's result: { found: false }, null (statistics unavailable) or the page data.
function detailResponse(c, origin, data, page, what) {
  const missing = data?.found === false;
  return htmlResponse(c, origin, missing ? notFoundPage(c, what) : page(data), { status: missing ? 404 : 200 });
}

async function artistResponse(c, origin, env, ctx, encoded) {
  const name = fromPath(encoded);
  const artist = name ? await getArtistPage(c, env, ctx, name) : { found: false };
  return detailResponse(c, origin, artist, (a) => artistPage(c, a, name), "this artist");
}

async function songResponse(c, origin, env, ctx, encodedArtist, encodedTrack) {
  const artist = fromPath(encodedArtist);
  const track = fromPath(encodedTrack);
  const song = artist && track ? await getSongPage(c, env, ctx, artist, track) : { found: false };
  return detailResponse(c, origin, song, (s) => songPage(c, s, artist, track), "this song");
}

async function voiceResponse(c, origin, env, ctx, encoded) {
  const name = fromPath(encoded);
  const voice = name ? await getVoicePage(c, env, ctx, name) : { found: false };
  return detailResponse(c, origin, voice, (v) => voicePage(c, v, name), "a song with this voice");
}

function renderArtist(a, anim) {
  const t = a.totals;
  const playsWord = (n) => `${n}×`;
  const tileSlot = anim();
  return `<div class="tiles artist-tiles">
      ${musicTile(compactNumber(t.plays), "Plays", "", tileSlot)}
      ${musicTile(`${t.estimated ? "≈ " : ""}${listenTime(t.ms)}`, "Listening time", t.estimated ? "Estimated for songs without a known length" : "", tileSlot)}
      ${musicTile(compactNumber(t.songs), "Songs", "", tileSlot)}
      ${musicTile(dateLabel(t.first), "First listened", localDateTime(t.first), tileSlot)}
      ${musicTile(dateLabel(t.last), "Last listened", localDateTime(t.last), tileSlot)}
    </div>
    <h2 class="section"${anim()}>Plays per month</h2>
    ${renderBars(chartBars(a.chart, "all"), "Plays per month", anim)}
    <h2 class="section"${anim()}>Time of day</h2>
    ${renderBars(a.hours.map((plays, h) => ({ plays, label: String(h), title: `${h}:00–${h + 1}:00` })), "Plays by hour", anim)}
    ${renderVoices(a.voices, t.plays, anim)}
    <div class="top-grid">
      <section><h2 class="section"${anim()}>${a.songs.length < t.songs ? `Top ${a.songs.length} songs` : "Songs"}</h2>
      ${renderRankList(a.songs.map((s) => ({ url: songPath(s.artist, s.name), cover: s.cover, title: s.name, meta: playsWord(s.plays), metaTitle: "Plays (all time)" })), anim)}</section>
      <section><h2 class="section"${anim()}>Recently played</h2>
      ${renderRankList(a.recent.map((s) => ({
        url: s.url, cover: s.cover, title: s.name,
        meta: Date.now() - s.played < 86_400_000 ? timeAgo(s.played) : dateLabel(s.played),
        metaTitle: localDateTime(s.played),
      })), anim, { ranked: false, className: "recent" })}</section>
    </div>`;
}

// /music/artist/<name>: an artist's totals, plays over time, songs and latest plays.
// artist = getArtistPage() result, or null when the statistics aren't available right now.
function artistPage(c, artist, requested) {
  const name = c.meta?.title || c.name;
  const title = artist?.name ?? requested;
  return {
    path: artistPath(title),
    title: `${title} · Music · ${name}`,
    description: `How often ${name} has listened to ${title}: plays, songs and listening history.`,
    wide: true,
    content: (anim) => `
    <a class="back" href="/music"${anim()}>${renderIcon("arrow-left")}Music</a>
    <h1${anim()}>${esc(title)}</h1>
    ${artist?.vocadbId ? `<a class="vocadb-link" href="https://vocadb.net/Ar/${artist.vocadbId}" target="_blank" rel="noopener noreferrer"${anim()}>More on VocaDB ↗</a>` : ""}
    ${artist ? renderArtist(artist, anim) : `<p class="empty-note"${anim()}>The music statistics aren't available right now.</p>`}
    ${musicCredit(anim)}
    ${renderFooter(c, anim)}`,
  };
}

// ---------- /music/song/<artist>/<track>: one song ----------

// Voices (linked to their pages), genres and the release year as small labels under the title.
function renderSongTags(song, anim) {
  const slot = anim();
  const tags = [
    ...song.voices.map((v) => `<a href="${esc(voicePath(v))}" title="Voice"${slot}>${esc(v)}</a>`),
    ...song.genres.map((g) => `<span title="Genre"${slot}>${esc(g)}</span>`),
    ...(song.year ? [`<span title="Released"${slot}>${song.year}</span>`] : []),
  ];
  return tags.length ? `<p class="tags">${tags.join("")}</p>` : "";
}

function renderSong(song, anim) {
  const t = song.totals;
  const tileSlot = anim();
  return `<div class="tiles artist-tiles">
      ${musicTile(compactNumber(t.plays), "Plays", "", tileSlot)}
      ${musicTile(`${t.estimated ? "≈ " : ""}${listenTime(t.ms)}`, "Listening time", t.estimated ? "Estimated for plays without a known length" : "", tileSlot)}
      ${musicTile(song.rank ? `#${compactNumber(song.rank)}` : "–", "All-time rank", "Place among all songs by plays", tileSlot)}
      ${musicTile(dateLabel(t.first), "First listened", localDateTime(t.first), tileSlot)}
      ${musicTile(dateLabel(t.last), "Last listened", localDateTime(t.last), tileSlot)}
    </div>
    <h2 class="section"${anim()}>Plays per month</h2>
    ${renderBars(chartBars(song.chart, "all"), "Plays per month", anim)}
    <h2 class="section"${anim()}>Time of day</h2>
    ${renderBars(song.hours.map((plays, h) => ({ plays, label: String(h), title: `${h}:00–${h + 1}:00` })), "Plays by hour", anim)}`;
}

// song = getSongPage() result, or null when the statistics aren't available right now.
function songPage(c, song, requestedArtist, requestedTrack) {
  const name = c.meta?.title || c.name;
  const title = song?.name ?? requestedTrack;
  const artist = song?.artist ?? requestedArtist;
  const links = song
    ? [
        `<a class="vocadb-link" href="${esc(safeUrl(song.url))}" target="_blank" rel="noopener noreferrer">${song.video ? "Play on YouTube ↗" : "Search on YouTube ↗"}</a>`,
        song.vocadbId ? `<a class="vocadb-link" href="https://vocadb.net/S/${song.vocadbId}" target="_blank" rel="noopener noreferrer">More on VocaDB ↗</a>` : "",
      ].join("")
    : "";
  const songDesc = song
    ? [
        `${compactNumber(song.totals.plays)} ${song.totals.plays === 1 ? "play" : "plays"}`,
        `${song.totals.estimated ? "≈ " : ""}${listenTime(song.totals.ms)}`,
        song.rank ? `Rank #${compactNumber(song.rank)}` : "",
        song.voices?.length ? song.voices.join(", ") : "",
        song.year ? String(song.year) : "",
      ].filter(Boolean).join(" · ")
    : `How often ${name} has listened to ${title} by ${artist}: plays and listening history.`;
  return {
    path: songPath(artist, title),
    title: `${title} – ${artist} · Music · ${name}`,
    description: songDesc,
    ogType: "music.song",
    image: song?.cover || null,
    largeImage: false,
    wide: true,
    content: (anim) => `
    <a class="back" href="${esc(artistPath(artist))}"${anim()}>${renderIcon("arrow-left")}${esc(artist)}</a>
    ${song?.cover ? `<img class="song-cover" src="${esc(song.cover)}" alt="" width="120" height="120"${anim()}>` : ""}
    <h1${anim()}>${esc(title)}</h1>
    <a class="song-artist" href="${esc(artistPath(artist))}"${anim()}>${esc(artist)}</a>
    ${links ? `<p class="song-links"${anim()}>${links}</p>` : ""}
    ${song ? renderSongTags(song, anim) : ""}
    ${song ? renderSong(song, anim) : `<p class="empty-note"${anim()}>The music statistics aren't available right now.</p>`}
    ${musicCredit(anim)}
    ${renderFooter(c, anim)}`,
  };
}

// ---------- /music/voice/<name>: one voice synthesizer ----------

function renderVoice(v, anim) {
  const t = v.totals;
  const playsWord = (n) => `${n}×`;
  const partners = renderShares("Sung together with", "voice", v.partners, t.plays, anim, { link: voicePath, caption: "Plays of songs with both voices" });
  const tileSlot = anim();
  return `<div class="tiles">
      ${musicTile(compactNumber(t.plays), "Plays", "", tileSlot)}
      ${musicTile(`${t.estimated ? "≈ " : ""}${listenTime(t.ms)}`, "Listening time", t.estimated ? "Estimated for plays without a known length" : "", tileSlot)}
      ${musicTile(compactNumber(t.songs), "Songs", "", tileSlot)}
      ${musicTile(compactNumber(t.artists), "Artists", "", tileSlot)}
    </div>
    <h2 class="section"${anim()}>Plays per month</h2>
    ${renderBars(chartBars(v.chart, "all"), "Plays per month", anim)}
    <h2 class="section"${anim()}>Time of day</h2>
    ${renderBars(v.hours.map((plays, h) => ({ plays, label: String(h), title: `${h}:00–${h + 1}:00` })), "Plays by hour", anim)}
    <div class="top-grid">
      <section><h2 class="section"${anim()}>${v.songs.length < t.songs ? `Top ${v.songs.length} songs` : "Songs"}</h2>
      ${renderRankList(v.songs.map((s) => ({ url: songPath(s.artist, s.name), cover: s.cover, title: s.name, sub: s.artist, meta: playsWord(s.plays), metaTitle: "Plays (all time)" })), anim)}</section>
      <section><h2 class="section"${anim()}>${v.artists.length < t.artists ? `Top ${v.artists.length} artists` : "Artists"}</h2>
      ${renderRankList(v.artists.map((a) => ({ url: artistPath(a.name), cover: a.cover, title: a.name, sub: `${a.songs} ${a.songs === 1 ? "song" : "songs"}`, meta: playsWord(a.plays), metaTitle: "Plays (all time)" })), anim)}</section>
    </div>
    ${partners}`;
}

// voice = getVoicePage() result, or null when the statistics aren't available right now.
function voicePage(c, voice, requested) {
  const name = c.meta?.title || c.name;
  const title = voice?.name ?? requested;
  const topSong = voice?.songs?.[0];
  const voiceDesc = voice
    ? [
        `${compactNumber(voice.totals.plays)} ${voice.totals.plays === 1 ? "play" : "plays"}`,
        `${compactNumber(voice.totals.songs)} ${voice.totals.songs === 1 ? "song" : "songs"}`,
        `${compactNumber(voice.totals.artists)} ${voice.totals.artists === 1 ? "artist" : "artists"}`,
        topSong ? `Top: ${topSong.name}` : "",
      ].filter(Boolean).join(" · ")
    : `Songs sung by ${title} that ${name} has listened to: plays, top songs and artists.`;
  return {
    path: voicePath(title),
    title: `${title} · Voices · Music · ${name}`,
    description: voiceDesc,
    image: topSong?.cover || null,
    largeImage: false,
    wide: true,
    content: (anim) => `
    <a class="back" href="/music"${anim()}>${renderIcon("arrow-left")}Music</a>
    <h1${anim()}>${esc(title)}</h1>
    <p class="handle"${anim()}>Voice synthesizer · since ${voice?.totals.first ? dateLabel(voice.totals.first) : "–"}</p>
    <a class="vocadb-link" href="https://vocadb.net/Search?searchType=Artist&amp;filter=${encodeURIComponent(title)}" target="_blank" rel="noopener noreferrer"${anim()}>More on VocaDB ↗</a>
    ${voice ? renderVoice(voice, anim) : `<p class="empty-note"${anim()}>The music statistics aren't available right now.</p>`}
    <p class="credit"${anim()}>Voices from <a href="https://vocadb.net" target="_blank" rel="noopener noreferrer">VocaDB</a> (<a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener noreferrer">CC BY 4.0</a>); only songs found there count.</p>
    ${renderFooter(c, anim)}`,
  };
}

// 404 page in the site's look, for artists, songs and voices without any scrobbles.
function notFoundPage(c, what = "this artist") {
  const name = c.meta?.title || c.name;
  return {
    path: "/404",
    title: `Not found · ${name}`,
    description: "This page doesn't exist.",
    wide: true,
    content: (anim) => `
    <a class="back" href="/music"${anim()}>${renderIcon("arrow-left")}Music</a>
    <h1${anim()}>Not found</h1>
    <p class="bio"${anim()}>I haven't listened to ${esc(what)} yet – or the link is wrong.</p>
    ${renderFooter(c, anim)}`,
  };
}

// /datenschutz: the privacy policy (in German, as it follows German/EU law).
function renderVpmCard(pkg, anim) {
  const facts = [
    `<code>${esc(pkg.id)}</code>`,
    pkg.unity ? `Unity ${esc(pkg.unity)}` : "",
    pkg.license ? esc(pkg.license) : "",
  ].filter(Boolean);
  const actions = [
    pkg.documentationUrl ? `<a class="dl secondary" href="${esc(safeUrl(pkg.documentationUrl))}" target="_blank" rel="noopener noreferrer">${renderIcon("globe")}<span>Docs</span></a>` : "",
    pkg.changelogUrl ? `<a class="dl secondary" href="${esc(safeUrl(pkg.changelogUrl))}" target="_blank" rel="noopener noreferrer">Changelog</a>` : "",
    pkg.url ? `<a class="dl" href="${esc(safeUrl(pkg.url))}" title="${esc(`${pkg.id}-${pkg.version}.zip`)}">${renderIcon("download")}<span>ZIP</span></a>` : "",
  ].filter(Boolean);
  const deps = pkg.dependencies.length
    ? `<p class="vpm-deps">Requires: ${pkg.dependencies.map((d) => `<span>${esc(d.name)} ${esc(d.range)}</span>`).join(" · ")}</p>`
    : "";
  const tags = pkg.keywords.length
    ? `<div class="vpm-tags">${pkg.keywords.map((k) => `<span>${esc(k)}</span>`).join("")}</div>`
    : "";
  const older = pkg.versions.length > 1
    ? `<details class="notes"><summary>Recent versions <span>(${pkg.versions.length})</span></summary><div class="notes-body"><ul class="vpm-versions">${pkg.versions.map((v) => `<li><code>v${esc(v.version)}</code>${v.url ? ` · <a href="${esc(safeUrl(v.url))}">Download ZIP</a>` : ""}</li>`).join("")}</ul></div></details>`
    : "";
  return `<article class="mod"${anim()}>
        <header>
          <div class="vpm-head">
            <h3>${esc(pkg.displayName)}</h3>
            <span class="vpm-ver">v${esc(pkg.version)}</span>
          </div>
          ${pkg.description ? `<p>${esc(pkg.description)}</p>` : ""}
          <p class="facts">${facts.join(" · ")}</p>
          ${tags}
        </header>
        ${deps}
        ${actions.length ? `<div class="vpm-actions">${actions.join("")}</div>` : ""}
        ${older}
      </article>`;
}

// /vpm: live VRChat Creator Companion package listing from vpm.mikubeam.de/index.json (0 D1 reads).
function vpmPage(c, _stats, { vpm } = {}) {
  const name = c.meta?.title || c.name;
  const listingUrl = VPM_LISTING_URL;
  const vccHref = vccAddRepoUrl(VPM_LISTING_URL);
  const infoUrl = vpm?.infoUrl || VPM_REPO_URL;
  const packages = vpm?.packages ?? [];
  return {
    path: "/vpm",
    title: `VRChat / VPM · ${name}`,
    description: vpm?.description || `VRChat Creator Companion (VCC) package listing by ${name}.`,
    wide: true,
    content: (anim) => `
    <a class="back" href="/"${anim()}>${renderIcon("arrow-left")}${esc(name)}</a>
    <h1${anim()}>VRChat / VPM</h1>
    <p class="bio"${anim()}>${esc(vpm?.description || "Unity Editor tools for VRChat worlds, distributed via the VRChat Creator Companion.")}</p>
    <section class="mod vpm-install"${anim()}>
      <div class="vpm-install-row">
        <a class="dl" href="${esc(vccHref)}">${renderIcon("package")}<span>Add to VCC</span></a>
        <a class="dl secondary" href="${esc(safeUrl(infoUrl))}" target="_blank" rel="noopener noreferrer">${renderIcon("github")}<span>Source</span></a>
        <a class="dl secondary" href="${esc(safeUrl(VPM_SITE_URL))}" target="_blank" rel="noopener noreferrer">${renderIcon("globe")}<span>vpm.mikubeam.de</span></a>
      </div>
      <div class="vpm-url-row">
        <input class="vpm-url" type="text" value="${esc(listingUrl)}" readonly aria-label="VPM listing URL">
        <button class="dl secondary vpm-copy" type="button" data-url="${esc(listingUrl)}" hidden>Copy URL</button>
      </div>
      <p class="facts">Works with VRChat Creator Companion (VCC) and ALCOM. Cached hourly from <code>index.json</code>.</p>
    </section>
    <h2 class="section"${anim()}>Packages${packages.length ? ` (${packages.length})` : ""}</h2>
    ${packages.length
      ? `<div class="mods">
      ${packages.map((pkg) => renderVpmCard(pkg, anim)).join("\n      ")}
    </div>`
      : `<p class="empty-note"${anim()}>Could not load the package listing right now. Visit <a href="${esc(safeUrl(VPM_SITE_URL))}" target="_blank" rel="noopener noreferrer">vpm.mikubeam.de</a> or <a href="${esc(safeUrl(VPM_REPO_URL))}" target="_blank" rel="noopener noreferrer">GitHub</a> directly.</p>`}
    ${renderFooter(c, anim)}`,
  };
}

function transitPage(c, _stats, { searchParams } = {}) {
  return renderTransitPage(c, { esc, renderIcon, renderFooter, jsonForScript }, searchParams);
}

function privacyPage(c) {
  const name = c.meta?.title || c.name;
  return {
    path: "/datenschutz",
    title: `Datenschutz · ${name}`,
    description: `Datenschutzerklärung von ${c.meta?.siteName || name}`,
    wide: true,
    lang: "de",
    content: (anim) => `
    <a class="back" href="/"${anim()}>${renderIcon("arrow-left")}${esc(name)}</a>
    <h1${anim()}>Datenschutzerklärung</h1>
    <article class="legal"${anim()}>${privacyContent({ controller: c.privacy, esc, updated: PRIVACY_UPDATED })}</article>
    ${renderFooter(c, anim)}`,
  };
}

// /mods: every link that points to a GitHub repo, grouped by the headers from the config.
function modsPage(c, stats) {
  const groups = [];
  for (const link of c.links ?? []) {
    if (link.type === "header") {
      groups.push({ label: link.label, mods: [] });
    } else if (linkRepo(link)) {
      if (!groups.length) groups.push({ label: null, mods: [] });
      groups.at(-1).mods.push(link);
    }
  }
  const name = c.meta?.title || c.name;
  return {
    path: "/mods",
    title: `Mods · ${name}`,
    description: `All Minecraft mods by ${name} with downloads for every supported version.`,
    wide: true,
    content: (anim) => `
    <a class="back" href="/"${anim()}>${renderIcon("arrow-left")}${esc(name)}</a>
    <h1${anim()}>Mods</h1>
    <p class="bio"${anim()}>All my Minecraft mods and ports, with downloads for every supported version.</p>
    <a class="feed-link" href="/feed.xml"${anim()}>${renderIcon("rss")}Follow new releases (RSS)</a>
    ${groups.filter((g) => g.mods.length).map((g) => `
    ${g.label ? `<h2 class="section"${anim()}>${esc(g.label)}</h2>` : ""}
    <div class="mods">
      ${g.mods.map((link) => renderModCard(link, stats[linkRepo(link)], anim)).join("\n      ")}
    </div>`).join("")}
    ${renderFooter(c, anim)}`,
  };
}

// Atom feed: the newest releases of every mod on /mods, newest first.
const FEED_ENTRIES = 30;
function renderFeed(c, origin, stats) {
  const name = c.meta?.title || c.name;
  const entries = (c.links ?? [])
    .filter((link) => linkRepo(link) && stats[linkRepo(link)])
    .flatMap((link) => stats[linkRepo(link)].recent?.map((release) => ({ mod: link.label, ...release })) ?? [])
    .filter((e) => e.date)
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, FEED_ENTRIES);
  const updated = entries[0]?.date ?? new Date().toISOString();
  // Strip XML 1.0 forbidden control characters before entity-escaping.
  const xml = (value) => esc(String(value ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, ""));
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>${xml(`${name} – mod releases`)}</title>
  <subtitle>New versions of all Minecraft mods by ${xml(name)}</subtitle>
  <id>${xml(`${origin}/feed.xml`)}</id>
  <link rel="self" href="${xml(`${origin}/feed.xml`)}"/>
  <link rel="alternate" type="text/html" href="${xml(`${origin}/mods`)}"/>
  <updated>${xml(updated)}</updated>
  <author><name>${xml(name)}</name></author>
${entries.map((e) => `  <entry>
    <title>${xml(`${e.mod} ${e.version}${e.mc ? ` for Minecraft ${e.mc}` : ""}`)}</title>
    <id>${xml(safeUrl(e.url))}</id>
    <link rel="alternate" type="text/html" href="${xml(safeUrl(e.url))}"/>
    <published>${xml(e.date)}</published>
    <updated>${xml(e.date)}</updated>
    <content type="html">${xml(renderMarkdown(e.notes) || `<p>${esc(e.title)}</p>`)}</content>
  </entry>`).join("\n")}
</feed>`;
}

// Shared page frame (head, theme, background, animations) around the content of one page.
function renderPage(c, origin, page, nonce = "") {
  const scriptTag = nonce ? `<script nonce="${nonce}">` : "<script>";
  const theme = c.theme ?? {};
  const bg = c.background ?? {};
  const meta = c.meta ?? {};
  const title = page.title || meta.title || c.name;
  const description = page.description || meta.description || c.bio || "";
  const themeColor = meta.themeColor || theme.accent || bg.color || "#000000";
  // A page's own image (already versioned) or a dedicated meta.image is shown as a large banner,
  // unless largeImage: false requests a compact summary card (e.g. song and voice mini-embeds).
  const largeImage = page.largeImage === false ? false : Boolean(page.image || meta.image);
  const ogImage = page.image
    || (page.largeImage === false ? AVATAR : (meta.image ? `${meta.image}${meta.image.includes("?") ? "&" : "?"}v=${CONFIG_VERSION}` : AVATAR));
  const font = theme.font && theme.font !== "system" ? theme.font : null;
  const animation = c.animation ?? {};
  const entrance = animation.entrance !== false;
  // The loader only greets visitors on the start page; subpages open straight away.
  const loader = entrance && animation.loader !== false && page.loader === true;
  // Without entrance animation every element simply renders visible.
  const anim = entrance ? animator() : () => "";
  // Without a loader the entrance starts right away, so the page is "ready" from the start.
  const bodyClasses = [
    `style-${theme.buttonStyle || "glass"}`,
    entrance ? "entrance" : "",
    entrance && !loader ? "ready" : "",
  ].filter(Boolean).join(" ");

  const bgLayer = bg.image
    ? `url('${css(safeUrl(bg.image))}') center / cover no-repeat`
    : bg.gradient
      ? css(bg.gradient)
      : "none";

  const accent = HEX_COLOR.test(theme.accent ?? "") ? theme.accent : "#39c5bb";
  // Color themes the visitor can switch between; the choice is remembered in their browser.
  const themes = (c.themes ?? []).filter((t) => t?.name && HEX_COLOR.test(t.accent ?? ""));
  const themeMap = Object.fromEntries(themes.map((t) => [t.name, [t.accent, inkFor(t.accent)]]));
  return `<!doctype html>
<html lang="${esc(page.lang || meta.lang || "de")}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)}</title>
  ${page.noindex ? '<meta name="robots" content="noindex">' : ""}
  <meta name="description" content="${esc(description)}">
  <meta name="theme-color" content="${esc(css(themeColor))}">
  <meta property="og:type" content="${esc(page.ogType || "profile")}">
  <meta property="og:url" content="${esc(origin + page.path)}">
  ${meta.siteName ? `<meta property="og:site_name" content="${esc(meta.siteName)}">` : ""}
  <meta property="og:title" content="${esc(title)}">
  <meta property="og:description" content="${esc(description)}">
  ${ogImage ? `<meta property="og:image" content="${esc(absoluteUrl(ogImage, origin))}">` : ""}
  <meta name="twitter:card" content="${largeImage ? "summary_large_image" : "summary"}">
  ${largeImage ? `<meta property="og:image:width" content="${page.imageSize?.[0] ?? 1200}">
  <meta property="og:image:height" content="${page.imageSize?.[1] ?? 630}">
  <meta name="twitter:image" content="${esc(absoluteUrl(ogImage, origin))}">` : ""}
  <link rel="icon" type="image/png" sizes="192x192" href="/favicon.png">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <link rel="alternate" type="application/atom+xml" title="Mod releases" href="/feed.xml">
  ${assets.fonts ? `<link rel="stylesheet" href="${esc(assets.fonts)}">` : ""}
  ${themes.length ? `${scriptTag}
    // Apply the saved color theme before the page is drawn, so it doesn't flash in the default color.
    try {
      const saved = ${jsonForScript(themeMap)}[localStorage.getItem("theme")];
      if (saved) {
        document.documentElement.style.setProperty("--accent", saved[0]);
        document.documentElement.style.setProperty("--accent-ink", saved[1]);
      }
    } catch {}
  </script>` : ""}
  <style>
    :root {
      --in-oklab: ;
      --text: ${css(theme.text || "#ffffff")};
      --accent: ${css(accent)};
      /* Text on accent-colored buttons: dark on light accents like yellow, white otherwise */
      --accent-ink: ${inkFor(accent)};
      --radius: ${css(theme.radius || "14px")};
      --radius-lg: calc(var(--radius) + 6px);
      --radius-sm: calc(var(--radius) - 4px);
      /* Dark Liquid Glass tokens: crystal clarity with crisp specular edges & depth */
      --surface: rgba(8, 15, 29, .46);
      --surface-hover: rgba(14, 25, 46, .58);
      --surface-solid: rgba(10, 18, 34, .74);
      --glass-sheen: linear-gradient(
        158deg var(--in-oklab),
        rgba(255, 255, 255, .14) 0%,
        rgba(255, 255, 255, .04) 26%,
        rgba(255, 255, 255, 0) 54%,
        rgba(255, 255, 255, .045) 100%
      );
      --glass-rim: linear-gradient(
        142deg var(--in-oklab),
        rgba(255, 255, 255, .52) 0%,
        rgba(255, 255, 255, .14) 24%,
        rgba(255, 255, 255, .04) 52%,
        rgba(255, 255, 255, .14) 78%,
        rgba(255, 255, 255, .34) 100%
      );
      --glass-rim-accent: linear-gradient(
        142deg var(--in-oklab),
        rgba(255, 255, 255, .66) 0%,
        color-mix(in oklab, var(--accent) 55%, rgba(255, 255, 255, .24)) 28%,
        rgba(255, 255, 255, .07) 56%,
        color-mix(in oklab, var(--accent) 42%, rgba(255, 255, 255, .22)) 100%
      );
      --border: rgba(255, 255, 255, .12);
      --border-strong: rgba(255, 255, 255, .24);
      --border-accent: color-mix(in oklab, var(--accent) 58%, rgba(255, 255, 255, .20));
      --glow-accent: color-mix(in oklab, var(--accent) 26%, transparent);
      --shadow-card:
        0 14px 36px -8px rgba(0, 0, 0, .42),
        0 2px 8px rgba(0, 0, 0, .20),
        inset 0 1px 0.5px rgba(255, 255, 255, .34),
        inset 0 -1px 0.5px rgba(255, 255, 255, .10),
        inset 0 18px 34px -20px rgba(255, 255, 255, .15);
      --shadow-card-hover:
        0 20px 44px -8px rgba(0, 0, 0, .48),
        0 4px 12px rgba(0, 0, 0, .24),
        0 0 28px color-mix(in oklab, var(--accent) 22%, transparent),
        inset 0 1px 0.5px rgba(255, 255, 255, .48),
        inset 0 -1px 0.5px rgba(255, 255, 255, .16),
        inset 0 22px 38px -18px rgba(255, 255, 255, .20);
      --shadow-pill:
        0 10px 26px -6px rgba(0, 0, 0, .40),
        0 2px 6px rgba(0, 0, 0, .18),
        inset 0 1px 0.5px rgba(255, 255, 255, .40),
        inset 0 -1px 0.5px rgba(255, 255, 255, .12);
      --blur: blur(22px) saturate(195%) brightness(1.0);
      --blur-soft: blur(18px) saturate(180%) brightness(1.0);
      --ease: cubic-bezier(.22, 1, .36, 1);
      --bg-color: ${css(bg.color || "#111111")};
      /* Shown behind the image, e.g. while it is still loading */
      --bg-base: ${bg.gradient ? `${css(bg.gradient)}, ` : ""}var(--bg-color);
      --bg-layer: ${bgLayer};
      --bg-blur: ${Number(bg.blur) || 0}px;
      --bg-dim: ${Number(bg.dim) || 0};
      --font: ${font ? `"${css(font)}", ` : ""}system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    }
    @supports (background: linear-gradient(in oklab, white, black)) {
      :root { --in-oklab: in oklab; }
    }
    * { box-sizing: border-box; }
    html, body { margin: 0; min-height: 100%; }
    body {
      font-family: var(--font);
      color: var(--text);
      background: var(--bg-color);
      min-height: 100vh;
      min-height: 100dvh;
      display: flex;
      justify-content: center;
      padding: 56px 18px 48px;
      -webkit-font-smoothing: antialiased;
    }
    body::before, body::after {
      content: "";
      position: fixed;
      z-index: -1;
      pointer-events: none;
    }
    /* Background layers are sized to the *large* viewport (browser bars hidden), so they don't
       resize — and the cover image doesn't jump — when a phone's address bar slides in or out. */
    body::before {
      top: calc(var(--bg-blur) * -2);
      left: calc(var(--bg-blur) * -2);
      right: calc(var(--bg-blur) * -2);
      height: calc(100vh + var(--bg-blur) * 4);
      height: calc(100lvh + var(--bg-blur) * 4);
      background: var(--bg-layer), var(--bg-base);
      filter: blur(var(--bg-blur)) saturate(1.12);
      transform: translateZ(0);
    }
    body::after {
      top: 0;
      left: 0;
      right: 0;
      height: 100vh;
      height: 100lvh;
      background:
        radial-gradient(88% 68% at 50% 42%,
          color-mix(in oklab, var(--accent) 7%, rgb(6 11 22 / calc(var(--bg-dim) * .56))),
          color-mix(in oklab, var(--accent) 5%, rgb(4 8 16 / min(.82, calc(var(--bg-dim) + .20))))),
        linear-gradient(180deg, rgba(6, 10, 20, .10) 0%, rgba(5, 9, 18, .34) 100%);
      transform: translateZ(0);
    }
    main {
      width: 100%;
      max-width: 580px;
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
    }
    /* Reusable liquid glass bevel border (specular top-left catchlight, soft bottom bounce) */
    .handle, .status-note, .social, .style-glass .link, .mod, .legal, .now-row,
    .top-songs, .tile, .chart, .fn-box, .fn-wrap, .fn-run, .back, .tabs a,
    .season-menu summary, .fn-live, .admin-chip, .themes, .auth-card,
    .tags a, .tags span, .dl.secondary, .streak, .counter-digits {
      isolation: isolate;
    }
    .handle::before, .status-note::before, .social::before, .style-glass .link::before,
    .mod::before, .legal::before, .now-row::before, .top-songs::before, .tile::before,
    .chart::before, .fn-box::before, .fn-wrap::before, .fn-run::before, .back::before,
    .tabs a::before, .season-menu summary::before, .fn-live::before, .admin-chip::before,
    .themes::before, .auth-card::before, .tags a::before, .tags span::before,
    .dl.secondary::before, .streak::before, .counter-digits::before {
      content: "";
      position: absolute;
      inset: 0;
      border-radius: inherit;
      padding: 1px;
      background: var(--glass-rim);
      -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
      -webkit-mask-composite: xor;
      mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
      mask-composite: exclude;
      pointer-events: none;
      transition: opacity .24s var(--ease);
    }
    .style-glass .link:hover::before, .style-glass .link:focus-visible::before,
    .social:hover::before, .social:focus-visible::before,
    .now-row:hover::before, .now-row:focus-visible::before,
    .admin-chip:hover::before, .admin-chip:focus-visible::before,
    .back:hover::before, .back:focus-visible::before,
    .review-links a::before, .tags a::before, .dl.secondary::before,
    .season-menu summary:hover::before, .season-menu summary:focus-visible::before,
    .season-menu[open] summary::before, .fn-live:hover::before,
    .fn-live:focus-visible::before, .fn-live[aria-pressed="true"]::before,
    .fn-run-live::before {
      background: var(--glass-rim-accent);
    }
    .style-glass .link.highlight::before, .tabs a[aria-current="page"]::before,
    .season-menu summary[aria-current="page"]::before {
      opacity: .75;
    }
    .avatar {
      width: 116px;
      height: 116px;
      border-radius: 50%;
      object-fit: cover;
      cursor: pointer;
      border: 3px solid color-mix(in oklab, var(--accent) 88%, #ffffff);
      box-shadow:
        0 0 0 5px rgba(255, 255, 255, .14),
        0 0 0 11px color-mix(in oklab, var(--accent) 16%, transparent),
        0 18px 42px rgba(0, 0, 0, .48),
        inset 0 2px 6px rgba(255, 255, 255, .35);
      transition: transform .3s var(--ease), box-shadow .3s var(--ease);
    }
    .avatar:hover {
      transform: scale(1.045);
      box-shadow:
        0 0 0 6px rgba(255, 255, 255, .20),
        0 0 0 14px color-mix(in oklab, var(--accent) 22%, transparent),
        0 22px 48px rgba(0, 0, 0, .52),
        0 0 34px color-mix(in oklab, var(--accent) 36%, transparent);
    }
    .avatar:active { transform: scale(.98); }
    h1 {
      margin: 18px 0 8px;
      font-size: 2.05rem;
      font-weight: 800;
      letter-spacing: -.035em;
      line-height: 1.1;
      text-shadow: 0 4px 24px rgba(0, 0, 0, .42);
    }
    .handle {
      position: relative;
      display: inline-block;
      margin: 0;
      padding: 4px 14px;
      border-radius: 999px;
      font-size: .84rem;
      font-weight: 500;
      opacity: 1;
      color: color-mix(in oklab, var(--accent) 42%, var(--text));
      background: var(--glass-sheen), var(--surface);
      border: 0;
      box-shadow: var(--shadow-pill);
      -webkit-backdrop-filter: var(--blur-soft);
      backdrop-filter: var(--blur-soft);
    }
    .bio {
      margin: 14px 0 0;
      line-height: 1.56;
      max-width: 44ch;
      font-size: .96rem;
      opacity: .94;
      text-wrap: balance;
      text-shadow: 0 2px 14px rgba(0, 0, 0, .48);
    }
    .status-note {
      position: relative;
      margin: 12px 0 0;
      padding: 7px 16px;
      max-width: 46ch;
      border-radius: 999px;
      font-size: .9rem;
      line-height: 1.4;
      background: var(--glass-sheen), color-mix(in oklab, var(--accent) 18%, var(--surface));
      border: 0;
      -webkit-backdrop-filter: var(--blur-soft);
      backdrop-filter: var(--blur-soft);
      box-shadow: var(--shadow-pill), 0 0 22px color-mix(in oklab, var(--accent) 16%, transparent);
      overflow-wrap: anywhere;
    }
    .status-note a { color: inherit; text-decoration: underline; text-decoration-color: color-mix(in oklab, var(--accent) 70%, transparent); text-underline-offset: 3px; }
    .socials {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      gap: 11px;
      margin-top: 22px;
    }
    .social {
      position: relative;
      display: grid;
      place-items: center;
      width: 46px;
      height: 46px;
      border-radius: 50%;
      color: var(--text);
      background: var(--glass-sheen), var(--surface);
      border: 0;
      box-shadow: var(--shadow-pill);
      -webkit-backdrop-filter: var(--blur);
      backdrop-filter: var(--blur);
      transition: transform .22s var(--ease), scale .16s var(--ease), color .2s ease, background-color .2s ease, box-shadow .22s var(--ease);
    }
    .social:hover, .social:focus-visible {
      color: var(--accent);
      background: var(--glass-sheen), var(--surface-hover);
      transform: translateY(-3px);
      box-shadow: var(--shadow-card-hover);
    }
    .social:active { scale: .94; }
    .social .icon { width: 21px; height: 21px; }
    .links { width: 100%; display: flex; flex-direction: column; gap: 11px; margin-top: 26px; }
    .section {
      width: 100%;
      display: flex;
      align-items: center;
      gap: 12px;
      margin: 22px 0 3px;
      font-size: .74rem;
      font-weight: 700;
      letter-spacing: .12em;
      text-transform: uppercase;
      opacity: 1;
      color: color-mix(in oklab, var(--text) 86%, var(--accent));
      text-shadow: 0 2px 12px rgba(0, 0, 0, .55);
    }
    .section::before, .section::after {
      content: "";
      flex: 1;
      height: 1px;
      background: linear-gradient(90deg, transparent, rgba(255, 255, 255, .34));
    }
    .section::after {
      background: linear-gradient(270deg, transparent, rgba(255, 255, 255, .34));
    }
    .link {
      position: relative;
      display: flex;
      align-items: center;
      gap: 14px;
      min-height: 64px;
      padding: 13px 16px;
      border-radius: var(--radius-lg);
      color: var(--text);
      text-decoration: none;
      text-align: left;
      overflow: hidden;
      transition: transform .22s var(--ease), scale .16s var(--ease), background-color .22s ease, border-color .22s ease, box-shadow .22s var(--ease);
    }
    .link:active { scale: .985; }
    .link-icon {
      position: relative;
      width: 44px;
      height: 44px;
      border-radius: 13px;
      display: grid;
      place-items: center;
      flex: none;
      background: linear-gradient(155deg var(--in-oklab), rgba(255, 255, 255, .18), rgba(255, 255, 255, .04));
      border: 1px solid rgba(255, 255, 255, .18);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, .30), 0 4px 10px rgba(0, 0, 0, .20);
      transition: background-color .22s ease, border-color .22s ease, color .22s ease, transform .22s var(--ease), box-shadow .22s var(--ease);
    }
    .link .icon {
      width: 22px;
      height: 22px;
      flex: none;
    }
    .link-text { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
    .link-label { font-weight: 600; font-size: .97rem; letter-spacing: -.01em; text-shadow: 0 1px 4px rgba(0, 0, 0, .25); }
    .link-desc { font-size: .84rem; line-height: 1.42; opacity: .82; }
    .link-arrow {
      flex: none;
      display: grid;
      place-items: center;
      width: 28px;
      height: 28px;
      border-radius: 50%;
      background: rgba(255, 255, 255, .06);
      border: 1px solid rgba(255, 255, 255, .10);
      opacity: .68;
      transition: transform .22s var(--ease), opacity .2s ease, color .2s ease, background-color .2s ease, border-color .2s ease;
    }
    .link-arrow-icon { width: 14px; height: 14px; }
    .link:hover .link-arrow, .link:focus-visible .link-arrow {
      opacity: 1;
      color: var(--accent);
      background: color-mix(in oklab, var(--accent) 18%, rgba(255, 255, 255, .08));
      border-color: color-mix(in oklab, var(--accent) 44%, rgba(255, 255, 255, .20));
      transform: translate(2px, -1px);
    }
    .link:hover .link-icon, .link:focus-visible .link-icon {
      background: linear-gradient(155deg var(--in-oklab), color-mix(in oklab, var(--accent) 28%, rgba(255, 255, 255, .14)), color-mix(in oklab, var(--accent) 10%, rgba(255, 255, 255, .02)));
      border-color: color-mix(in oklab, var(--accent) 52%, rgba(255, 255, 255, .25));
      color: var(--accent);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, .38), 0 6px 14px color-mix(in oklab, var(--accent) 20%, rgba(0, 0, 0, .25));
    }
    .link-grid {
      width: 100%;
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 11px;
    }
    .link-compact {
      min-height: 54px;
      padding: 10px 13px;
      gap: 11px;
      border-radius: var(--radius);
    }
    .link-compact .link-icon { width: 36px; height: 36px; border-radius: 10px; }
    .link-compact .icon { width: 18px; height: 18px; }
    .link-compact .link-arrow { width: 24px; height: 24px; }
    .link-compact .link-arrow-icon { width: 12px; height: 12px; }
    .link-compact .link-label { font-size: .9rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    @media (max-width: 440px) { .link-grid { grid-template-columns: 1fr; } }
    .link-meta {
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-start;
      align-items: center;
      gap: 6px 10px;
      margin-top: 6px;
      font-size: .75rem;
      font-variant-numeric: tabular-nums;
    }
    .link-meta .chip {
      padding: 2px 10px;
      border-radius: 999px;
      background: linear-gradient(160deg var(--in-oklab), color-mix(in oklab, var(--accent) 24%, rgba(255, 255, 255, .10)), color-mix(in oklab, var(--accent) 12%, rgba(0, 0, 0, .28)));
      border: 1px solid color-mix(in oklab, var(--accent) 48%, rgba(255, 255, 255, .16));
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, .24);
      color: color-mix(in oklab, var(--accent) 40%, var(--text));
      font-weight: 600;
    }
    .link-meta .stat { opacity: .88; }

    /* Subpage /mods */
    main.wide { max-width: 720px; }
    .back {
      position: relative;
      align-self: flex-start;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 8px 15px;
      border-radius: 999px;
      color: var(--text);
      opacity: .92;
      text-decoration: none;
      font-size: .88rem;
      font-weight: 500;
      background: var(--glass-sheen), var(--surface);
      border: 0;
      box-shadow: var(--shadow-pill);
      -webkit-backdrop-filter: var(--blur-soft);
      backdrop-filter: var(--blur-soft);
      transition: transform .2s var(--ease), scale .15s var(--ease), color .2s ease, background-color .2s ease, box-shadow .2s var(--ease);
    }
    .back:hover, .back:focus-visible { opacity: 1; color: var(--accent); transform: translateX(-2px); background: var(--glass-sheen), var(--surface-hover); box-shadow: var(--shadow-card-hover); }
    .back:active { scale: .96; }
    .back .icon { width: 18px; height: 18px; }
    main.wide h1 { margin-top: 12px; font-size: 2.05rem; }
    .mods { width: 100%; display: flex; flex-direction: column; gap: 14px; margin-top: 14px; }
    .mod {
      position: relative;
      width: 100%;
      padding: 20px 22px;
      border-radius: var(--radius-lg);
      text-align: left;
      background: var(--glass-sheen), var(--surface);
      border: 0;
      box-shadow: var(--shadow-card);
      -webkit-backdrop-filter: var(--blur);
      backdrop-filter: var(--blur);
    }
    .style-solid .mod { background: rgba(0, 0, 0, .45); }
    .style-outline .mod { background: transparent; border: 2px solid var(--text); }
    .mod h3 { margin: 0; font-size: 1.2rem; font-weight: 700; letter-spacing: -.01em; }
    .mod header p { margin: 6px 0 0; line-height: 1.48; opacity: .86; font-size: .95rem; }
    .mod header .facts { font-size: .8rem; opacity: .72; font-variant-numeric: tabular-nums; }
    .releases { list-style: none; margin: 16px 0 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
    .release {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 10px 10px 10px 14px;
      border-radius: 12px;
      background: linear-gradient(160deg var(--in-oklab), rgba(255, 255, 255, .08), rgba(255, 255, 255, .025));
      border: 1px solid rgba(255, 255, 255, .11);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, .18);
    }
    .release .mc { font-weight: 700; min-width: 4.5em; }
    .release .ver { flex: 1; opacity: .8; font-size: .9rem; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
    .dl {
      position: relative;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 8px 14px;
      border-radius: 999px;
      background: linear-gradient(155deg var(--in-oklab), color-mix(in oklab, #ffffff 20%, var(--accent)), var(--accent));
      color: var(--accent-ink);
      font-weight: 600;
      font-size: .9rem;
      text-decoration: none;
      white-space: nowrap;
      box-shadow: 0 6px 20px color-mix(in oklab, var(--accent) 32%, transparent), inset 0 1px 0 rgba(255, 255, 255, .42);
      transition: filter .15s ease, transform .2s var(--ease), scale .14s var(--ease), box-shadow .2s var(--ease), background-color .18s ease;
    }
    .dl:hover, .dl:focus-visible { filter: brightness(1.08); transform: translateY(-1px); box-shadow: 0 8px 24px color-mix(in oklab, var(--accent) 42%, transparent), inset 0 1px 0 rgba(255, 255, 255, .48); }
    .dl:active { scale: .96; }
    .dl .icon { width: 16px; height: 16px; }
    .dl small { font-weight: 500; opacity: .8; font-size: .75rem; }
    .dl.secondary {
      background: var(--glass-sheen), var(--surface);
      color: var(--text);
      border: 0;
      box-shadow: var(--shadow-pill);
      -webkit-backdrop-filter: var(--blur-soft);
      backdrop-filter: var(--blur-soft);
    }
    .dl.secondary:hover, .dl.secondary:focus-visible {
      filter: none;
      color: var(--accent);
      background: var(--glass-sheen), var(--surface-hover);
      box-shadow: var(--shadow-card-hover);
    }
    .mod .empty { margin: 14px 0 0; font-size: .9rem; opacity: .7; }

    /* Subpage /vpm */
    .vpm-install { display: flex; flex-direction: column; gap: 12px; margin-top: 14px; }
    .vpm-install-row, .vpm-actions { display: flex; flex-wrap: wrap; gap: 8px; }
    .vpm-actions { margin-top: 14px; }
    .vpm-url-row { display: flex; gap: 8px; align-items: center; }
    .vpm-url {
      flex: 1;
      min-width: 0;
      padding: 9px 12px;
      border-radius: 10px;
      border: 1px solid rgba(255, 255, 255, .14);
      background: rgba(6, 11, 22, .52);
      box-shadow: inset 0 1px 4px rgba(0, 0, 0, .35);
      color: var(--text);
      font: .84rem/1.3 ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    .vpm-copy { cursor: pointer; font-family: inherit; }
    .vpm-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
    .vpm-ver { font-size: .88rem; font-weight: 700; color: var(--accent); font-variant-numeric: tabular-nums; white-space: nowrap; }
    .mod header .facts code { padding: 1px 5px; border-radius: 4px; background: rgba(0, 0, 0, .26); font-size: .92em; overflow-wrap: anywhere; }
    .vpm-tags { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
    .vpm-tags span { padding: 2px 9px; border-radius: 999px; font-size: .74rem; background: linear-gradient(160deg var(--in-oklab), rgba(255, 255, 255, .10), rgba(255, 255, 255, .03)); border: 1px solid rgba(255, 255, 255, .12); box-shadow: inset 0 1px 0 rgba(255, 255, 255, .18); opacity: .9; }
    .vpm-deps { margin: 12px 0 0; font-size: .82rem; opacity: .78; overflow-wrap: anywhere; }
    .vpm-deps span { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .92em; }
    .vpm-versions { margin: 6px 0 0; padding-left: 18px; }
    @media (max-width: 520px) { .vpm-url-row { flex-direction: column; align-items: stretch; } }

    /* "What's new" release notes on /mods */
    .notes {
      margin-top: 12px;
      border-radius: calc(var(--radius) - 2px);
      background: linear-gradient(160deg var(--in-oklab), rgba(255, 255, 255, .07), rgba(255, 255, 255, .025));
      border: 1px solid rgba(255, 255, 255, .12);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, .16);
    }
    .notes summary {
      padding: 10px 14px;
      cursor: pointer;
      font-weight: 600;
      font-size: .9rem;
      list-style: none;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .notes summary::-webkit-details-marker { display: none; }
    .notes summary::before { content: "▸"; color: var(--accent); transition: transform .15s ease; }
    .notes[open] summary::before { transform: rotate(90deg); }
    .notes summary span { font-weight: 500; opacity: .7; }
    .notes summary:hover { color: var(--accent); }
    .notes-body { padding: 0 16px 12px; font-size: .88rem; line-height: 1.55; overflow-wrap: anywhere; }
    .notes-body > :first-child { margin-top: 0; }
    .notes-body h3, .notes-body h4, .notes-body h5, .notes-body h6 { margin: 14px 0 6px; font-size: .92rem; color: var(--accent); }
    .notes-body p { margin: 8px 0; opacity: .9; }
    .notes-body ul, .notes-body ol { margin: 6px 0; padding-left: 20px; }
    .notes-body li { margin: 4px 0; opacity: .9; }
    .notes-body a { color: var(--accent); }
    .notes-body code { padding: 1px 5px; border-radius: 4px; background: rgba(0, 0, 0, .3); font-size: .85em; }
    .notes-body pre { padding: 10px; border-radius: 6px; background: rgba(0, 0, 0, .35); overflow-x: auto; }
    .notes-body pre code { padding: 0; background: none; }
    .notes-body hr { border: 0; border-top: 1px solid rgba(255, 255, 255, .15); }
    .feed-link {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      margin-top: 10px;
      color: var(--text);
      opacity: .75;
      font-size: .85rem;
      text-decoration: none;
    }
    .feed-link:hover, .feed-link:focus-visible { opacity: 1; color: var(--accent); }
    .feed-link .icon { width: 16px; height: 16px; }
    .mod footer { display: flex; flex-wrap: wrap; gap: 18px; margin-top: 14px; font-size: .85rem; opacity: 1; }
    .mod footer a { display: inline-flex; align-items: center; gap: 6px; color: var(--text); opacity: .75; text-decoration: none; }
    .mod footer a:hover, .mod footer a:focus-visible { opacity: 1; color: var(--accent); }
    .mod footer .icon { width: 16px; height: 16px; }
    @media (max-width: 480px) {
      body { padding: 44px 14px 36px; }
      .fn-box { padding: 12px 10px 8px; }
      .fn-mini { gap: 6px; }
      .fn-mini > div { padding: 9px 4px; }
      .fn-mini strong { font-size: 1rem; }
      .mod { padding: 16px; }
      .dl small { display: none; }
    }
    .link:hover, .link:focus-visible { transform: translateY(-2px); }

    /* Button styles: glass | solid | outline */
    .style-glass .link {
      background:
        radial-gradient(140px circle at var(--mx, 50%) var(--my, 0%), rgba(255, 255, 255, var(--glint, 0)), transparent 65%),
        var(--glass-sheen),
        var(--surface);
      border: 0;
      box-shadow: var(--shadow-card);
      -webkit-backdrop-filter: var(--blur);
      backdrop-filter: var(--blur);
    }
    .style-glass .link:hover, .style-glass .link:focus-visible {
      --glint: .13;
      background:
        radial-gradient(180px circle at var(--mx, 50%) var(--my, 0%), rgba(255, 255, 255, var(--glint, .13)), transparent 68%),
        var(--glass-sheen),
        var(--surface-hover);
      box-shadow: var(--shadow-card-hover);
    }
    .style-solid .link { background: var(--accent); border: 1px solid transparent; color: var(--accent-ink); }
    .style-solid .link:hover { filter: brightness(1.08); }
    .style-outline .link { background: transparent; border: 2px solid var(--text); }
    .style-outline .link:hover { background: var(--text); color: var(--bg-color); }
    .link.highlight { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); box-shadow: 0 8px 24px color-mix(in srgb, var(--accent) 28%, transparent); }
    .link.highlight .link-icon { background: rgba(0, 0, 0, .14); border-color: rgba(0, 0, 0, .12); }
    .link.highlight:hover .link-arrow, .link.highlight:hover .link-icon { color: inherit; }
    .style-solid .link.highlight { background: transparent; border: 2px solid var(--accent); color: var(--text); }

    .icon.brand {
      display: inline-block;
      background-color: currentColor;
      -webkit-mask: var(--icon) center / contain no-repeat;
      mask: var(--icon) center / contain no-repeat;
    }
    img.icon { object-fit: contain; border-radius: 4px; }
    a:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
    footer { margin-top: 36px; font-size: .82rem; opacity: .72; text-shadow: 0 1px 8px rgba(0, 0, 0, .4); }
    footer a { color: inherit; }
    footer a:hover, footer a:focus-visible { color: var(--accent); }

    /* Privacy policy */
    .legal {
      position: relative;
      width: 100%;
      margin-top: 14px;
      padding: 10px 26px 22px;
      border-radius: var(--radius-lg);
      text-align: left;
      line-height: 1.62;
      font-size: .95rem;
      background: var(--glass-sheen), var(--surface-solid);
      border: 0;
      box-shadow: var(--shadow-card);
      -webkit-backdrop-filter: var(--blur);
      backdrop-filter: var(--blur);
      overflow-wrap: anywhere;
    }
    .legal h2 { margin: 24px 0 8px; font-size: 1.1rem; color: var(--accent); }
    .legal p, .legal li { opacity: .92; }
    .legal ul { padding-left: 22px; }
    .legal li { margin: 6px 0; }
    .legal a { color: var(--accent); }
    .legal .updated { margin-top: 24px; font-size: .85rem; opacity: .65; }
    @media (max-width: 480px) { .legal { padding: 6px 16px 16px; } }

    /* "Right now" box: Twitch live status, games from Discord and current song */
    .now { width: 100%; display: flex; flex-direction: column; gap: 10px; margin-top: 24px; }
    .now:empty { display: none; }
    .now-row {
      position: relative;
      display: flex;
      align-items: center;
      gap: 13px;
      padding: 12px 14px;
      border-radius: var(--radius-lg);
      color: var(--text);
      text-decoration: none;
      text-align: left;
      background: var(--glass-sheen), var(--surface);
      border: 0;
      box-shadow: var(--shadow-card);
      -webkit-backdrop-filter: var(--blur);
      backdrop-filter: var(--blur);
      transition: transform .22s var(--ease), scale .16s var(--ease), background-color .2s ease, box-shadow .22s var(--ease);
    }
    .now-row:hover, .now-row:focus-visible {
      transform: translateY(-2px);
      background: var(--glass-sheen), var(--surface-hover);
      box-shadow: var(--shadow-card-hover);
    }
    .now-row:active { scale: .985; }
    .now-game:hover, .now-video:hover {
      transform: none;
      background: var(--glass-sheen), var(--surface);
      box-shadow: var(--shadow-card);
    }
    .now-music.playing {
      background:
        linear-gradient(108deg var(--in-oklab), color-mix(in oklab, var(--accent) 22%, transparent), transparent 58%),
        var(--glass-sheen),
        var(--surface);
      box-shadow: var(--shadow-card), 0 0 24px color-mix(in oklab, var(--accent) 18%, transparent);
    }
    .now-live { box-shadow: var(--shadow-card), 0 0 24px rgba(255, 70, 85, .22); }
    .now-live::before {
      background: linear-gradient(142deg var(--in-oklab), rgba(255, 255, 255, .60) 0%, rgba(255, 70, 85, .75) 30%, rgba(255, 70, 85, .22) 60%, rgba(255, 70, 85, .55) 100%);
    }
    .now-live:hover, .now-live:focus-visible { box-shadow: var(--shadow-card-hover), 0 0 30px rgba(255, 70, 85, .30); }
    .now-music.playing::before { background: var(--glass-rim-accent); }
    .now-text { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
    .now-text > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .now-label-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .now-label { font-size: .7rem; font-weight: 700; letter-spacing: .07em; text-transform: uppercase; color: var(--accent); min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .now-label .vt { font-variant-numeric: tabular-nums; }
    .now-device { display: inline-flex; align-items: center; gap: 4px; flex: none; padding: 1px 7px; border-radius: 999px; font-size: .66rem; font-weight: 600; letter-spacing: .02em; color: var(--accent); background: color-mix(in oklab, var(--accent) 16%, rgba(8, 15, 29, .3)); border: 1px solid color-mix(in oklab, var(--accent) 36%, rgba(255, 255, 255, .12)); box-shadow: inset 0 1px 0 rgba(255, 255, 255, .18); white-space: nowrap; }
    .now-secondary { display: inline-flex; align-items: center; gap: 5px; margin-top: 2px; font-size: .72rem; opacity: .62; min-width: 0; }
    .now-secondary span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .now-secondary svg { flex: none; }
    .now-title { font-weight: 600; font-size: .95rem; }
    .now-sub { font-size: .8rem; opacity: .76; }
    .live-badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 9px;
      border-radius: 6px;
      background: #e91e3c;
      color: #fff;
      font-size: .75rem;
      font-weight: 800;
      letter-spacing: .06em;
      flex: none;
    }
    .live-dot { width: 7px; height: 7px; border-radius: 50%; background: #fff; animation: live-pulse 1.4s ease-in-out infinite; }
    @keyframes live-pulse { 50% { opacity: .3; } }
    .cover {
      width: 48px;
      height: 48px;
      border-radius: 10px;
      object-fit: cover;
      flex: none;
      border: 1px solid rgba(255, 255, 255, .14);
      box-shadow: 0 4px 14px rgba(0, 0, 0, .4);
    }
    .cover-empty { display: grid; place-items: center; background: rgba(255, 255, 255, .1); font-size: 1.2rem; }
    .eq { display: flex; align-items: flex-end; gap: 2px; height: 16px; flex: none; }
    .eq i { width: 3px; height: 100%; border-radius: 1px; background: var(--accent); transform-origin: bottom; animation: eq 1s ease-in-out infinite; }
    .eq i:nth-child(2) { animation-delay: -.4s; }
    .eq i:nth-child(3) { animation-delay: -.7s; }
    @keyframes eq { 0%, 100% { transform: scaleY(.3); } 50% { transform: scaleY(1); } }
    @media (prefers-reduced-motion: reduce) {
      .live-dot, .eq i { animation: none; }
    }

    /* Top songs this week (below the "right now" box) */
    .top-wrap { width: 100%; display: flex; flex-direction: column; gap: 10px; margin-top: 10px; }
    .top-songs {
      position: relative;
      list-style: none;
      margin: 0;
      padding: 8px;
      display: flex;
      flex-direction: column;
      gap: 3px;
      border-radius: var(--radius-lg);
      background: var(--glass-sheen), var(--surface);
      border: 0;
      box-shadow: var(--shadow-card);
      -webkit-backdrop-filter: var(--blur);
      backdrop-filter: var(--blur);
    }
    .top-songs a, .top-songs .top-row {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 7px 10px;
      border-radius: 10px;
      color: var(--text);
      text-decoration: none;
      text-align: left;
      transition: background-color .18s ease, color .18s ease;
    }
    .top-songs a:hover, .top-songs a:focus-visible { background: rgba(255, 255, 255, .09); }
    .top-songs .rank { width: 1.2em; text-align: center; font-weight: 800; color: var(--accent); flex: none; font-variant-numeric: tabular-nums; }
    .top-songs .cover { width: 40px; height: 40px; border-radius: 8px; }
    .top-songs .plays {
      flex: none;
      padding: 2px 8px;
      border-radius: 999px;
      background: linear-gradient(160deg var(--in-oklab), rgba(255, 255, 255, .11), rgba(255, 255, 255, .04));
      border: 1px solid rgba(255, 255, 255, .12);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, .18);
      font-size: .76rem;
      opacity: .9;
      font-variant-numeric: tabular-nums;
    }
    /* Trend badges in the /music top lists */
    .top-songs .trend { flex: none; font-size: .7rem; font-weight: 700; font-variant-numeric: tabular-nums; }
    .top-songs .trend.up { color: #7fe3a8; }
    .top-songs .trend.down { color: #ff9d9d; opacity: .85; }
    .top-songs .trend.new { padding: 1px 6px; border-radius: 999px; background: var(--accent); color: var(--accent-ink); font-size: .6rem; letter-spacing: .05em; }

    /* /music: range tabs, number tiles, bar charts, two-column top lists */
    .tabs { display: flex; flex-wrap: wrap; justify-content: center; gap: 6px; margin-top: 20px; }
    .tabs a {
      position: relative;
      padding: 8px 15px;
      border-radius: 999px;
      color: var(--text);
      text-decoration: none;
      font-size: .88rem;
      background: var(--glass-sheen), var(--surface);
      border: 0;
      box-shadow: var(--shadow-pill);
      -webkit-backdrop-filter: var(--blur-soft);
      backdrop-filter: var(--blur-soft);
      transition: transform .18s var(--ease), scale .14s var(--ease), background-color .18s ease, box-shadow .18s ease;
    }
    .tabs a:hover, .tabs a:focus-visible { background: var(--glass-sheen), var(--surface-hover); transform: translateY(-1px); box-shadow: var(--shadow-card-hover); }
    .tabs a:active { scale: .96; }
    .tabs a[aria-current="page"] { background: linear-gradient(155deg var(--in-oklab), color-mix(in oklab, #ffffff 20%, var(--accent)), var(--accent)); color: var(--accent-ink); font-weight: 600; box-shadow: 0 6px 20px color-mix(in oklab, var(--accent) 34%, transparent), inset 0 1px 0 rgba(255, 255, 255, .45); }
    .tiles { width: 100%; display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 10px; margin-top: 20px; }
    .tile, .chart {
      position: relative;
      border-radius: var(--radius-lg);
      background: var(--glass-sheen), var(--surface);
      border: 0;
      box-shadow: var(--shadow-card);
      -webkit-backdrop-filter: var(--blur);
      backdrop-filter: var(--blur);
    }
    .tile { padding: 16px 18px; text-align: left; transition: transform .2s var(--ease); }
    .tile strong { display: block; font-size: clamp(1.1rem, 2.2vw, 1.38rem); font-weight: 800; letter-spacing: -.02em; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .tile span { font-size: .8rem; opacity: .7; }
    .chart { width: 100%; margin: 0; padding: 14px 16px 12px; }
    .y-title { text-align: left; font-size: .7rem; font-weight: 700; letter-spacing: .04em; opacity: .65; }
    /* y-axis | plot, then an empty cell | the x labels */
    .chart-grid { display: grid; grid-template-columns: var(--axis) 1fr; column-gap: 8px; margin-top: 8px; }
    .y-axis { position: relative; font-size: .7rem; opacity: .65; font-variant-numeric: tabular-nums; }
    .y-axis span { position: absolute; right: 0; bottom: var(--y); transform: translateY(50%); line-height: 1; }
    .plot { position: relative; height: 120px; }
    /* Room above the bars for their numbers; the axis starts at the same height. */
    .with-counts .plot { height: 132px; padding-top: 12px; }
    .with-counts .y-axis { margin-top: 12px; }
    .grid-lines { position: absolute; inset: 0; }
    .with-counts .grid-lines { top: 12px; }
    .grid-lines i { position: absolute; left: 0; right: 0; bottom: var(--y); border-top: 1px dashed rgba(255, 255, 255, .16); }
    .grid-lines i:first-child { border-top-style: solid; border-color: rgba(255, 255, 255, .3); }
    .bars { position: relative; display: flex; align-items: flex-end; gap: 3px; height: 100%; }
    .bar { position: relative; flex: 1; height: var(--h); min-height: 2px; border-radius: 4px 4px 0 0; background: linear-gradient(180deg, var(--accent), color-mix(in srgb, var(--accent) 45%, transparent)); opacity: .88; transition: opacity .15s ease; }
    .bar:hover { opacity: 1; }
    .bar b { position: absolute; bottom: 100%; left: 50%; transform: translateX(-50%); padding-bottom: 2px; font-size: .7rem; font-weight: 700; line-height: 1; white-space: nowrap; font-variant-numeric: tabular-nums; }
    .bar-labels { display: flex; gap: 3px; margin-top: 6px; font-size: .7rem; opacity: .65; font-variant-numeric: tabular-nums; }
    .bar-labels span { flex: 1; min-width: 0; text-align: center; white-space: nowrap; }
    .top-grid { width: 100%; display: grid; gap: 0 16px; }
    .top-grid section { min-width: 0; }
    @media (min-width: 640px) { .top-grid { grid-template-columns: 1fr 1fr; } }
    .top-grid .top-songs, .recent { width: 100%; }
    .empty-note { margin-top: 20px; opacity: .75; }
    .credit { margin-top: 32px; font-size: .8rem; opacity: .6; }
    .credit a { color: inherit; }
    .credit a:hover, .credit a:focus-visible { color: var(--accent); }
    /* /music: links to the year in review, outlined in the accent colour */
    .review-links a { font-weight: 600; }
    .review-links a:hover, .review-links a:focus-visible { background: linear-gradient(155deg var(--in-oklab), color-mix(in oklab, #ffffff 20%, var(--accent)), var(--accent)); color: var(--accent-ink); box-shadow: 0 6px 20px color-mix(in oklab, var(--accent) 34%, transparent), inset 0 1px 0 rgba(255, 255, 255, .45); }
    .review-links + .tabs { margin-top: 10px; }
    /* /music/artist/<name>: "More on VocaDB ↗" under the artist's name */
    .vocadb-link { margin-top: 6px; color: var(--accent); font-size: .9rem; font-weight: 600; text-decoration: none; }
    .vocadb-link:hover, .vocadb-link:focus-visible { text-decoration: underline; }
    /* Voices list: names that link to the voice's page */
    a.voice-name { color: inherit; text-decoration: none; }
    a.voice-name:hover, a.voice-name:focus-visible { color: var(--accent); text-decoration: underline; }
    /* /music/song/<artist>/<track>: cover, artist, links and labels (voices, genres, year) */
    .song-cover { width: 120px; height: 120px; margin-top: 18px; border-radius: 10px; object-fit: cover; box-shadow: 0 8px 30px rgba(0, 0, 0, .4); }
    .song-artist { color: var(--text); opacity: .8; font-size: 1rem; text-decoration: none; }
    .song-artist:hover, .song-artist:focus-visible { color: var(--accent); opacity: 1; }
    .song-links { display: flex; flex-wrap: wrap; justify-content: center; gap: 4px 18px; margin: 0; }
    .tags { display: flex; flex-wrap: wrap; justify-content: center; gap: 6px; margin: 14px 0 0; }
    .tags a, .tags span {
      position: relative;
      padding: 4px 12px;
      border-radius: 999px;
      font-size: .8rem;
      color: var(--text);
      text-decoration: none;
      background: var(--glass-sheen), var(--surface);
      border: 0;
      box-shadow: var(--shadow-pill);
      -webkit-backdrop-filter: var(--blur-soft);
      backdrop-filter: var(--blur-soft);
      transition: transform .18s var(--ease), scale .14s var(--ease), background-color .18s ease, box-shadow .18s ease, color .18s ease;
    }
    .tags a { font-weight: 600; }
    .tags a:hover, .tags a:focus-visible { background: linear-gradient(155deg var(--in-oklab), color-mix(in oklab, #ffffff 20%, var(--accent)), var(--accent)); color: var(--accent-ink); transform: translateY(-1px); box-shadow: 0 6px 20px color-mix(in oklab, var(--accent) 34%, transparent), inset 0 1px 0 rgba(255, 255, 255, .45); }
    .tags a:active { scale: .96; }
    /* five tiles of very different widths (numbers, duration, dates): size each tile to its content so text never overflows */
    .artist-tiles { display: flex; flex-wrap: wrap; }
    .artist-tiles > .tile { flex: 1 0 auto; padding: 16px 14px; }
    .artist-tiles strong { font-size: 1.15rem; }
    @media (max-width: 639px) {
      .artist-tiles > .tile { padding: 12px 12px; }
    }
    /* /music/<year>: highlight tiles carry words ("Nov", "Sunday") rather than big numbers */
    .highlights strong { font-size: 1.25rem; }
    /* six of them: 3 × 2 on wide screens (instead of 5 + 1), 2 × 3 on phones */
    @media (min-width: 640px) { .highlights { grid-template-columns: repeat(3, 1fr); } }
    /* Heatmap: weekday names, then 24 square cells per row; hour labels every 3 hours below */
    .heat-grid { display: grid; grid-template-columns: 3ch repeat(24, 1fr); gap: 2px; align-items: center; }
    .heat-grid i, .heat-legend i {
      display: block;
      aspect-ratio: 1;
      border-radius: 3px;
      background: color-mix(in srgb, var(--accent) calc(var(--a) * 100%), rgba(255, 255, 255, .07));
    }
    .heat-day { font-size: .7rem; opacity: .65; text-align: left; line-height: 1; }
    .heat-grid > span:nth-last-child(-n + 8) { grid-column: span 3; font-size: .7rem; opacity: .65; text-align: left; margin-top: 4px; font-variant-numeric: tabular-nums; }
    .heat-legend { display: flex; align-items: center; justify-content: flex-end; gap: 3px; margin-top: 8px; font-size: .7rem; opacity: .75; }
    .heat-legend i { width: 10px; }
    /* GitHub-style 365/366-day heatmap on /music/<year> */
    .cal-heatmap { min-width: 0; max-width: 100%; }
    .cal-scroll { overflow-x: auto; max-width: 100%; padding-bottom: 4px; }
    .cal-inner { display: inline-flex; flex-direction: column; gap: 4px; min-width: max-content; }
    .cal-months {
      display: grid;
      grid-template-columns: repeat(var(--cols, 53), 10px);
      gap: 2px;
      margin-left: 3ch;
      padding-left: 6px;
      font-size: .68rem;
      opacity: .68;
      line-height: 1.1;
    }
    .cal-months span { white-space: nowrap; }
    .cal-body { display: flex; gap: 6px; align-items: stretch; }
    .cal-days {
      display: grid;
      grid-template-rows: repeat(7, 10px);
      gap: 2px;
      width: 3ch;
      font-size: .66rem;
      opacity: .62;
      line-height: 10px;
      text-align: left;
    }
    .cal-grid {
      display: grid;
      grid-auto-flow: column;
      grid-template-rows: repeat(7, 10px);
      grid-auto-columns: 10px;
      gap: 2px;
    }
    .cal-grid i {
      display: block;
      width: 10px;
      height: 10px;
      border-radius: 2px;
      background: color-mix(in srgb, var(--accent) calc(var(--a) * 100%), rgba(255, 255, 255, .07));
    }
    .cal-grid i.cal-pad { background: transparent; }
    /* Voices: name, bar (share of the most played voice), plays */
    .voice-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
    .voice-list li { display: grid; grid-template-columns: minmax(7rem, 32%) 1fr auto; align-items: center; gap: 10px; font-size: .9rem; }
    .voice-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; text-align: left; }
    .voice-bar { height: 10px; border-radius: 5px; background: rgba(255, 255, 255, .07); overflow: hidden; }
    .voice-bar i { display: block; height: 100%; width: var(--w); border-radius: 5px; background: linear-gradient(90deg, color-mix(in srgb, var(--accent) 60%, transparent), var(--accent)); }
    .voice-plays { font-variant-numeric: tabular-nums; opacity: .75; font-size: .85rem; min-width: 3ch; text-align: right; }
    .voice-note { margin-top: 10px; font-size: .75rem; opacity: .65; text-align: right; }
    .voice-note a { color: inherit; }
    /* under the release years chart */
    .oldest-song { margin-top: 8px; font-size: .85rem; opacity: .8; }
    .oldest-song a { color: inherit; font-weight: 600; }
    .oldest-song a:hover, .oldest-song a:focus-visible { color: var(--accent); }
    /* "A year ago this week": date range and plays under the heading, list as wide as the others */
    .year-ago-note { margin: 2px 0 6px; font-size: .8rem; opacity: .7; }
    .top-songs.year-ago { width: 100%; }
    /* "🔥 13 days in a row" under "Top songs this week" */
    .streak {
      position: relative;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      align-self: center;
      margin: 2px 0 0;
      padding: 4px 12px;
      border-radius: 999px;
      font-size: .8rem;
      font-weight: 600;
      opacity: .94;
      background: var(--glass-sheen), var(--surface);
      border: 0;
      box-shadow: var(--shadow-pill);
      -webkit-backdrop-filter: var(--blur-soft);
      backdrop-filter: var(--blur-soft);
    }
    /* "All music stats" as the last row of the top songs box, set off by a line */
    .top-songs li.more { margin-top: 4px; padding-top: 4px; border-top: 1px solid rgba(255, 255, 255, .14); }
    .top-songs li.more a { justify-content: center; padding: 8px 10px; font-size: .85rem; font-weight: 600; opacity: .85; border-radius: 10px; }
    .top-songs li.more a:hover, .top-songs li.more a:focus-visible { opacity: 1; color: var(--accent); }

    /* Fortnite box on the start page: four numbers, the season line and the link to /fortnite */
    .fn-box {
      position: relative;
      padding: 14px 12px 8px;
      border-radius: var(--radius-lg);
      background: var(--glass-sheen), var(--surface);
      border: 0;
      box-shadow: var(--shadow-card);
      -webkit-backdrop-filter: var(--blur);
      backdrop-filter: var(--blur);
    }
    .fn-mini { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; }
    .fn-mini > div { padding: 10px 6px; border-radius: 12px; background: linear-gradient(160deg var(--in-oklab), rgba(255, 255, 255, .09), rgba(255, 255, 255, .03)); border: 1px solid rgba(255, 255, 255, .11); box-shadow: inset 0 1px 0 rgba(255, 255, 255, .18); }
    .fn-mini strong { display: block; font-size: 1.2rem; font-weight: 800; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .fn-mini span { font-size: .75rem; opacity: .72; }
    .fn-season { margin: 4px 0 2px; font-size: .85rem; opacity: .8; }
    /* "Lifetime" / "This season" above each row of numbers; the second one set off by a line */
    .fn-row-label { margin: 0 0 6px; font-size: .7rem; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; opacity: .65; }
    .fn-mini + .fn-row-label { margin-top: 12px; padding-top: 12px; border-top: 1px solid rgba(255, 255, 255, .1); }
    .fn-more {
      display: block;
      margin-top: 10px;
      padding: 9px 10px;
      border-top: 1px solid rgba(255, 255, 255, .12);
      border-radius: 10px;
      color: var(--text);
      text-decoration: none;
      font-size: .85rem;
      font-weight: 600;
      opacity: .85;
      transition: background-color .18s ease, color .18s ease;
    }
    .fn-more:hover, .fn-more:focus-visible { opacity: 1; color: var(--accent); background: rgba(255, 255, 255, .07); }
    /* /fortnite: 4 × 2 tiles on wide screens, the modes as a table */
    @media (min-width: 640px) { .fn-tiles { grid-template-columns: repeat(4, 1fr); } }
    .fn-tiles strong { font-size: 1.3rem; }
    .fn-modes { overflow-x: auto; }
    .fn-modes table { width: 100%; border-collapse: collapse; font-size: .9rem; font-variant-numeric: tabular-nums; }
    .fn-modes th, .fn-modes td { padding: 6px 8px; text-align: right; white-space: nowrap; }
    .fn-modes th:first-child { text-align: left; }
    .fn-modes thead th { font-size: .72rem; font-weight: 700; letter-spacing: .05em; text-transform: uppercase; opacity: .68; }
    .fn-modes tbody tr { transition: background-color .15s ease; }
    .fn-modes tbody tr:hover { background: rgba(255, 255, 255, .05); }
    .fn-modes tbody tr + tr { border-top: 1px solid rgba(255, 255, 255, .1); }
    /* Year recap (/fortnite?window=2026): the Wrapped layout and type, in the colors of the rest of the
       site – a glass panel like the other boxes, highlights in the accent color. */
    .fn-wrap {
      position: relative;
      overflow: hidden;
      box-sizing: border-box;
      width: 100%;
      margin-top: 20px;
      padding: 30px 26px 30px;
      text-align: left;
      border-radius: var(--radius-lg);
      border: 0;
      background: var(--glass-sheen), var(--surface);
      box-shadow: var(--shadow-card);
      -webkit-backdrop-filter: var(--blur);
      backdrop-filter: var(--blur);
    }
    .fn-wrap-head { display: flex; justify-content: space-between; align-items: center; gap: 12px 24px; flex-wrap: wrap; }
    .fn-wrap-title {
      display: flex;
      flex-direction: column;
      margin: 0;
      font-size: clamp(1.45rem, 4.4vw, 2.35rem);
      font-weight: 900;
      line-height: 1.12;
      letter-spacing: .01em;
      text-transform: uppercase;
      text-shadow: 0 2px 12px rgba(0, 0, 0, .3);
    }
    .fn-wrap-name { color: var(--accent); text-transform: none; }
    .fn-wrap-big { margin: 0 auto; text-align: center; }
    .fn-wrap-big strong { display: block; font-size: clamp(3rem, 10vw, 5rem); font-weight: 900; line-height: 1; letter-spacing: -.02em; color: var(--accent); text-shadow: 0 4px 18px rgba(0, 0, 0, .3); font-variant-numeric: tabular-nums; }
    .fn-wrap-big span { display: block; margin-top: 4px; font-size: clamp(1.05rem, 3vw, 1.6rem); font-weight: 900; text-transform: uppercase; opacity: .55; }
    .fn-wrap-tiles { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin-top: 28px; }
    .fn-wrap-tile { padding: 20px 8px 18px; text-align: center; border-radius: 16px; background: linear-gradient(160deg var(--in-oklab), rgba(255, 255, 255, .09), rgba(255, 255, 255, .03)); border: 1px solid rgba(255, 255, 255, .11); box-shadow: inset 0 1px 0 rgba(255, 255, 255, .18); }
    .fn-wrap-tile strong { display: block; font-size: clamp(1.7rem, 5vw, 2.7rem); font-weight: 900; line-height: 1.05; font-variant-numeric: tabular-nums; }
    .fn-wrap-tile span { display: inline-flex; align-items: center; gap: 6px; margin-top: 6px; font-size: clamp(.72rem, 2vw, .95rem); font-weight: 800; letter-spacing: .02em; text-transform: uppercase; opacity: .6; }
    .fn-wrap-tile .icon { width: 1.15em; height: 1.15em; stroke-width: 2.4; color: var(--accent); }
    .fn-wrap-sub { margin: 34px 0 6px; text-align: center; font-size: 1.1rem; font-weight: 800; text-shadow: 0 2px 10px rgba(0, 0, 0, .4); }
    .fn-wrap-sub small { display: block; margin-top: 2px; font-size: .68rem; font-weight: 800; letter-spacing: .05em; text-transform: uppercase; opacity: .8; }
    .fn-wrap-seasons { display: grid; grid-template-columns: repeat(var(--n), minmax(0, 1fr)); gap: 10px; margin: 0; padding: 16px 2px 14px; list-style: none; }
    .fn-wrap-seasons li { min-width: 0; }
    .fn-wrap-card { position: relative; display: block; color: inherit; text-decoration: none; transition: transform .2s ease; }
    .fn-wrap-card:hover, .fn-wrap-card:focus-visible { transform: translateY(-3px); }
    .fn-wrap-card:hover .fn-wrap-art, .fn-wrap-card:focus-visible .fn-wrap-art { box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent) 70%, transparent); }
    .fn-wrap-art {
      position: relative;
      display: flex;
      flex-direction: column;
      justify-content: flex-end;
      align-items: center;
      overflow: hidden;
      aspect-ratio: 3 / 4;
      padding: 12px 8px 26px;
      text-align: center;
      border-radius: 10px;
      container-type: inline-size;
      background:
        radial-gradient(100% 60% at 50% 0%, color-mix(in srgb, var(--accent) 32%, transparent), transparent 75%),
        rgba(255, 255, 255, .07);
      box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .12);
      transition: box-shadow .2s ease;
    }
    .fn-wrap-art::before {
      content: attr(data-mark);
      position: absolute;
      top: 8%;
      left: 0;
      right: 0;
      font-size: 34cqi;
      font-weight: 900;
      font-style: italic;
      letter-spacing: -.03em;
      color: var(--accent);
      opacity: .4;
    }
    .fn-wrap-art strong {
      position: relative;
      font-size: min(14.5cqi, calc(128cqi / var(--len, 8)));
      font-weight: 900;
      font-style: italic;
      line-height: 1.02;
      text-transform: uppercase;
      text-wrap: balance;
      text-shadow: 0 2px 0 rgba(0, 0, 0, .35), 0 0 16px rgba(0, 0, 0, .35);
    }
    .fn-wrap-art small { position: relative; margin-top: 5px; font-size: 7cqi; font-weight: 700; letter-spacing: .05em; text-transform: uppercase; opacity: .85; }
    .fn-wrap-pct, .fn-wrap-pill { position: absolute; left: 50%; transform: translateX(-50%); z-index: 1; white-space: nowrap; border-radius: 999px; box-shadow: 0 3px 10px rgba(0, 0, 0, .35); }
    .fn-wrap-pct { top: -13px; padding: 3px 14px; font-size: 1rem; font-weight: 900; background: var(--accent); color: var(--accent-ink); }
    .fn-wrap-pill { bottom: -11px; padding: 3px 12px; font-size: .72rem; font-weight: 800; text-transform: uppercase; color: var(--text); background: color-mix(in srgb, var(--accent) 22%, rgba(0, 0, 0, .65)); border: 1px solid color-mix(in srgb, var(--accent) 55%, transparent); }
    /* Phones: like the square recap image – everything on one screen, tiles and cards in one row each. */
    @media (max-width: 600px) {
      .fn-wrap { margin-top: 14px; padding: 18px 12px 16px; }
      .fn-wrap-head { flex-wrap: nowrap; gap: 8px; }
      .fn-wrap-title { font-size: clamp(1rem, 5vw, 1.35rem); }
      .fn-wrap-big { margin: 0; }
      .fn-wrap-big strong { font-size: clamp(2rem, 11vw, 2.9rem); }
      .fn-wrap-big span { font-size: clamp(.7rem, 3.4vw, .95rem); }
      .fn-wrap-tiles { gap: 6px; margin-top: 16px; }
      .fn-wrap-tile { padding: 10px 2px 9px; border-radius: 10px; }
      .fn-wrap-tile strong { font-size: clamp(1.05rem, 5.6vw, 1.5rem); }
      .fn-wrap-tile span { gap: 3px; margin-top: 3px; font-size: clamp(.48rem, 2.3vw, .62rem); letter-spacing: 0; }
      .fn-wrap-sub { margin: 18px 0 2px; font-size: .92rem; }
      .fn-wrap-sub small { font-size: .58rem; }
      .fn-wrap-seasons { gap: 6px; padding: 13px 0 10px; }
      .fn-wrap-art { padding: 6px 3px 14px; border-radius: 7px; }
      .fn-wrap-art small { display: none; }
      .fn-wrap-art strong { font-size: min(19cqi, calc(124cqi / var(--len, 8))); }
      .fn-wrap-pct { top: -10px; padding: 1px 7px; font-size: clamp(.62rem, 3vw, .8rem); }
      .fn-wrap-pill { bottom: -8px; padding: 1px 7px; font-size: clamp(.5rem, 2.4vw, .62rem); }
      .fn-wrap-pill-word { display: none; }
    }
    .fn-built { margin-top: 4px; font-size: .72rem; opacity: .6; }
    .fn-years tbody th a { color: var(--accent); font-weight: 600; text-decoration: none; }
    .fn-years tbody th a:hover, .fn-years tbody th a:focus-visible, .fn-years tbody th a[aria-current="page"] { text-decoration: underline; }
    .fn-sum { margin-top: 8px; }
    .fn-sum a { color: inherit; }
    /* /fortnite: "Past seasons" menu next to the tabs, styled like them; the list drops down */
    .fn-tabs { position: relative; z-index: 5; }
    .season-menu { position: relative; }
    .season-menu summary {
      position: relative;
      list-style: none;
      cursor: pointer;
      padding: 8px 15px;
      border-radius: 999px;
      font-size: .88rem;
      background: var(--glass-sheen), var(--surface);
      border: 0;
      box-shadow: var(--shadow-pill);
      -webkit-backdrop-filter: var(--blur-soft);
      backdrop-filter: var(--blur-soft);
      transition: background-color .18s ease, box-shadow .18s ease, transform .18s var(--ease);
    }
    .season-menu summary::-webkit-details-marker { display: none; }
    .season-menu summary:hover, .season-menu summary:focus-visible, .season-menu[open] summary { background: var(--glass-sheen), var(--surface-hover); transform: translateY(-1px); box-shadow: var(--shadow-card-hover); }
    .season-menu summary[aria-current="page"] { background: linear-gradient(155deg var(--in-oklab), color-mix(in oklab, #ffffff 20%, var(--accent)), var(--accent)); color: var(--accent-ink); font-weight: 600; box-shadow: 0 6px 20px color-mix(in oklab, var(--accent) 34%, transparent), inset 0 1px 0 rgba(255, 255, 255, .45); }
    .season-list {
      position: absolute;
      top: calc(100% + 6px);
      right: 0;
      min-width: 220px;
      max-height: min(360px, 60vh);
      overflow-y: auto;
      margin: 0;
      padding: 6px;
      list-style: none;
      text-align: left;
      border-radius: var(--radius);
      background: var(--glass-sheen), rgba(8, 15, 29, .88);
      border: 1px solid rgba(255, 255, 255, .24);
      box-shadow: var(--shadow-card-hover);
      -webkit-backdrop-filter: var(--blur);
      backdrop-filter: var(--blur);
    }
    .season-list a {
      display: flex;
      justify-content: space-between;
      gap: 12px;
      padding: 7px 10px;
      border-radius: calc(var(--radius) - 6px);
      color: var(--text);
      text-decoration: none;
      font-size: .9rem;
      white-space: nowrap;
      /* not the pill look of the tabs around it */
      background: none;
      border: 0;
    }
    .season-list a small { opacity: .6; font-variant-numeric: tabular-nums; }
    .season-list a:hover, .season-list a:focus-visible { background: rgba(255, 255, 255, .1); }
    .season-list a[aria-current="page"] { background: rgba(255, 255, 255, .08); border: 0; color: var(--accent); font-weight: 600; }
    /* Input devices: one grid for all rows (subgrid), so the name column is as wide as the longest
       name ("Keyboard & mouse") and every bar starts and ends at the same place */
    .fn-inputs .voice-list { display: grid; grid-template-columns: max-content 1fr auto; gap: 6px 10px; }
    .fn-inputs .voice-list li { grid-column: 1 / -1; grid-template-columns: subgrid; }
    /* Phones: the six columns of the modes table fit without scrolling sideways */
    @media (max-width: 520px) {
      .fn-modes { padding-left: 6px; padding-right: 6px; }
      .fn-modes table { font-size: .8rem; }
      .fn-modes th, .fn-modes td { padding: 6px 4px; }
      .fn-modes thead th { font-size: .65rem; white-space: normal; }
      .fn-modes tbody th { white-space: normal; }
    }
    .fn-recent .fn-win .now-title { color: var(--accent); }
    .fn-switches { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
    .fn-live {
      position: relative;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 7px 14px;
      border-radius: 999px;
      color: var(--text);
      font: inherit;
      font-size: .85rem;
      background: var(--glass-sheen), var(--surface);
      border: 0;
      box-shadow: var(--shadow-pill);
      -webkit-backdrop-filter: var(--blur-soft);
      backdrop-filter: var(--blur-soft);
      cursor: pointer;
      transition: background-color .18s ease, box-shadow .18s ease, transform .18s var(--ease), scale .14s var(--ease);
    }
    .fn-live[hidden] { display: none; }
    .fn-live:hover, .fn-live:focus-visible { background: var(--glass-sheen), var(--surface-hover); transform: translateY(-1px); box-shadow: var(--shadow-card-hover); }
    .fn-live:active { scale: .96; }
    .fn-live:disabled { opacity: .6; cursor: progress; }
    .fn-live-dot { width: 8px; height: 8px; border-radius: 50%; background: rgba(255, 255, 255, .45); }
    .fn-live[aria-pressed="true"] { background: linear-gradient(155deg var(--in-oklab), color-mix(in oklab, var(--accent) 18%, rgba(255, 255, 255, .08)), transparent), var(--surface); box-shadow: var(--shadow-pill), 0 0 18px color-mix(in oklab, var(--accent) 18%, transparent); }
    .fn-live[aria-pressed="true"] .fn-live-dot { background: var(--accent); animation: fn-pulse 2s ease-in-out infinite; }
    .fn-live.fn-fast-auto { cursor: default; } /* on by itself while Fortnite is in the Discord status */
    .fn-recent-list { width: 100%; }
    .fn-runs { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 10px; }
    .fn-run {
      position: relative;
      flex: 1 1 200px;
      display: flex;
      flex-direction: column;
      gap: 2px;
      padding: 12px 16px;
      border-radius: var(--radius-lg);
      background: var(--glass-sheen), var(--surface);
      border: 0;
      box-shadow: var(--shadow-card);
      -webkit-backdrop-filter: var(--blur);
      backdrop-filter: var(--blur);
    }
    .fn-run strong { font-size: 1.15rem; }
    .fn-run span { font-size: .8rem; opacity: .75; }
    .fn-run-live { box-shadow: var(--shadow-card), 0 0 22px color-mix(in oklab, var(--accent) 18%, transparent); }
    .fn-run-live strong { color: var(--accent); }
    .fn-recent li.fn-new .top-row { animation: fn-new 2.4s ease-out; }
    @keyframes fn-pulse { 50% { opacity: .35; } }
    @keyframes fn-new { from { background: color-mix(in srgb, var(--accent) 35%, transparent); } }
    @media (prefers-reduced-motion: reduce) {
      .fn-live[aria-pressed="true"] .fn-live-dot, .fn-recent li.fn-new .top-row { animation: none; }
    }

    /* Retro visitor counter */
    .counter { margin-top: 40px; display: flex; flex-direction: column; align-items: center; gap: 6px; }
    .counter + footer { margin-top: 18px; }
    .counter-label { font-family: "VT323", ui-monospace, monospace; font-size: 1.05rem; letter-spacing: .06em; opacity: .75; }
    .counter-digits {
      position: relative;
      display: inline-flex;
      gap: 3px;
      padding: 7px;
      border-radius: 12px;
      background: var(--glass-sheen), rgba(6, 11, 22, .56);
      border: 0;
      box-shadow: var(--shadow-pill), inset 0 2px 8px rgba(0, 0, 0, .45);
      -webkit-backdrop-filter: var(--blur-soft);
      backdrop-filter: var(--blur-soft);
    }
    .counter-digits span {
      width: 1.35rem;
      padding: 1px 0 0;
      border-radius: 3px;
      background: linear-gradient(#111 0 50%, #1c1c1c 50% 100%);
      color: var(--accent);
      font: 1.6rem/1.1 "VT323", ui-monospace, monospace;
      text-align: center;
      text-shadow: 0 0 6px var(--accent);
    }

    /* Color theme picker (top right) – collapsible liquid glass pill */
    .themes {
      position: fixed;
      top: 14px;
      right: 14px;
      z-index: 15;
      display: flex;
      align-items: center;
      gap: 0;
      padding: 6px;
      border-radius: 999px;
      background: var(--glass-sheen), rgba(8, 15, 29, .56);
      border: 0;
      box-shadow: var(--shadow-pill);
      -webkit-backdrop-filter: var(--blur);
      backdrop-filter: var(--blur);
      transition: padding .24s var(--ease), gap .24s var(--ease), box-shadow .24s var(--ease), background-color .2s ease;
    }
    .themes[data-open="true"] {
      gap: 8px;
      padding: 6px 8px 6px 10px;
      box-shadow: var(--shadow-card-hover);
    }
    .theme-toggle {
      position: relative;
      display: grid;
      place-items: center;
      width: 26px;
      height: 26px;
      padding: 0;
      border-radius: 50%;
      border: 0;
      background: transparent;
      color: var(--text);
      cursor: pointer;
      flex: none;
      transition: transform .18s var(--ease), scale .14s var(--ease), background-color .18s ease;
    }
    .theme-toggle:hover { transform: scale(1.08); }
    .themes[data-open="true"] .theme-toggle { background: rgba(255, 255, 255, .10); }
    .themes[data-open="true"] .theme-toggle:hover { background: rgba(255, 255, 255, .18); }
    .theme-toggle:active { scale: .92; }
    .theme-toggle:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
    .theme-dot, .theme-close {
      grid-area: 1 / 1;
      transition: opacity .18s ease, transform .2s var(--ease);
    }
    .theme-dot {
      display: block;
      width: 22px;
      height: 22px;
      border-radius: 50%;
      background: radial-gradient(circle at 32% 30%, color-mix(in oklab, #ffffff 48%, var(--accent)), var(--accent) 58%, color-mix(in oklab, #000000 22%, var(--accent)));
      border: 2px solid rgba(255, 255, 255, .88);
      box-shadow: 0 2px 8px rgba(0, 0, 0, .34), 0 0 12px color-mix(in oklab, var(--accent) 42%, transparent);
    }
    .theme-close {
      width: 14px;
      height: 14px;
      opacity: 0;
      transform: rotate(-45deg) scale(.6);
    }
    .themes[data-open="true"] .theme-dot { opacity: 0; transform: scale(.5); }
    .themes[data-open="true"] .theme-close { opacity: .9; transform: rotate(0) scale(1); }
    .theme-swatches {
      display: flex;
      align-items: center;
      gap: 6px;
      max-width: 0;
      opacity: 0;
      overflow: hidden;
      pointer-events: none;
      transform: translateX(8px);
      transition: max-width .28s var(--ease), opacity .2s ease, transform .24s var(--ease);
    }
    .themes[data-open="true"] .theme-swatches {
      max-width: 260px;
      opacity: 1;
      pointer-events: auto;
      transform: translateX(0);
    }
    .swatch {
      width: 21px;
      height: 21px;
      padding: 0;
      flex: none;
      border-radius: 50%;
      border: 2px solid rgba(255, 255, 255, .55);
      background: radial-gradient(circle at 32% 30%, color-mix(in oklab, #ffffff 38%, var(--c)), var(--c) 62%, color-mix(in oklab, #000000 22%, var(--c)));
      cursor: pointer;
      transition: transform .16s var(--ease), border-color .15s ease, box-shadow .16s ease;
    }
    @media (max-width: 480px) {
      .themes { top: 12px; right: 12px; gap: 5px; }
      .themes[data-open="true"] { padding: 5px 8px; }
      .swatch { width: 19px; height: 19px; }
    }
    .swatch:hover { transform: scale(1.14); border-color: rgba(255, 255, 255, .9); }
    .swatch[aria-pressed="true"] { border-color: #fff; box-shadow: 0 0 0 2px var(--c), 0 0 10px var(--c); }
    .swatch:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }

    /* Easter egg: falling leeks */
    .leek {
      position: fixed;
      top: -90px;
      z-index: 20;
      pointer-events: none; /* width is set per sprite */
      animation: leek-fall var(--fall) cubic-bezier(.35, 0, .65, 1) forwards;
    }
    .leek svg { display: block; width: 100%; filter: drop-shadow(3px 3px 0 rgba(0, 0, 0, .3)); }
    @keyframes leek-fall {
      to { translate: var(--drift) calc(100vh + 120px); rotate: var(--spin); }
    }
    /* Loader: avatar with a spinning ring, shown until everything has loaded */
    .loader {
      position: fixed;
      inset: 0;
      z-index: 10;
      display: grid;
      place-items: center;
      background: var(--bg-color);
      transition: opacity .6s ease, visibility .6s;
    }
    .loader-ring {
      position: relative;
      width: 96px;
      height: 96px;
      transition: transform .6s cubic-bezier(.5, 0, .75, 0), opacity .5s ease;
    }
    .loader-ring::before {
      content: "";
      position: absolute;
      inset: -4px;
      border-radius: 50%;
      background: conic-gradient(from 0deg, transparent 0%, var(--accent) 75%, transparent 76%);
      -webkit-mask: radial-gradient(farthest-side, transparent calc(100% - 4px), #000 calc(100% - 3px));
      mask: radial-gradient(farthest-side, transparent calc(100% - 4px), #000 calc(100% - 3px));
      animation: spin .9s linear infinite;
    }
    .loader-ring::after {
      content: "";
      position: absolute;
      inset: -4px;
      border-radius: 50%;
      box-shadow: 0 0 40px var(--accent);
      opacity: .35;
      animation: glow 1.8s ease-in-out infinite;
    }
    .loader-ring img {
      width: 100%;
      height: 100%;
      border-radius: 50%;
      object-fit: cover;
      opacity: 0;
      transition: opacity .4s ease;
      animation: breathe 1.8s ease-in-out infinite;
    }
    /* Only show the avatar once it is complete, not while it is still drawing line by line */
    .loader-ring img.loaded { opacity: 1; }
    .ready .loader { opacity: 0; visibility: hidden; }
    .ready .loader-ring { transform: scale(1.6); opacity: 0; }

    /* Entrance: elements appear one after another once the page is ready.
       Use backwards (not forwards) so finished animations release translate/scale/rotate,
       which would otherwise keep a backdrop root on wrappers like .now, .tiles and .fn-runs
       and disable backdrop-filter on the glass cards inside them. */
    .entrance:not(.ready) [data-anim] { opacity: 0; }
    /* The background image fades in separately, only once it is fully loaded */
    .entrance::before { opacity: 0; }
    .entrance.ready.bg-ready::before { animation: bg-in 1.4s ease-out forwards; }
    .entrance.ready [data-anim="rise"] {
      animation: rise .7s cubic-bezier(.2, .8, .2, 1) backwards;
      animation-delay: calc(var(--i) * 70ms + 150ms);
    }
    .entrance.ready [data-anim="pop"] {
      animation: pop .5s cubic-bezier(.3, 1.6, .5, 1) backwards;
      animation-delay: calc(var(--i) * 70ms + 150ms);
    }
    .entrance.ready [data-anim="avatar"] {
      animation: avatar-in .8s cubic-bezier(.3, 1.4, .5, 1) backwards;
      animation-delay: 100ms;
    }

    /* Animate the individual translate/scale properties so hover transforms keep working */
    @keyframes spin { to { transform: rotate(1turn); } }
    @keyframes glow { 50% { opacity: .7; } }
    @keyframes breathe { 50% { scale: .98; } }
    @keyframes bg-in { from { opacity: 0; scale: 1.12; } to { opacity: 1; scale: 1; } }
    @keyframes rise { from { opacity: 0; translate: 0 18px; } to { opacity: 1; translate: 0 0; } }
    @keyframes pop { from { opacity: 0; scale: .3; } to { opacity: 1; scale: 1; } }
    @keyframes avatar-in { from { opacity: 0; scale: .6; rotate: -12deg; } to { opacity: 1; scale: 1; rotate: 0deg; } }

    @media (prefers-reduced-motion: reduce) {
      * { transition: none !important; }
      .loader { display: none; }
      .entrance [data-anim], .entrance::before { animation: none !important; opacity: 1 !important; }
    }
    /* Link to /admin while the owner is logged in (added by serve()) */
    .admin-chip {
      position: fixed; top: 14px; left: 14px; z-index: 20; padding: 8px 15px; border-radius: 999px;
      font-size: .8rem; font-weight: 600; color: var(--text); text-decoration: none;
      background: var(--glass-sheen), rgba(8, 15, 29, .52); border: 0;
      box-shadow: var(--shadow-pill);
      -webkit-backdrop-filter: var(--blur); backdrop-filter: var(--blur);
      transition: transform .2s var(--ease), scale .14s var(--ease), color .2s ease, box-shadow .2s ease;
    }
    .admin-chip:hover, .admin-chip:focus-visible { color: var(--accent); transform: translateY(-1px); box-shadow: var(--shadow-card-hover); }
    .admin-chip:active { scale: .96; }
    ${page.style ?? ""}
  </style>
  ${entrance ? `<noscript><style>
    .loader { display: none; }
    .entrance [data-anim], .entrance::before { opacity: 1; }
  </style></noscript>` : ""}
</head>
<body class="${esc(bodyClasses)}">
  ${loader ? `<div class="loader" aria-hidden="true">
    <div class="loader-ring">${AVATAR ? `<img src="${esc(safeUrl(AVATAR))}" alt="">` : ""}</div>
  </div>` : ""}
  ${themes.length > 1 ? `<div class="themes" data-open="false" role="group" aria-label="Color theme" hidden>
    <div class="theme-swatches" id="theme-swatches">
      ${themes.map((t) => `<button class="swatch" type="button" data-theme="${esc(t.name)}" style="--c:${css(t.accent)}" aria-label="${esc(t.name)}" title="${esc(t.name)}" aria-pressed="false"></button>`).join("\n      ")}
    </div>
    <button class="theme-toggle" type="button" aria-expanded="false" aria-controls="theme-swatches" aria-label="Change color theme" title="Color theme"><span class="theme-dot" aria-hidden="true"></span><svg class="theme-close" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8"/><path d="M12 4l-8 8"/></svg></button>
  </div>` : ""}
  <main${page.wide ? ' class="wide"' : ""}>${page.content(anim)}
  </main>
  ${themes.length > 1 ? `${scriptTag}
    (() => {
      // Collapsible liquid glass color theme picker; choice is saved in localStorage.
      const themes = ${jsonForScript(themeMap)};
      const picker = document.querySelector(".themes");
      const toggle = picker.querySelector(".theme-toggle");
      const root = document.documentElement;
      let current = null;
      try { current = localStorage.getItem("theme"); } catch {}
      if (!themes[current]) current = ${jsonForScript(themes[0].name)};
      const mark = () => picker.querySelectorAll(".swatch").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.theme === current)));
      const setOpen = (open) => {
        picker.dataset.open = String(open);
        toggle.setAttribute("aria-expanded", String(open));
      };
      toggle.addEventListener("click", (e) => {
        e.stopPropagation();
        setOpen(picker.dataset.open !== "true");
      });
      picker.addEventListener("click", (e) => {
        const button = e.target.closest(".swatch");
        if (!button || !themes[button.dataset.theme]) return;
        current = button.dataset.theme;
        root.style.setProperty("--accent", themes[current][0]);
        root.style.setProperty("--accent-ink", themes[current][1]);
        try { localStorage.setItem("theme", current); } catch {}
        mark();
        setOpen(false);
      });
      document.addEventListener("click", (e) => {
        if (picker.dataset.open === "true" && !picker.contains(e.target)) setOpen(false);
      });
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && picker.dataset.open === "true") { setOpen(false); toggle.focus(); }
      });
      mark();
      picker.hidden = false;
    })();
  </script>` : ""}
  ${scriptTag}
    // Subtle liquid glass specular highlight tracking pointer on hover-capable devices.
    if (matchMedia("(hover: hover) and (prefers-reduced-motion: no-preference)").matches) {
      document.addEventListener("pointermove", (e) => {
        const card = e.target.closest?.(".style-glass .link");
        if (!card) return;
        const r = card.getBoundingClientRect();
        card.style.setProperty("--mx", (e.clientX - r.left) + "px");
        card.style.setProperty("--my", (e.clientY - r.top) + "px");
      }, { passive: true });
    }
  </script>
  ${c.now && page.path === "/" ? `${scriptTag}
    (() => {
      // Keep the "right now" box fresh without reloading; pause while the tab is in the background.
      const box = document.querySelector(".now");
      if (!box) return;
      let timer = null;
      async function refresh() {
        try {
          const res = await fetch("/now", { cache: "no-store" });
          if (!res.ok) return;
          const html = (await res.text()).trim();
          if (html !== box.innerHTML.trim()) box.innerHTML = html;
        } catch {}
      }
      // The video position in the "Watching" row counts on every second between two refreshes.
      const clock = (ms) => {
        const s = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
        const sec = String(s % 60).padStart(2, "0");
        return h ? h + ":" + String(m).padStart(2, "0") + ":" + sec : m + ":" + sec;
      };
      const shownAt = new WeakMap();
      setInterval(() => {
        for (const el of box.querySelectorAll(".vt[data-run]")) {
          if (!shownAt.has(el)) shownAt.set(el, Date.now());
          const length = Number(el.dataset.dur);
          el.textContent = clock(Math.min(length, Number(el.dataset.pos) + Date.now() - shownAt.get(el))) + " / " + clock(length);
        }
      }, 1000);
      const start = () => { if (!timer) timer = setInterval(refresh, 30000); };
      const stop = () => { clearInterval(timer); timer = null; };
      document.addEventListener("visibilitychange", () => {
        if (document.hidden) stop(); else { refresh(); start(); }
      });
      if (!document.hidden) start();
    })();
  </script>` : ""}
  ${page.path === "/vpm" ? `${scriptTag}
    (() => {
      const btn = document.querySelector(".vpm-copy");
      const input = document.querySelector(".vpm-url");
      if (!btn || !input) return;
      btn.hidden = false;
      btn.addEventListener("click", async () => {
        const url = btn.dataset.url || input.value;
        try {
          await navigator.clipboard.writeText(url);
        } catch {
          input.select();
          document.execCommand("copy");
        }
        const orig = btn.textContent;
        btn.textContent = "Copied!";
        setTimeout(() => { btn.textContent = orig; }, 1600);
      });
    })();
  </script>` : ""}
  ${page.path === "/fortnite" ? `${scriptTag}
    (() => {
      // Auto-refresh of "Recent matches": while switched on (remembered in the browser), the list is
      // reloaded every minute from /fortnite/recent, paused while the tab is in the background.
      // New entries light up briefly.
      // The owner's "5-min checks" switch (fortnite.js): switched on, it is kept going by activity on
      // the page (clicks, keys, scrolling – reported at most every 10 minutes) and runs out 2 hours
      // after the last one; the label follows when that happens with the page open. While Fortnite
      // is in the Discord status (and 20 minutes after) the checks run anyway: the switch shows
      // "on (auto)" then and can't be switched off – asked once a minute while the tab is visible.
      const fast = document.querySelector(".fn-fast");
      if (fast) {
        let fastOn = fast.getAttribute("aria-pressed") === "true";
        let playing = false;
        let reported = Date.now(); // opening the page counted already
        let expiry = null;
        const fastLabel = (until) => {
          const shown = fastOn || playing;
          fast.setAttribute("aria-pressed", String(shown));
          fast.lastChild.textContent = !shown ? "5-min checks" : playing && !fastOn ? "5-min checks on (auto)" : "5-min checks on";
          fast.classList.toggle("fn-fast-auto", playing && !fastOn);
          const end = fastOn && until ? new Date(until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
          fast.title = playing && !fastOn
            ? "On by itself: Fortnite is in your Discord status (and stays on for 20 minutes after you stop)"
            : fastOn
            ? "Fortnite is checked every 5 minutes, also without the Discord status. Turns off at " + end + " unless you're active on the site – click to stop now" + (playing ? " (keeps running while Fortnite is in your Discord status)" : "")
            : "Check Fortnite every 5 minutes instead of hourly, e.g. when playing without the Discord status (only you see this)";
          clearTimeout(expiry);
          if (fastOn && until) expiry = setTimeout(() => send({}), Math.max(0, until - Date.now()) + 5000);
        };
        const send = async (body) => {
          try {
            const res = await fetch("/admin/fortnite/live", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
            const state = await res.json();
            if (!res.ok) throw new Error(state.error || String(res.status));
            fastOn = state.on;
            playing = state.playing === true;
            fastLabel(state.until);
          } catch (err) {
            fast.title = "Couldn't reach the site: " + err.message;
          }
        };
        fast.addEventListener("click", async () => {
          // Running by itself (Discord status): nothing to switch.
          if (playing && !fastOn) return;
          fast.disabled = true;
          reported = Date.now();
          await send({ on: !fastOn });
          fast.disabled = false;
        });
        // Follow the Discord status: ask now and once a minute while the tab is visible.
        let poll = null;
        const follow = () => { clearInterval(poll); poll = document.hidden ? null : setInterval(() => send({}), 60000); };
        document.addEventListener("visibilitychange", () => { if (!document.hidden) send({}); follow(); });
        send({});
        follow();
        const active = () => {
          if (!fastOn || Date.now() - reported < 600000) return;
          reported = Date.now();
          send({ touch: true });
        };
        for (const type of ["pointerdown", "keydown", "scroll", "focus"]) addEventListener(type, active, { passive: true });
        fastLabel(Number(fast.dataset.until) || null);
        fast.hidden = false;
      }
      const button = document.querySelector(".fn-auto");
      const list = document.querySelector(".fn-recent-list");
      if (!button || !list) return;
      let on = false;
      let timer = null;
      try { on = localStorage.getItem("fnAutoRefresh") === "1"; } catch {}
      const label = () => {
        button.setAttribute("aria-pressed", String(on));
        button.lastChild.textContent = on ? "Auto-refresh on" : "Auto-refresh";
        button.title = on ? "Checks for new matches every minute – click to stop" : "Check for new matches every minute";
      };
      async function refresh() {
        try {
          const res = await fetch("/fortnite/recent", { cache: "no-store" });
          if (!res.ok || res.redirected) return;
          const html = (await res.text()).trim();
          if (html === list.innerHTML.trim()) return;
          const seen = new Set([...list.querySelectorAll("li[data-at]")].map((li) => li.dataset.at));
          list.innerHTML = html;
          if (seen.size) list.querySelectorAll("li[data-at]").forEach((li) => { if (!seen.has(li.dataset.at)) li.classList.add("fn-new"); });
        } catch {}
      }
      const start = () => { if (on && !timer && !document.hidden) timer = setInterval(refresh, 60000); };
      const stop = () => { clearInterval(timer); timer = null; };
      button.addEventListener("click", () => {
        on = !on;
        try { localStorage.setItem("fnAutoRefresh", on ? "1" : "0"); } catch {}
        label();
        if (on) { refresh(); start(); } else stop();
      });
      document.addEventListener("visibilitychange", () => {
        if (document.hidden) stop(); else if (on) { refresh(); start(); }
      });
      label();
      button.hidden = false;
      if (on) { refresh(); start(); }
    })();
  </script>` : ""}
  ${c.easterEgg ? `${scriptTag}
    (() => {
      // Easter egg: Konami code (↑ ↑ ↓ ↓ ← → ← → B A) or three quick clicks on the avatar → leek rain + jingle.
      // Pixel art sprites (leek and Miku-style negi), each falling one picks one at random.
      const SPRITES = ${jsonForScript(LEEK_SPRITES)};
      let raining = false;

      // A short chiptune arpeggio, made on the fly with the Web Audio API (no sound file).
      function jingle() {
        try {
          const audio = new (window.AudioContext || window.webkitAudioContext)();
          const notes = [880, 1108.73, 1318.51, 1760, 1318.51, 1760];
          notes.forEach((freq, i) => {
            const start = audio.currentTime + i * 0.085;
            const osc = audio.createOscillator();
            const gain = audio.createGain();
            osc.type = i % 2 ? "triangle" : "square";
            osc.frequency.value = freq;
            gain.gain.setValueAtTime(0.06, start);
            gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.16);
            osc.connect(gain).connect(audio.destination);
            osc.start(start);
            osc.stop(start + 0.17);
          });
          setTimeout(() => audio.close(), 1200);
        } catch {}
      }

      function leekRain() {
        if (raining) return;
        raining = true;
        jingle();
        setTimeout(() => (raining = false), 5000);
        if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
        for (let i = 0; i < 36; i++) {
          const leek = document.createElement("div");
          leek.className = "leek";
          const [svg, width] = SPRITES[Math.floor(Math.random() * SPRITES.length)];
          leek.innerHTML = svg;
          leek.style.width = width + "px";
          leek.style.left = Math.random() * 100 + "vw";
          leek.style.setProperty("--fall", 2.2 + Math.random() * 2 + "s");
          leek.style.setProperty("--drift", (Math.random() - 0.5) * 160 + "px");
          leek.style.setProperty("--spin", (Math.random() - 0.5) * 1080 + "deg");
          leek.style.animationDelay = Math.random() * 1.2 + "s";
          leek.addEventListener("animationend", () => leek.remove());
          document.body.append(leek);
        }
      }

      const code = ["ArrowUp", "ArrowUp", "ArrowDown", "ArrowDown", "ArrowLeft", "ArrowRight", "ArrowLeft", "ArrowRight", "b", "a"];
      let pos = 0;
      addEventListener("keydown", (e) => {
        const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
        // A wrong key restarts the code; an extra ↑ keeps the two ↑ typed so far.
        pos = key === code[pos] ? pos + 1 : key === code[0] ? (pos === 2 ? 2 : 1) : 0;
        if (pos === code.length) { pos = 0; leekRain(); }
      });

      const avatar = document.querySelector(".avatar");
      let clicks = [];
      avatar?.addEventListener("click", () => {
        const now = Date.now();
        clicks = clicks.filter((t) => now - t < 700).concat(now);
        if (clicks.length >= 3) { clicks = []; leekRain(); }
      });
    })();
  </script>` : ""}
  ${entrance ? `${scriptTag}
    (() => {
      const body = document.body;
      const loaderImg = document.querySelector(".loader-ring img");
      if (loaderImg) {
        if (loaderImg.complete) loaderImg.classList.add("loaded");
        else loaderImg.addEventListener("load", () => loaderImg.classList.add("loaded"), { once: true });
      }
      // Fade the background in only once the image is fully decoded, even if that is after the loader.
      const bgImage = ${bg.image ? JSON.stringify(safeUrl(bg.image)).replace(/</g, "\\u003c") : "null"};
      const bgReady = () => body.classList.add("bg-ready");
      if (bgImage) {
        const img = new Image();
        img.src = bgImage;
        img.decode().then(bgReady, bgReady);
      } else {
        bgReady();
      }
      ${loader ? `// Show the loader for at least a moment so it doesn't just flash, but not forever on slow connections.
      const ready = () => body.classList.add("ready");
      const done = () => setTimeout(ready, Math.max(0, ${Number(animation.minDuration ?? 700)} - performance.now()));
      if (document.readyState === "complete") done(); else addEventListener("load", done);
      setTimeout(ready, ${Number(animation.maxDuration ?? 4000)});` : ""}
    })();
  </script>` : ""}
  ${page.script ? `${scriptTag}${page.script}</script>` : ""}
  ${page.externalScript ? `<script${nonce ? ` nonce="${nonce}"` : ""} src="${esc(safeUrl(page.externalScript))}" defer></script>` : ""}
</body>
</html>`;
}
