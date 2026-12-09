// Builds public/generated/fortnite-card.bin: everything the worker needs to draw the Fortnite
// link preview (/fortnite/card.png) within the 10 ms CPU of the free plan. A full renderer
// (satori + resvg) is far too slow for that, so the heavy part happens here:
// - the card without the changing text, rendered once and reduced to a 256-color palette;
// - every character of the font as a small 16-level coverage mask, with its advance.
// The worker then only stamps the season name and the numbers into the template and packs it
// as PNG (src/fortnite-card.js). Runs on every build after assets.mjs (see wrangler.jsonc).
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { constants, crc32, deflateRawSync, inflateSync } from "node:zlib";
import satori from "satori";
import { Resvg } from "@resvg/resvg-js";
import sharp from "sharp";
// The font parser satori itself uses (installed with satori).
import opentype from "@shuding/opentype.js";

const root = new URL("../", import.meta.url);
const config = JSON.parse(await readFile(new URL("config.json", root), "utf8"));
const W = 1200;
const H = 630;

const theme = config.theme ?? {};
const accent = /^#[0-9a-f]{6}$/i.test(theme.accent ?? "") ? theme.accent : "#39c5bb";
const family = theme.font && theme.font !== "system" ? theme.font : "Inter";

// ---------- layout (all positions in pixels) ----------

const PANEL = { x: 48, y: 196, w: 1104, h: 398, r: 30, color: "#0e1726" };
const TILE = { w: 328, h: 112, gapX: 20, gapY: 18, r: 20, color: "#17233a" };
const PAD = 40;
const TITLE = { size: 46, weight: 800, color: lighten(accent, 0.2), x: PANEL.x + PAD, y: PANEL.y + 64 };
const NUM = { size: 54, weight: 800, color: "#ffffff" };
const LABELS = ["Matches", "Wins", "Win rate", "Kills", "K/D", "Time played"];
const TILES_TOP = PANEL.y + 146;
const tiles = LABELS.map((label, i) => ({
  label,
  x: PANEL.x + PAD + (i % 3) * (TILE.w + TILE.gapX),
  y: TILES_TOP + Math.floor(i / 3) * (TILE.h + TILE.gapY),
}));
const MUTED = "#93a1b8";

// ---------- helpers ----------

function rgb(hex) {
  const n = parseInt(hex.replace("#", ""), 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
}
function lighten(hex, amount) {
  return "#" + rgb(hex).map((c) => Math.round(c + (255 - c) * amount).toString(16).padStart(2, "0")).join("");
}

async function loadImage(src) {
  if (/^https?:/i.test(src)) {
    const res = await fetch(src);
    if (!res.ok) throw new Error(`Could not load ${src}: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }
  return readFile(new URL(`public/${src.replace(/^\//, "")}`, root));
}

// Google Fonts hands out TTF files (which satori and opentype need) to clients without a browser user agent.
async function loadFont(weight) {
  const cssUrl = `https://fonts.googleapis.com/css2?family=${encodeURIComponent(family)}:wght@${weight}`;
  const css = await (await fetch(cssUrl)).text();
  const url = css.match(/src:\s*url\(([^)]+)\)/)?.[1];
  if (!url) throw new Error(`Font "${family}" (${weight}) not found on Google Fonts`);
  return (await fetch(url)).arrayBuffer();
}

const dataUri = (buffer, type) => `data:${type};base64,${buffer.toString("base64")}`;
const h = (type, style, children = []) => ({ type, props: { style, children } });
const abs = (x, y, style, children) => h("div", { position: "absolute", left: x, top: y, display: "flex", ...style }, children);

// Decodes an 8-bit palette PNG (as sharp writes it) into its palette and one index per pixel.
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

const [background, avatar, font500, font800] = await Promise.all([
  config.background?.image
    ? loadImage(config.background.image).then((img) => sharp(img).resize(W, H, { fit: "cover" }).blur(14).jpeg({ quality: 90 }).toBuffer())
    : null,
  // The avatar as assets.mjs saved it just before (falls back to config.avatar).
  config.avatar ? readFile(new URL("src/generated/assets.json", root), "utf8")
    .then((m) => JSON.parse(m).avatar || config.avatar, () => config.avatar)
    .then(loadImage).then((img) => sharp(img).resize(224, 224, { fit: "cover" }).png().toBuffer()) : null,
  loadFont(500),
  loadFont(800),
]);

const name = config.meta?.title || config.name;
const tree = h(
  "div",
  { width: W, height: H, display: "flex", position: "relative", fontFamily: family, color: "#ffffff", backgroundColor: config.background?.color ?? "#0f1724" },
  [
    background && { type: "img", props: { src: dataUri(background, "image/jpeg"), width: W, height: H, style: { position: "absolute", left: 0, top: 0 } } },
    abs(0, 0, { width: W, height: H, backgroundColor: "rgba(8,13,22,0.62)" }),
    abs(56, 46, { alignItems: "center" }, [
      avatar && {
        type: "img",
        props: {
          src: dataUri(avatar, "image/png"),
          width: 108,
          height: 108,
          style: { borderRadius: 999, border: `4px solid ${accent}`, boxShadow: `0 0 0 5px ${accent}40`, marginRight: 26 },
        },
      },
      h("div", { display: "flex", flexDirection: "column" }, [
        h("div", { fontSize: 58, fontWeight: 800, letterSpacing: -1.2, lineHeight: 1, textShadow: "0 3px 14px rgba(0,0,0,0.5)" }, name),
        h("div", { fontSize: 28, fontWeight: 500, marginTop: 10, color: "#d5deea" }, "Fortnite · Battle Royale"),
      ]),
    ].filter(Boolean)),
    abs(PANEL.x, PANEL.y, { width: PANEL.w, height: PANEL.h, borderRadius: PANEL.r, backgroundColor: PANEL.color, border: "1px solid rgba(255,255,255,0.08)" }),
    abs(PANEL.x + PAD, PANEL.y + 30, { fontSize: 22, fontWeight: 500, letterSpacing: 2, color: MUTED }, "SEASON STATS"),
    abs(PANEL.x + PANEL.w - PAD - 300, PANEL.y + 30, { width: 300, justifyContent: "flex-end", fontSize: 22, fontWeight: 500, color: MUTED }, "mikubeam.de/fortnite"),
    ...tiles.flatMap((t) => [
      abs(t.x, t.y, { width: TILE.w, height: TILE.h, borderRadius: TILE.r, backgroundColor: TILE.color }),
      abs(t.x + 24, t.y + 76, { fontSize: 22, fontWeight: 500, color: MUTED }, t.label),
    ]),
  ].filter(Boolean),
);

const svg = await satori(tree, {
  width: W,
  height: H,
  fonts: [
    { name: family, data: font500, weight: 500, style: "normal" },
    { name: family, data: font800, weight: 800, style: "normal" },
  ],
});
const rgba = new Resvg(svg, { fitTo: { mode: "width", value: W } }).render().pixels;

// The changing text is drawn on the two flat colors (panel and tiles) as shades between the
// background and the text color, 16 each, so the palette keeps 32 places free for them.
const RAMPS = { title: [PANEL.color, TITLE.color], num: [TILE.color, NUM.color] };
const quantized = await sharp(rgba, { raw: { width: W, height: H, channels: 4 } })
  .removeAlpha()
  .png({ palette: true, colours: 256, dither: 0.6, effort: 7 })
  .toBuffer();
const { palette, indices } = decodePalettePng(quantized);
// sharp pads the palette to 256 entries; only the ones in use are kept, renumbered from 0.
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
// sharp quantizes to a power of two (256); the most similar colors are merged until 224 are left.
{
  const count = new Float64Array(256);
  for (const v of indices) count[v]++;
  const alive = Array.from({ length: pal.length / 3 }, (_, i) => i);
  const target = new Int16Array(256).map((_, i) => i);
  while (alive.length > 224) {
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
// Every pixel of exactly the panel or tile color becomes shade 0 of its ramp, so the text blends
// into its surroundings without a visible box.
for (const [key, [bg]] of Object.entries(RAMPS)) {
  const [r, g, b] = rgb(bg);
  for (let i = 0; i < W * H; i++) {
    if (rgba[i * 4] === r && rgba[i * 4 + 1] === g && rgba[i * 4 + 2] === b && rgba[i * 4 + 3] === 255) indices[i] = rampBase[key];
  }
}
// Rows as PNG stores them (a filter byte 0 in front of each).
const rows = new Uint8Array(H * (W + 1));
for (let y = 0; y < H; y++) rows.set(indices.subarray(y * W, (y + 1) * W), y * (W + 1) + 1);

// ---------- glyphs ----------

const ASCII = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join("") + "·–";
const DIGITS = "0123456789 .,%+-–/:?KMBhmind";
const fontFile = opentype.parse(font800);
const glyphChunks = [];
let glyphOffset = 0;
function glyphSet(size, chars) {
  const scale = size / fontFile.unitsPerEm;
  const ascent = Math.ceil(fontFile.ascender * scale);
  const height = ascent + Math.ceil(-fontFile.descender * scale);
  const glyphs = {};
  for (const ch of chars) {
    const glyph = fontFile.charToGlyph(ch);
    const advance = Math.round(glyph.advanceWidth * scale * 100) / 100;
    // Horizontal extent from the outline points (control points included, so it never cuts off).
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

const fonts = { title: glyphSet(TITLE.size, ASCII), num: glyphSet(NUM.size, DIGITS) };

// ---------- PNG pieces ----------

// Only the rows with text change. The others are compressed here, as finished IDAT chunks (a PNG
// may split its image data over several), each ending byte-aligned (sync flush) so the worker can
// append the text rows as uncompressed deflate blocks behind them.
const title = { x: TITLE.x, y: TITLE.y, font: "title", ramp: "title", maxWidth: PANEL.w - 2 * PAD };
const tileSlots = tiles.map((t) => ({ x: t.x + 24, y: t.y + 12, font: "num", ramp: "num", maxWidth: TILE.w - 48 }));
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
    // The zlib header (deflate, no preset dictionary) opens the image data.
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
const out = new URL("public/generated/fortnite-card.bin", root);
await mkdir(new URL("public/generated/", root), { recursive: true });
await writeFile(out, blob);
console.log(`Fortnite card template written to ${fileURLToPath(out)} (${Math.round(blob.length / 1024)} KB, ${pal.length / 3} colors, ${textOffset / (W + 1)} text rows)`);
