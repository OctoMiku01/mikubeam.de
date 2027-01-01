// Builds public/generated/music-card.bin: everything the worker needs to draw the /music link
// preview (/music/card.png) within the 10 ms CPU of the free plan, using the exact same template
// format and renderer (src/fortnite-card.js) as the Fortnite stats card.
// Runs on every build after fortnite-card.mjs (see wrangler.jsonc).
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { constants, crc32, deflateRawSync, inflateSync } from "node:zlib";
import satori from "satori";
import { Resvg } from "@resvg/resvg-js";
import sharp from "sharp";
import opentype from "@shuding/opentype.js";

const root = new URL("../", import.meta.url);
const config = JSON.parse(await readFile(new URL("config.json", root), "utf8"));
const W = 1200;
const H = 630;

const theme = config.theme ?? {};
const accent = /^#[0-9a-f]{6}$/i.test(theme.accent ?? "") ? theme.accent : "#39c5bb";
const family = theme.font && theme.font !== "system" ? theme.font : "Inter";

// ---------- layout (matches fortnite-card.mjs) ----------

const PANEL = { x: 24, y: 24, w: W - 48, h: H - 48, r: 34 };
const PAD = 40;
const TILE = { w: 344, h: 150, gapX: 20, gapY: 18, r: 22 };
const TITLE = { size: 50, x: PANEL.x + PAD, y: 172, color: accent };
const NUM = { size: 48, color: "#ffffff" };
const LABELS = ["Plays", "Time listened", "Songs", "Artists", "Favourite day", "Peak hour"];
const ICON_NAMES = ["headphones", "timer", "music", "users", "calendar", "clock"];
const TILES_TOP = 256;
const tiles = LABELS.map((label, i) => ({
  label,
  icon: ICON_NAMES[i],
  x: PANEL.x + PAD + (i % 3) * (TILE.w + TILE.gapX),
  y: TILES_TOP + Math.floor(i / 3) * (TILE.h + TILE.gapY),
}));
const MUTED = "rgba(255,255,255,0.62)";

// Tile icons (Lucide shapes), drawn in the accent color.
const ICONS = {
  headphones: '<path d="M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 18 0v7a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3"/>',
  timer: '<line x1="10" y1="2" x2="14" y2="2"/><line x1="12" y1="14" x2="15" y2="11"/><circle cx="12" cy="14" r="8"/>',
  music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>',
  clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
};
const icon = (name) => `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="${accent}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`).toString("base64")}`;

// ---------- helpers ----------

function rgb(hex) {
  const n = parseInt(hex.replace("#", ""), 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
}

const publicDir = new URL("public/", root).href;
async function loadImage(src) {
  if (/^https?:/i.test(src)) {
    const res = await fetch(src);
    if (!res.ok) throw new Error(`Could not load ${src}: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }
  const target = new URL(`public/${src.replace(/^\/+/, "")}`, root);
  if (!target.href.startsWith(publicDir)) throw new Error(`Path escapes public/: ${src}`);
  return readFile(target);
}

async function loadFont(weight, italic = false) {
  const cssUrl = `https://fonts.googleapis.com/css2?family=${encodeURIComponent(family)}:${italic ? `ital,wght@1,${weight}` : `wght@${weight}`}`;
  const css = await (await fetch(cssUrl)).text();
  const url = css.match(/src:\s*url\((https:\/\/fonts\.gstatic\.com\/[^)]+)\)/)?.[1];
  if (!url) throw new Error(`Font "${family}" (${weight}${italic ? " italic" : ""}) not found on Google Fonts`);
  return (await fetch(url)).arrayBuffer();
}

const dataUri = (buffer, type) => `data:${type};base64,${buffer.toString("base64")}`;
const h = (type, style, children = []) => ({ type, props: { style, children } });
const abs = (x, y, style, children) => h("div", { position: "absolute", left: x, top: y, display: "flex", ...style }, children);

function decodePalettePng(png) {
  let pos = 8;
  let width = 0, height = 0, palette = null;
  const idat = [];
  while (pos < png.length) {
    const len = png.readUInt32BE(pos);
    const type = png.toString("ascii", pos + 4, pos + 8);
    const data = png.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8 || data[9] !== 3 || data[12] !== 0) throw new Error("Expected a non-interlaced 8-bit palette PNG");
    } else if (type === "PLTE") palette = Buffer.from(data);
    else if (type === "IDAT") idat.push(data);
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const out = new Uint8Array(width * height);
  const stride = width + 1;
  for (let y = 0; y < height; y++) {
    const f = raw[y * stride];
    const line = raw.subarray(y * stride + 1, (y + 1) * stride);
    const prev = y ? out.subarray((y - 1) * width, y * width) : new Uint8Array(width);
    const cur = out.subarray(y * width, (y + 1) * width);
    for (let x = 0; x < width; x++) {
      const a = x ? cur[x - 1] : 0;
      const b = prev[x];
      const c = x ? prev[x - 1] : 0;
      let v = line[x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[x] = v & 255;
    }
  }
  return { width, height, palette, indices: out };
}

// ---------- template ----------

const [background, avatar, font500, font800, font900, font900i] = await Promise.all([
  config.background?.image
    ? loadImage(config.background.image).then((img) => sharp(img).resize(W, H, { fit: "cover" }).modulate({ saturation: 1.18 }).blur(18).jpeg({ quality: 90 }).toBuffer())
    : null,
  config.avatar ? readFile(new URL("src/generated/assets.json", root), "utf8")
    .then((m) => JSON.parse(m).avatar || config.avatar, () => config.avatar)
    .then(loadImage).then((img) => sharp(img).resize(224, 224, { fit: "cover" }).png().toBuffer()) : null,
  loadFont(500),
  loadFont(800),
  loadFont(900),
  loadFont(900, true),
]);

const name = config.meta?.title || config.name;
const tree = h(
  "div",
  { width: W, height: H, display: "flex", position: "relative", fontFamily: family, color: "#ffffff", backgroundColor: config.background?.color ?? "#0f1724" },
  [
    background && { type: "img", props: { src: dataUri(background, "image/jpeg"), width: W, height: H, style: { position: "absolute", left: 0, top: 0 } } },
    abs(0, 0, { width: W, height: H, backgroundColor: "rgba(6,10,20,0.34)" }),
    abs(0, 0, { width: W, height: H, backgroundImage: "radial-gradient(circle at 50% 42%, rgba(6,11,22,0.08) 0%, rgba(4,8,16,0.68) 100%)" }),
    abs(PANEL.x, PANEL.y, {
      width: PANEL.w,
      height: PANEL.h,
      borderRadius: PANEL.r,
      backgroundColor: "rgba(8,15,29,0.52)",
      backgroundImage: "linear-gradient(158deg, rgba(255,255,255,0.14) 0%, rgba(255,255,255,0.035) 26%, rgba(255,255,255,0) 54%, rgba(255,255,255,0.045) 100%)",
      border: "1.5px solid rgba(255,255,255,0.22)",
      boxShadow: "0 24px 60px rgba(0,0,0,0.48)",
    }),
    abs(PANEL.x + PANEL.r, PANEL.y + 1, {
      width: PANEL.w - PANEL.r * 2,
      height: 1.5,
      backgroundImage: "linear-gradient(90deg, transparent, rgba(255,255,255,0.52), transparent)",
    }),
    abs(PANEL.x + PANEL.r, PANEL.y + PANEL.h - 2, {
      width: PANEL.w - PANEL.r * 2,
      height: 1,
      backgroundImage: "linear-gradient(90deg, transparent, rgba(255,255,255,0.18), transparent)",
    }),
    abs(PANEL.x + PAD, 54, { alignItems: "center" }, [
      avatar && {
        type: "img",
        props: {
          src: dataUri(avatar, "image/png"),
          width: 92,
          height: 92,
          style: { borderRadius: 999, border: `4px solid ${accent}`, boxShadow: `0 0 0 5px rgba(255,255,255,0.16), 0 0 0 11px ${accent}28, 0 12px 30px rgba(0,0,0,0.48)`, marginRight: 26 },
        },
      },
      h("div", { display: "flex", flexDirection: "column", fontSize: 40, fontWeight: 900, lineHeight: 1.08, textShadow: "0 3px 14px rgba(0,0,0,0.38)" }, [
        h("div", { color: accent }, `${name}'s`),
        h("div", {}, "MUSIC STATS"),
      ]),
    ].filter(Boolean)),
    abs(PANEL.x + PANEL.w - PAD - 250, 58, { width: 250, justifyContent: "flex-end" }, [
      h("div", {
        display: "flex",
        padding: "8px 18px",
        borderRadius: 999,
        backgroundColor: "rgba(8,15,29,0.50)",
        backgroundImage: "linear-gradient(160deg, rgba(255,255,255,0.14), rgba(255,255,255,0.02))",
        border: "1px solid rgba(255,255,255,0.22)",
        fontSize: 20,
        fontWeight: 500,
        color: "rgba(255,255,255,0.88)",
      }, "mikubeam.de/music"),
    ]),
    ...tiles.flatMap((t) => [
      abs(t.x, t.y, {
        width: TILE.w,
        height: TILE.h,
        borderRadius: TILE.r,
        backgroundColor: "rgba(255,255,255,0.06)",
        backgroundImage: "linear-gradient(160deg, rgba(255,255,255,0.11) 0%, rgba(255,255,255,0.02) 48%, rgba(255,255,255,0.04) 100%)",
        border: "1px solid rgba(255,255,255,0.17)",
        boxShadow: "0 10px 26px rgba(0,0,0,0.24)",
      }),
      abs(t.x + TILE.r, t.y + 1, {
        width: TILE.w - TILE.r * 2,
        height: 1.5,
        backgroundImage: "linear-gradient(90deg, transparent, rgba(255,255,255,0.34), transparent)",
      }),
      abs(t.x, t.y + 98, { width: TILE.w, justifyContent: "center", alignItems: "center", fontSize: 22, fontWeight: 800, letterSpacing: 0.5, color: MUTED }, [
        { type: "img", props: { src: icon(t.icon), width: 24, height: 24, style: { marginRight: 8 } } },
        h("div", {}, t.label.toUpperCase()),
      ]),
    ]),
  ].filter(Boolean),
);

const svg = await satori(tree, {
  width: W,
  height: H,
  fonts: [
    { name: family, data: font500, weight: 500, style: "normal" },
    { name: family, data: font800, weight: 800, style: "normal" },
    { name: family, data: font900, weight: 900, style: "normal" },
  ],
});
const rgba = new Resvg(svg, { fitTo: { mode: "width", value: W } }).render().pixels;

// ---------- glyphs ----------

const ASCII = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join("") + "·–";
// Covers numbers, compact suffixes, durations ("8 h 40 min"), clock ("20:00"), "–", and full weekday names.
const VALUES = "0123456789 .,%+-–/:?~≈KMBhmindABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const fontNum = opentype.parse(font900);
const fontTitle = opentype.parse(font900i);
const glyphChunks = [];
let glyphOffset = 0;

function glyphSet(fontFile, size, chars, upper = false) {
  const scale = size / fontFile.unitsPerEm;
  const ascent = Math.ceil(fontFile.ascender * scale);
  const height = ascent + Math.ceil(-fontFile.descender * scale);
  const glyphs = {};
  for (const ch of chars) {
    const glyph = fontFile.charToGlyph(upper ? ch.toUpperCase() : ch);
    const advance = Math.round(glyph.advanceWidth * scale * 100) / 100;
    const xs = glyph.getPath(0, ascent, size).commands.flatMap((c) => [c.x, c.x1, c.x2].filter((v) => v != null));
    if (ch === " " || !xs.length) {
      glyphs[ch] = [0, 0, 0, advance];
      continue;
    }
    const left = Math.floor(Math.min(...xs)) - 1;
    const width = Math.ceil(Math.max(...xs)) - left + 1;
    const d = glyph.getPath(-left, ascent, size).toPathData(3);
    const px = new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><path d="${d}" fill="#fff"/></svg>`).render().pixels;
    const mask = new Uint8Array(width * height);
    for (let i = 0; i < mask.length; i++) mask[i] = Math.round(px[i * 4 + 3] / 17);
    glyphChunks.push(mask);
    glyphs[ch] = [glyphOffset, width, left, advance];
    glyphOffset += mask.length;
  }
  return { size, height, glyphs };
}

const fonts = { title: glyphSet(fontTitle, TITLE.size, ASCII, true), num: glyphSet(fontNum, NUM.size, VALUES) };

const title = { x: TITLE.x, y: TITLE.y, font: "title", ramp: "title", maxWidth: PANEL.w - 2 * PAD };
const tileSlots = tiles.map((t, i) => ({ x: t.x + 14, y: t.y + 30, font: "num", ramp: `tile${i}`, maxWidth: TILE.w - 28, align: "center" }));

// ---------- palette ----------

function average(slot) {
  const sum = [0, 0, 0];
  let n = 0;
  for (let y = slot.y; y < slot.y + fonts[slot.font].height; y++) {
    for (let x = slot.x; x < slot.x + slot.maxWidth; x++) {
      const i = (y * W + x) * 4;
      for (let k = 0; k < 3; k++) sum[k] += rgba[i + k];
      n++;
    }
  }
  return "#" + sum.map((v) => Math.round(v / n).toString(16).padStart(2, "0")).join("");
}
const RAMPS = Object.fromEntries([
  ["title", [average(title), TITLE.color]],
  ...tileSlots.map((slot) => [slot.ramp, [average(slot), NUM.color]]),
]);
const BASE_COLORS = 256 - 16 * Object.keys(RAMPS).length;
const quantized = await sharp(rgba, { raw: { width: W, height: H, channels: 4 } })
  .removeAlpha()
  .png({ palette: true, colours: 256, dither: 1, effort: 10 })
  .toBuffer();
const { palette, indices } = decodePalettePng(quantized);
const remap = new Int16Array(256).fill(-1);
const pal = [];
for (let i = 0; i < indices.length; i++) {
  const v = indices[i];
  if (remap[v] < 0) {
    remap[v] = pal.length / 3;
    pal.push(palette[v * 3], palette[v * 3 + 1], palette[v * 3 + 2]);
  }
  indices[i] = remap[v];
}
{
  const count = new Float64Array(256);
  for (const v of indices) count[v]++;
  const alive = Array.from({ length: pal.length / 3 }, (_, i) => i);
  const target = new Int16Array(256).map((_, i) => i);
  while (alive.length > BASE_COLORS) {
    let best = Infinity, bi = 0, bj = 0;
    for (let a = 0; a < alive.length; a++) {
      for (let b = a + 1; b < alive.length; b++) {
        const i = alive[a], j = alive[b];
        const d = (pal[i * 3] - pal[j * 3]) ** 2 + (pal[i * 3 + 1] - pal[j * 3 + 1]) ** 2 + (pal[i * 3 + 2] - pal[j * 3 + 2]) ** 2;
        const cost = d * Math.min(count[i], count[j]);
        if (cost < best) [best, bi, bj] = [cost, i, j];
      }
    }
    const total = count[bi] + count[bj];
    for (let k = 0; k < 3; k++) pal[bi * 3 + k] = Math.round((pal[bi * 3 + k] * count[bi] + pal[bj * 3 + k] * count[bj]) / total);
    count[bi] = total;
    target[bj] = bi;
    alive.splice(alive.indexOf(bj), 1);
  }
  const resolve = (i) => (target[i] === i ? i : resolve(target[i]));
  const renumber = new Int16Array(256);
  const merged = [];
  alive.forEach((i, n) => {
    renumber[i] = n;
    merged.push(pal[i * 3], pal[i * 3 + 1], pal[i * 3 + 2]);
  });
  for (let i = 0; i < indices.length; i++) indices[i] = renumber[resolve(indices[i])];
  pal.length = 0;
  pal.push(...merged);
}
const colors = pal.length / 3;
const rampBase = {};
let next = colors;
for (const [key, [bg, fg]] of Object.entries(RAMPS)) {
  rampBase[key] = next;
  const [b, f] = [rgb(bg), rgb(fg)];
  for (let l = 0; l < 16; l++) pal.push(...b.map((c, i) => Math.round(c + ((f[i] - c) * l) / 15)));
  next += 16;
}
const rows = new Uint8Array(H * (W + 1));
for (let y = 0; y < H; y++) rows.set(indices.subarray(y * W, (y + 1) * W), y * (W + 1) + 1);

// ---------- PNG pieces ----------

const dynamic = new Uint8Array(H);
for (const s of [title, ...tileSlots]) dynamic.fill(1, s.y, s.y + fonts[s.font].height);

function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}
function idatChunk(data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write("IDAT", 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

const segments = [];
const pieces = [];
let pieceOffset = 0;
let textOffset = 0;
const textRows = [];
for (let y = 0; y < H; ) {
  let end = y;
  while (end < H && dynamic[end] === dynamic[y]) end++;
  const data = rows.subarray(y * (W + 1), end * (W + 1));
  if (dynamic[y]) {
    segments.push({ text: true, row: y, rows: end - y, offset: textOffset });
    textRows.push(data);
    textOffset += data.length;
  } else {
    let z = deflateRawSync(data, { level: 9, finishFlush: constants.Z_SYNC_FLUSH });
    if (!segments.length) z = Buffer.concat([Buffer.from([0x78, 0xda]), z]);
    const chunk = idatChunk(z);
    segments.push({ text: false, offset: pieceOffset, size: chunk.length, adler: adler32(data), length: data.length });
    pieces.push(chunk);
    pieceOffset += chunk.length;
  }
  y = end;
}
if (segments[0].text) throw new Error("The first rows must not hold text");

// ---------- write ----------

const meta = { width: W, height: H, colors: pal.length / 3, ramps: rampBase, fonts, title, tiles: tileSlots, segments, pieces: pieceOffset, textRows: textOffset };
const json = Buffer.from(JSON.stringify(meta));
const head = Buffer.alloc(4);
head.writeUInt32LE(json.length);
const blob = deflateRawSync(Buffer.concat([head, json, Buffer.from(pal), ...pieces, ...textRows, ...glyphChunks]), { level: 9 });
const out = new URL("public/generated/music-card.bin", root);
await mkdir(new URL("public/generated/", root), { recursive: true });
await writeFile(out, blob);
console.log(`Music card template written to ${fileURLToPath(out)} (${Math.round(blob.length / 1024)} KB, ${pal.length / 3} colors, ${textOffset / (W + 1)} text rows)`);
