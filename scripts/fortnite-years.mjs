// Builds the link preview images of the Fortnite years (/fortnite?window=2026): the recap panel of
// the page as a 1080×1080 JPEG per year (on the site's blurred background, like the page), in public/generated/fortnite-years/<year>-<hash>.jpg, and
// the list of them in src/generated/fortnite-years.json ({ built: <time>, years: { "2026": "<hash>" } }).
// built is shown on the year pages and spaces out the automatic rebuilds (worker.js, rebuildYearImages).
// A real renderer (satori + resvg) is far too slow for the worker's 10 ms, but past years don't
// change, so they are drawn here at build time. The worker links an image only while its hash
// matches the year it would show now (fortnite-years.js, yearHash); a year that changed since the
// last build (a season archived) gets the stats card until the next deploy.
// The archived seasons live in D1 – the build reads them from the live site (/fortnite/archive.json).
// Anything going wrong here only means no images: an empty list is written and the build goes on.
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import satori from "satori";
import { Resvg } from "@resvg/resvg-js";
import sharp from "sharp";
import { fortniteYears, pastSeasonList, topSeasons, yearHash } from "../src/fortnite-years.js";

const root = new URL("../", import.meta.url);
const SITE = "https://mikubeam.de";
const OUT_DIR = new URL("public/generated/fortnite-years/", root);
const LIST = new URL("src/generated/fortnite-years.json", root);
const S = 1080;

const config = JSON.parse(await readFile(new URL("config.json", root), "utf8"));
const theme = config.theme ?? {};
const accent = /^#[0-9a-f]{6}$/i.test(theme.accent ?? "") ? theme.accent : "#39c5bb";
// Text on the accent color, as inkFor in worker.js: dark on light accents, white otherwise.
const accentInk = (() => {
  const channel = (i) => {
    const v = parseInt(accent.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5) > 0.5 ? "#1b1b1b" : "#ffffff";
})();
const family = theme.font && theme.font !== "system" ? theme.font : "Inter";
const owner = config.fortnite?.name;

// Google Fonts hands out TTF files (which satori needs) to clients without a browser user agent.
async function loadFont(weight, italic = false) {
  const axis = italic ? `ital,wght@1,${weight}` : `wght@${weight}`;
  const css = await (await fetch(`https://fonts.googleapis.com/css2?family=${encodeURIComponent(family)}:${axis}`)).text();
  const url = css.match(/src:\s*url\((https:\/\/fonts\.gstatic\.com\/[^)]+)\)/)?.[1];
  if (!url) throw new Error(`Font "${family}" (${weight}${italic ? " italic" : ""}) not found on Google Fonts`);
  return (await fetch(url)).arrayBuffer();
}

// The archived seasons from the live site; none on the first deploy (or when it can't be reached).
async function archive() {
  try {
    const res = await fetch(`${SITE}/fortnite/archive.json`, { signal: AbortSignal.timeout(10_000) });
    return res.ok ? (await res.json()).archive ?? [] : [];
  } catch {
    return [];
  }
}

// The site's background picture (config.background.image, a path in public/ or a URL), blurred and
// dimmed like behind the glass panels; without one the background color.
const publicDir = new URL("public/", root).href;
async function background() {
  const src = config.background?.image;
  if (!src) return null;
  let data;
  if (/^https?:/i.test(src)) {
    data = Buffer.from(await (await fetch(src)).arrayBuffer());
  } else {
    const target = new URL(`public/${src.replace(/^\/+/, "")}`, root);
    if (!target.href.startsWith(publicDir)) throw new Error(`Path escapes public/: ${src}`);
    data = await readFile(target);
  }
  const jpeg = await sharp(data).resize(S, S, { fit: "cover" }).modulate({ saturation: 1.18 }).blur(18).jpeg({ quality: 90 }).toBuffer();
  return `data:image/jpeg;base64,${jpeg.toString("base64")}`;
}

const h = (type, style, children = []) => ({ type, props: { style, children } });
const img = (src, size) => ({ type: "img", props: { src, width: size, height: size, style: { width: size, height: size } } });

// The icons of the page's tiles (Lucide shapes, as in worker.js).
const ICONS = {
  timer: '<line x1="10" y1="2" x2="14" y2="2"/><line x1="12" y1="14" x2="15" y2="11"/><circle cx="12" cy="14" r="8"/>',
  gamepad: '<line x1="6" y1="11" x2="10" y2="11"/><line x1="8" y1="9" x2="8" y2="13"/><line x1="15" y1="12" x2="15.01" y2="12"/><line x1="18" y1="10" x2="18.01" y2="10"/><path d="M17.32 5H6.68a4 4 0 0 0-3.98 3.59l-.9 7.4a2.5 2.5 0 0 0 2.5 2.81c.9 0 1.7-.45 2.2-1.2L8 16h8l1.5 1.6c.5.75 1.3 1.2 2.2 1.2a2.5 2.5 0 0 0 2.5-2.81l-.9-7.4A4 4 0 0 0 17.32 5z"/>',
  trophy: '<path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6"/><path d="M18 9h1.5a2.5 2.5 0 0 0 0-5H18"/><path d="M4 22h16"/><path d="M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22"/><path d="M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22"/><path d="M18 2H6v7a6 6 0 0 0 12 0V2Z"/>',
  crosshair: '<circle cx="12" cy="12" r="10"/><line x1="22" y1="12" x2="18" y2="12"/><line x1="6" y1="12" x2="2" y2="12"/><line x1="12" y1="6" x2="12" y2="2"/><line x1="12" y1="22" x2="12" y2="18"/>',
};
const icon = (name) => `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="${accent}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`).toString("base64")}`;

// As compactNumber in worker.js: 761, 1.8k, 12k.
function compact(n) {
  if (n < 1000) return String(n);
  const [value, unit] = n < 1e6 ? [n / 1e3, "k"] : [n / 1e6, "M"];
  return `${value < 10 ? value.toFixed(1).replace(/\.0$/, "") : Math.round(value)}${unit}`;
}

function tree(year, bg) {
  const o = year.overall;
  const hours = Math.round(o.minutes / 60);
  const rate = `${(o.matches ? (o.wins / o.matches) * 100 : 0).toFixed(1)}%`;
  const tile = (name, value, label) => h("div", {
    display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center",
    width: 220, height: 190, borderRadius: 26,
    backgroundColor: "rgba(255,255,255,0.06)",
    backgroundImage: "linear-gradient(160deg, rgba(255,255,255,0.11) 0%, rgba(255,255,255,0.02) 48%, rgba(255,255,255,0.04) 100%)",
    border: "1px solid rgba(255,255,255,0.17)",
    boxShadow: "0 10px 26px rgba(0,0,0,0.24)",
  }, [
    h("div", { fontSize: 78, fontWeight: 900, lineHeight: 1 }, value),
    h("div", { display: "flex", alignItems: "center", marginTop: 14, fontSize: 28, fontWeight: 800, color: "rgba(255,255,255,0.62)", letterSpacing: 0.5 }, [img(icon(name), 30), h("div", { marginLeft: 9 }, label.toUpperCase())]),
  ]);
  const cards = topSeasons(year).map((s) => {
    const big = (s.title || s.parts.short || s.name).toUpperCase();
    const longest = Math.max(6, ...big.split(/\s+/).map((w) => w.length));
    const pill = (pos, style, text) => h("div", { position: "absolute", left: 0, right: 0, ...pos, display: "flex", justifyContent: "center" }, [
      h("div", { display: "flex", borderRadius: 999, boxShadow: "0 3px 10px rgba(0,0,0,0.35)", ...style }, text),
    ]);
    return h("div", { display: "flex", position: "relative", width: 176, height: 236, margin: "0 9px" }, [
      h("div", {
        display: "flex", flexDirection: "column", justifyContent: "flex-end", alignItems: "center",
        width: 176, height: 236, boxSizing: "border-box", padding: "12px 8px 34px", borderRadius: 14, overflow: "hidden",
        backgroundColor: "rgba(8,15,29,0.46)",
        backgroundImage: `radial-gradient(circle at 50% 0%, ${accent}55 0%, transparent 70%), linear-gradient(160deg, rgba(255,255,255,0.10), transparent 48%)`,
        border: "1px solid rgba(255,255,255,0.20)",
        boxShadow: "0 12px 28px rgba(0,0,0,0.32)",
      }, [
        h("div", { position: "absolute", top: 26, left: 0, right: 0, display: "flex", justifyContent: "center", fontSize: 64, fontWeight: 900, fontStyle: "italic", letterSpacing: -2, color: `${accent}66` }, s.parts.mark),
        h("div", { display: "flex", textAlign: "center", justifyContent: "center", fontSize: Math.min(30, Math.floor(208 / longest)), fontWeight: 900, fontStyle: "italic", lineHeight: 1.04, textShadow: "0 2px 0 rgba(0,0,0,0.35)" }, big),
        h("div", { display: "flex", marginTop: 6, fontSize: 12, fontWeight: 800, letterSpacing: 0.6, color: "rgba(255,255,255,0.85)", textAlign: "center", justifyContent: "center" }, (s.title ? s.parts.label : s.parts.chapter ? `Chapter ${s.parts.chapter}` : "").toUpperCase()),
      ]),
      // Share on top and matches below, over the card's edges like on the page.
      pill({ top: -22 }, { padding: "4px 18px", backgroundColor: accent, color: accentInk, fontSize: 28, fontWeight: 900 }, s.pct),
      pill({ bottom: -16 }, { padding: "2px 13px", backgroundColor: "rgba(11,17,30,0.84)", backgroundImage: `linear-gradient(${accent}30, ${accent}30)`, border: `1px solid ${accent}99`, fontSize: 19, fontWeight: 800 }, `${compact(s.matches)} ${s.matches === 1 ? "MATCH" : "MATCHES"}`),
    ]);
  });
  // The site's background, dimmed, and on it a glass panel like the other boxes of the page. The
  // content is positioned too (relative), or it would be painted below those absolute layers.
  return h("div", {
    display: "flex", flexDirection: "column", width: S, height: S, boxSizing: "border-box", padding: "70px 64px 0", fontFamily: family, color: "#ffffff",
    backgroundColor: config.background?.color ?? "#0f1724",
  }, [
    bg && { type: "img", props: { src: bg, width: S, height: S, style: { position: "absolute", left: 0, top: 0, width: S, height: S } } },
    h("div", { position: "absolute", left: 0, top: 0, width: S, height: S, backgroundColor: "rgba(6,10,20,0.34)" }),
    h("div", { position: "absolute", left: 0, top: 0, width: S, height: S, backgroundImage: "radial-gradient(circle at 50% 42%, rgba(6,11,22,0.08) 0%, rgba(4,8,16,0.68) 100%)" }),
    h("div", {
      position: "absolute", left: 26, top: 26, width: S - 52, height: S - 52, borderRadius: 36,
      backgroundColor: "rgba(8,15,29,0.52)",
      backgroundImage: "linear-gradient(158deg, rgba(255,255,255,0.14) 0%, rgba(255,255,255,0.035) 26%, rgba(255,255,255,0) 54%, rgba(255,255,255,0.045) 100%)",
      border: "1.5px solid rgba(255,255,255,0.22)",
      boxShadow: "0 24px 64px rgba(0,0,0,0.48)",
    }),
    h("div", { position: "absolute", left: 62, top: 27, width: S - 124, height: 1.5, backgroundImage: "linear-gradient(90deg, transparent, rgba(255,255,255,0.52), transparent)" }),
    h("div", { position: "absolute", left: 62, top: S - 28, width: S - 124, height: 1, backgroundImage: "linear-gradient(90deg, transparent, rgba(255,255,255,0.18), transparent)" }),
    h("div", { display: "flex", position: "relative", justifyContent: "space-between", alignItems: "center", height: 250 }, [
      h("div", { display: "flex", flexDirection: "column", flexShrink: 0, whiteSpace: "nowrap", fontSize: 54, fontWeight: 900, lineHeight: 1.12, letterSpacing: -0.5, textShadow: "0 3px 14px rgba(0,0,0,0.38)" }, [
        h("div", { color: accent }, `${owner || "My"}'s`),
        h("div", {}, "FORTNITE RECAP"),
        h("div", {}, String(year.year)),
      ]),
      h("div", { display: "flex", flexDirection: "column", alignItems: "center", marginLeft: 32 }, [
        h("div", { fontSize: 112, fontWeight: 900, lineHeight: 1, letterSpacing: -3, color: accent, textShadow: "0 4px 18px rgba(0,0,0,0.38)" }, rate),
        h("div", { marginTop: 8, fontSize: 38, fontWeight: 900, letterSpacing: 1, color: "rgba(255,255,255,0.58)" }, "WIN RATE"),
      ]),
    ]),
    h("div", { display: "flex", position: "relative", justifyContent: "space-between", marginTop: 46 }, [
      tile("timer", `${hours}${year.untimed ? "+" : ""}`, hours === 1 ? "Hour" : "Hours"),
      tile("gamepad", compact(o.matches), o.matches === 1 ? "Match" : "Matches"),
      tile("trophy", compact(o.wins), o.wins === 1 ? "Win" : "Wins"),
      tile("crosshair", compact(o.kills), o.kills === 1 ? "Kill" : "Kills"),
    ]),
    h("div", { display: "flex", position: "relative", flexDirection: "column", alignItems: "center", marginTop: 54 }, [
      h("div", { fontSize: 36, fontWeight: 800, textShadow: "0 2px 10px rgba(0,0,0,0.4)" }, "Most played seasons"),
      h("div", { marginTop: 2, fontSize: 21, fontWeight: 800, letterSpacing: 1, color: "rgba(255,255,255,0.8)" }, "BY % OF MATCHES"),
    ]),
    h("div", { display: "flex", justifyContent: "center", marginTop: 40 }, cards),
    h("div", {
      display: "flex",
      position: "absolute",
      right: 54,
      bottom: 42,
      padding: "7px 16px",
      borderRadius: 999,
      backgroundColor: "rgba(8,15,29,0.50)",
      backgroundImage: "linear-gradient(160deg, rgba(255,255,255,0.14), rgba(255,255,255,0.02))",
      border: "1px solid rgba(255,255,255,0.22)",
      fontSize: 19,
      fontWeight: 500,
      color: "rgba(255,255,255,0.88)",
    }, "mikubeam.de/fortnite"),
  ].filter(Boolean));
}

async function build() {
  const copied = JSON.parse(await readFile(new URL("src/fortnite-seasons.json", root), "utf8")).seasons;
  const years = fortniteYears(pastSeasonList(await archive(), copied));
  const [f500, f800, f900, f900i, bg] = await Promise.all([loadFont(500), loadFont(800), loadFont(900), loadFont(900, true), background()]);
  const fonts = [
    { name: family, data: f500, weight: 500, style: "normal" },
    { name: family, data: f800, weight: 800, style: "normal" },
    { name: family, data: f900, weight: 900, style: "normal" },
    { name: family, data: f900i, weight: 900, style: "italic" },
  ];
  await rm(OUT_DIR, { recursive: true, force: true });
  await mkdir(OUT_DIR, { recursive: true });
  const list = {};
  for (const year of years) {
    const hash = yearHash(year, owner);
    const svg = await satori(tree(year, bg), { width: S, height: S, fonts });
    const png = new Resvg(svg, { fitTo: { mode: "width", value: S } }).render().asPng();
    await writeFile(new URL(`${year.id}-${hash}.jpg`, OUT_DIR), await sharp(png).jpeg({ quality: 88, mozjpeg: true }).toBuffer());
    list[year.id] = hash;
  }
  return list;
}

let list = {};
try {
  if (owner) list = await build();
} catch (err) {
  console.warn(`Fortnite year images skipped: ${err.message}`);
}
await mkdir(new URL("src/generated/", root), { recursive: true });
await writeFile(LIST, JSON.stringify({ built: Object.keys(list).length ? Date.now() : 0, years: list }, null, 2) + "\n");
console.log(`Fortnite year images: ${Object.keys(list).join(", ") || "none"}`);
