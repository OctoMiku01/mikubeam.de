// Builds the link preview images of the Fortnite years (/fortnite?window=2026): the recap panel of
// the page as a 1080×1080 JPEG per year, in public/generated/fortnite-years/<year>-<hash>.jpg, and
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
const family = theme.font && theme.font !== "system" ? theme.font : "Inter";
const owner = config.fortnite?.name;

// Google Fonts hands out TTF files (which satori needs) to clients without a browser user agent.
async function loadFont(weight, italic = false) {
  const axis = italic ? `ital,wght@1,${weight}` : `wght@${weight}`;
  const css = await (await fetch(`https://fonts.googleapis.com/css2?family=${encodeURIComponent(family)}:${axis}`)).text();
  const url = css.match(/src:\s*url\(([^)]+)\)/)?.[1];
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

const h = (type, style, children = []) => ({ type, props: { style, children } });
const img = (src, size) => ({ type: "img", props: { src, width: size, height: size, style: { width: size, height: size } } });

// The icons of the page's tiles (Lucide shapes, as in worker.js).
const ICONS = {
  timer: '<line x1="10" y1="2" x2="14" y2="2"/><line x1="12" y1="14" x2="15" y2="11"/><circle cx="12" cy="14" r="8"/>',
  gamepad: '<line x1="6" y1="11" x2="10" y2="11"/><line x1="8" y1="9" x2="8" y2="13"/><line x1="15" y1="12" x2="15.01" y2="12"/><line x1="18" y1="10" x2="18.01" y2="10"/><path d="M17.32 5H6.68a4 4 0 0 0-3.98 3.59l-.9 7.4a2.5 2.5 0 0 0 2.5 2.81c.9 0 1.7-.45 2.2-1.2L8 16h8l1.5 1.6c.5.75 1.3 1.2 2.2 1.2a2.5 2.5 0 0 0 2.5-2.81l-.9-7.4A4 4 0 0 0 17.32 5z"/>',
  trophy: '<path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6"/><path d="M18 9h1.5a2.5 2.5 0 0 0 0-5H18"/><path d="M4 22h16"/><path d="M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22"/><path d="M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22"/><path d="M18 2H6v7a6 6 0 0 0 12 0V2Z"/>',
  crosshair: '<circle cx="12" cy="12" r="10"/><line x1="22" y1="12" x2="18" y2="12"/><line x1="6" y1="12" x2="2" y2="12"/><line x1="12" y1="6" x2="12" y2="2"/><line x1="12" y1="22" x2="12" y2="18"/>',
};
const icon = (name) => `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#9fb0c9" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`).toString("base64")}`;

// hsl → hex, for the season cards (the same colors as on the page).
function hsl(hue, sat, light) {
  const s = sat / 100, l = light / 100;
  const f = (n) => {
    const k = (n + hue / 30) % 12;
    const c = l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(c * 255).toString(16).padStart(2, "0");
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

// As compactNumber in worker.js: 761, 1.8k, 12k.
function compact(n) {
  if (n < 1000) return String(n);
  const [value, unit] = n < 1e6 ? [n / 1e3, "k"] : [n / 1e6, "M"];
  return `${value < 10 ? value.toFixed(1).replace(/\.0$/, "") : Math.round(value)}${unit}`;
}

function tree(year) {
  const o = year.overall;
  const hours = Math.round(o.minutes / 60);
  const rate = `${(o.matches ? (o.wins / o.matches) * 100 : 0).toFixed(1)}%`;
  const tile = (name, value, label) => h("div", {
    display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center",
    width: 220, height: 190, borderRadius: 26, backgroundColor: "rgba(10, 24, 54, 0.62)", border: "1px solid rgba(255,255,255,0.08)",
  }, [
    h("div", { fontSize: 78, fontWeight: 900, lineHeight: 1 }, value),
    h("div", { display: "flex", alignItems: "center", marginTop: 14, fontSize: 28, fontWeight: 800, color: "#9fb0c9", letterSpacing: 0.5 }, [img(icon(name), 30), h("div", { marginLeft: 9 }, label.toUpperCase())]),
  ]);
  const cards = topSeasons(year).map((s) => {
    const big = (s.title || s.parts.short || s.name).toUpperCase();
    const longest = Math.max(6, ...big.split(/\s+/).map((w) => w.length));
    const pill = (pos, style, text) => h("div", { position: "absolute", left: 0, right: 0, ...pos, display: "flex", justifyContent: "center" }, [
      h("div", { display: "flex", borderRadius: 999, color: "#0e2142", boxShadow: "0 3px 10px rgba(0,0,0,0.35)", ...style }, text),
    ]);
    return h("div", { display: "flex", position: "relative", width: 176, height: 236, margin: "0 9px" }, [
      h("div", {
        display: "flex", flexDirection: "column", justifyContent: "flex-end", alignItems: "center",
        width: 176, height: 236, boxSizing: "border-box", padding: "12px 8px 34px", borderRadius: 14, overflow: "hidden",
        backgroundImage: `radial-gradient(circle at 50% 18%, ${hsl(s.hue, 95, 75)}88 0%, transparent 60%), linear-gradient(165deg, ${hsl(s.hue, 80, 55)} 0%, ${hsl(s.hue + 25, 70, 32)} 58%, ${hsl(s.hue + 40, 65, 14)} 100%)`,
        boxShadow: "0 10px 26px rgba(0,0,0,0.4)",
      }, [
        h("div", { position: "absolute", top: 26, left: 0, right: 0, display: "flex", justifyContent: "center", fontSize: 64, fontWeight: 900, fontStyle: "italic", letterSpacing: -2, color: "rgba(255,255,255,0.22)" }, s.parts.mark),
        h("div", { display: "flex", textAlign: "center", justifyContent: "center", fontSize: Math.min(30, Math.floor(208 / longest)), fontWeight: 900, fontStyle: "italic", lineHeight: 1.04, textShadow: "0 2px 0 rgba(0,0,0,0.35)" }, big),
        h("div", { display: "flex", marginTop: 6, fontSize: 12, fontWeight: 800, letterSpacing: 0.6, color: "rgba(255,255,255,0.85)", textAlign: "center", justifyContent: "center" }, (s.title ? s.parts.label : s.parts.chapter ? `Chapter ${s.parts.chapter}` : "").toUpperCase()),
      ]),
      // Share on top and matches below, over the card's edges like on the page.
      pill({ top: -22 }, { padding: "4px 18px", backgroundColor: "#f1f4f9", fontSize: 28, fontWeight: 900 }, s.pct),
      pill({ bottom: -16 }, { padding: "3px 14px", backgroundColor: "#8da2c0", fontSize: 19, fontWeight: 800 }, `${compact(s.matches)} ${s.matches === 1 ? "MATCH" : "MATCHES"}`),
    ]);
  });
  return h("div", {
    display: "flex", flexDirection: "column", width: S, height: S, boxSizing: "border-box", padding: "70px 64px 0", fontFamily: family, color: "#ffffff",
    backgroundImage: "radial-gradient(circle at 88% -6%, rgba(150,200,255,0.42) 0%, transparent 46%), linear-gradient(112deg, transparent 52%, rgba(190,220,255,0.07) 56%, transparent 61%, transparent 64%, rgba(190,220,255,0.05) 68%, transparent 74%), linear-gradient(180deg, #24508c 0%, #1a3a6a 42%, #0e2142 100%)",
  }, [
    h("div", { display: "flex", justifyContent: "space-between", alignItems: "center", height: 250 }, [
      h("div", { display: "flex", flexDirection: "column", flexShrink: 0, whiteSpace: "nowrap", fontSize: 62, fontWeight: 900, lineHeight: 1.1, textShadow: "0 3px 14px rgba(0,0,0,0.3)" }, [
        h("div", { color: accent }, `${owner || "My"}'s`),
        h("div", {}, "FORTNITE RECAP"),
        h("div", {}, String(year.year)),
      ]),
      h("div", { display: "flex", flexDirection: "column", alignItems: "center", marginRight: 6 }, [
        h("div", { fontSize: 128, fontWeight: 900, lineHeight: 1, letterSpacing: -4, textShadow: "0 4px 18px rgba(0,0,0,0.3)" }, rate),
        h("div", { marginTop: 8, fontSize: 46, fontWeight: 900, color: "rgba(255,255,255,0.55)" }, "WIN RATE"),
      ]),
    ]),
    h("div", { display: "flex", justifyContent: "space-between", marginTop: 46 }, [
      tile("timer", `${hours}${year.untimed ? "+" : ""}`, hours === 1 ? "Hour" : "Hours"),
      tile("gamepad", compact(o.matches), o.matches === 1 ? "Match" : "Matches"),
      tile("trophy", compact(o.wins), o.wins === 1 ? "Win" : "Wins"),
      tile("crosshair", compact(o.kills), o.kills === 1 ? "Kill" : "Kills"),
    ]),
    h("div", { display: "flex", flexDirection: "column", alignItems: "center", marginTop: 54 }, [
      h("div", { fontSize: 36, fontWeight: 800, textShadow: "0 2px 10px rgba(0,0,0,0.4)" }, "Most played seasons"),
      h("div", { marginTop: 2, fontSize: 21, fontWeight: 800, letterSpacing: 1, color: "rgba(255,255,255,0.8)" }, "BY % OF MATCHES"),
    ]),
    h("div", { display: "flex", justifyContent: "center", marginTop: 40 }, cards),
    h("div", { display: "flex", position: "absolute", right: 64, bottom: 26, fontSize: 22, fontWeight: 500, color: "rgba(255,255,255,0.5)" }, "mikubeam.de/fortnite"),
  ]);
}

async function build() {
  const copied = JSON.parse(await readFile(new URL("src/fortnite-seasons.json", root), "utf8")).seasons;
  const years = fortniteYears(pastSeasonList(await archive(), copied));
  const [f500, f800, f900, f900i] = await Promise.all([loadFont(500), loadFont(800), loadFont(900), loadFont(900, true)]);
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
    const svg = await satori(tree(year), { width: S, height: S, fonts });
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
