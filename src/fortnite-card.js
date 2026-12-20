// The Fortnite link preview (/fortnite/card.png): a 1200×630 PNG with the season name and six
// numbers. scripts/fortnite-card.mjs renders the card without this text at build time: the rows
// without text already compressed as finished PNG chunks, the rows with text as raw palette
// indices, plus the font's characters as coverage masks (public/generated/fortnite-card.bin).
// Here the text is only stamped into a copy of those rows, which go into the PNG uncompressed
// (compressing them costs too much of the 10 ms CPU). The worker caches every card (worker.js).

const templates = new Map();

async function loadTemplate(env, origin, assetPath) {
  const res = await env.ASSETS.fetch(new Request(`${origin}${assetPath}`));
  if (!res.ok) throw new Error(`Card template missing (${assetPath}, HTTP ${res.status})`);
  const buf = new Uint8Array(await new Response(res.body.pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer());
  const jsonLength = buf[0] | (buf[1] << 8) | (buf[2] << 16) | (buf[3] << 24);
  const meta = JSON.parse(new TextDecoder().decode(buf.subarray(4, 4 + jsonLength)));
  let pos = 4 + jsonLength;
  const palette = buf.subarray(pos, (pos += meta.colors * 3));
  const pieces = buf.subarray(pos, (pos += meta.pieces));
  const rows = buf.subarray(pos, (pos += meta.textRows));
  return { meta, palette, pieces, rows, glyphs: buf.subarray(pos) };
}

// Draws `text` into the rows (one palette index per pixel, a filter byte in front of each row),
// left-aligned or, with slot.align "center", centered in maxWidth. Glyph coverage 1–15 becomes
// shade 1–15 of the slot's ramp; characters beyond maxWidth are left out.
function drawText(t, rows, slot, text) {
  const { width, segments } = t.meta;
  const font = t.meta.fonts[slot.font];
  const base = t.meta.ramps[slot.ramp];
  const stride = width + 1;
  let x = slot.x;
  if (slot.align === "center") {
    let w = 0;
    for (const ch of String(text)) {
      const advance = (font.glyphs[ch] ?? font.glyphs["?"])[3];
      if (w + advance > slot.maxWidth) break;
      w += advance;
    }
    x += Math.floor((slot.maxWidth - w) / 2);
  }
  let used = 0;
  for (const ch of String(text)) {
    const [offset, w, left, advance] = font.glyphs[ch] ?? font.glyphs["?"];
    if (used + advance > slot.maxWidth) break;
    used += advance;
    const gx = Math.round(x) + left;
    for (let gy = 0; gy < font.height && w; gy++) {
      const y = slot.y + gy;
      const seg = segments.find((s) => s.text && y >= s.row && y < s.row + s.rows);
      const row = seg.offset + (y - seg.row) * stride + 1 + gx;
      const src = offset + gy * w;
      for (let i = 0; i < w; i++) {
        const level = t.glyphs[src + i];
        // Neighbouring letters may overlap a little: the stronger coverage wins.
        if (level && !(rows[row + i] - base >= level && rows[row + i] - base <= 15)) rows[row + i] = base + level;
      }
    }
    x += advance;
  }
}

const CRC = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  let c = -1;
  for (let i = 4; i < 8 + data.length; i++) c = CRC[(c ^ out[i]) & 255] ^ (c >>> 8);
  view.setUint32(8 + data.length, ~c >>> 0);
  return out;
}

function adler32(data, start = 1) {
  let a = start & 0xffff;
  let b = start >>> 16;
  for (let i = 0; i < data.length; ) {
    const end = Math.min(i + 5552, data.length);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// Checksum of two pieces of data in a row from the checksums of each (as zlib's adler32_combine).
function adlerCombine(a1, a2, len2) {
  const BASE = 65521;
  const rem = len2 % BASE;
  let sum1 = a1 & 0xffff;
  let sum2 = (rem * sum1) % BASE;
  sum1 += (a2 & 0xffff) + BASE - 1;
  sum2 += (a1 >>> 16) + (a2 >>> 16) + BASE - rem;
  if (sum1 >= BASE) sum1 -= BASE;
  if (sum1 >= BASE) sum1 -= BASE;
  if (sum2 >= BASE * 2) sum2 -= BASE * 2;
  if (sum2 >= BASE) sum2 -= BASE;
  return ((sum2 << 16) | sum1) >>> 0;
}

// Raw rows as uncompressed deflate blocks (at most 65535 bytes each, none of them the last one).
function storedBlocks(data) {
  const count = Math.ceil(data.length / 65535);
  const out = new Uint8Array(data.length + count * 5);
  let pos = 0;
  for (let i = 0; i < data.length; i += 65535) {
    const len = Math.min(65535, data.length - i);
    out.set([0, len & 255, len >> 8, ~len & 255, (~len >> 8) & 255], pos);
    out.set(data.subarray(i, i + len), pos + 5);
    pos += 5 + len;
  }
  return out;
}

// title: the heading; values: six strings for the tiles. Returns the PNG bytes.
// assetPath chooses which build-time .bin template to stamp (default: Fortnite stats card).
export async function renderCard(env, origin, title, values, assetPath = "/generated/fortnite-card.bin") {
  let pending = templates.get(assetPath);
  if (!pending) {
    pending = loadTemplate(env, origin, assetPath).catch((err) => {
      templates.delete(assetPath);
      throw err;
    });
    templates.set(assetPath, pending);
  }
  const t = await pending;
  const { width, height, segments } = t.meta;
  const rows = t.rows.slice();
  drawText(t, rows, t.meta.title, title);
  t.meta.tiles.forEach((slot, i) => drawText(t, rows, slot, values[i] ?? ""));

  const ihdr = new Uint8Array(13);
  const hv = new DataView(ihdr.buffer);
  hv.setUint32(0, width);
  hv.setUint32(4, height);
  ihdr.set([8, 3, 0, 0, 0], 8);
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("PLTE", t.palette)];
  let adler = 1;
  for (const seg of segments) {
    if (seg.text) {
      const data = rows.subarray(seg.offset, seg.offset + seg.rows * (width + 1));
      adler = adler32(data, adler);
      parts.push(chunk("IDAT", storedBlocks(data)));
    } else {
      adler = adlerCombine(adler, seg.adler, seg.length);
      parts.push(t.pieces.subarray(seg.offset, seg.offset + seg.size));
    }
  }
  // The last (empty) deflate block, then the checksum of all rows.
  parts.push(chunk("IDAT", new Uint8Array([1, 0, 0, 255, 255, adler >>> 24, (adler >>> 16) & 255, (adler >>> 8) & 255, adler & 255])));
  parts.push(chunk("IEND", new Uint8Array(0)));
  const png = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let pos = 0;
  for (const p of parts) {
    png.set(p, pos);
    pos += p.length;
  }
  return png;
}
