// Zero-dependency QR Code SVG generator (ISO/IEC 18004, byte mode, ECC level L/M, versions 1–10).
// Used on /admin to render the phonepresence://setup deep link locally as an inline SVG so the
// presence token never leaves the server/browser to any third-party QR service.

// GF(256) with primitive polynomial 0x11D.
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = x;
  LOG[x] = i;
  x <<= 1;
  if (x & 0x100) x ^= 0x11d;
}
for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];

const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

function rsGenerator(deg) {
  let g = [1];
  for (let i = 0; i < deg; i++) {
    const next = new Array(g.length + 1).fill(0);
    for (let j = 0; j < g.length; j++) {
      next[j] ^= g[j];
      next[j + 1] ^= gfMul(g[j], EXP[i]);
    }
    g = next;
  }
  return g;
}

function rsRemainder(data, ecLen) {
  const gen = rsGenerator(ecLen);
  const res = new Uint8Array(ecLen);
  for (const byte of data) {
    const factor = byte ^ res[0];
    res.copyWithin(0, 1);
    res[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let i = 0; i < ecLen; i++) res[i] ^= gfMul(gen[i + 1], factor);
    }
  }
  return res;
}

// Version parameters for ECC Level L (format bits: 01):
// [totalCodewords, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data, alignCenters]
const VERSIONS_L = [
  null,
  [26, 7, 1, 19, 0, 0, []],
  [44, 10, 1, 34, 0, 0, [6, 18]],
  [70, 15, 1, 55, 0, 0, [6, 22]],
  [100, 20, 1, 80, 0, 0, [6, 26]],
  [134, 26, 1, 108, 0, 0, [6, 30]],
  [172, 18, 2, 68, 0, 0, [6, 34]],
  [196, 20, 2, 78, 0, 0, [6, 22, 38]],
  [242, 24, 2, 97, 0, 0, [6, 24, 42]],
  [292, 30, 2, 116, 0, 0, [6, 26, 46]],
  [346, 18, 2, 68, 2, 69, [6, 28, 50]],
];

const totalDataCodewords = (p) => p[2] * p[3] + p[4] * p[5];

function pickVersion(byteLen) {
  for (let v = 1; v < VERSIONS_L.length; v++) {
    const capBits = totalDataCodewords(VERSIONS_L[v]) * 8;
    const headerBits = 4 + (v <= 9 ? 8 : 16);
    if (headerBits + byteLen * 8 <= capBits) return v;
  }
  throw new Error("QR payload too long");
}

function encodeData(bytes, version, p) {
  const dataCap = totalDataCodewords(p);
  const bits = [];
  const push = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  push(0b0100, 4); // byte mode
  push(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) push(b, 8);
  // Terminator (up to 4 zero bits)
  for (let i = 0; i < 4 && bits.length < dataCap * 8; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j++) val = (val << 1) | bits[i + j];
    codewords.push(val);
  }
  for (let pad = 0; codewords.length < dataCap; pad++) codewords.push(pad % 2 === 0 ? 0xec : 0x11);

  // Split into blocks and compute EC codewords
  const [, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data] = p;
  const blocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let i = 0; i < g1Blocks; i++) {
    const blk = codewords.slice(offset, offset + g1Data);
    offset += g1Data;
    blocks.push(blk);
    ecBlocks.push(rsRemainder(blk, ecPerBlock));
  }
  for (let i = 0; i < g2Blocks; i++) {
    const blk = codewords.slice(offset, offset + g2Data);
    offset += g2Data;
    blocks.push(blk);
    ecBlocks.push(rsRemainder(blk, ecPerBlock));
  }

  // Interleave
  const out = [];
  const maxData = Math.max(g1Data, g2Data);
  for (let i = 0; i < maxData; i++) {
    for (const blk of blocks) if (i < blk.length) out.push(blk[i]);
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const ec of ecBlocks) out.push(ec[i]);
  }
  return out;
}

// BCH(15, 5) for format info (ECC L = 01, mask 0..7)
function formatBits(mask) {
  const data = (0b01 << 3) | mask;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

// BCH(18, 6) for version info (versions >= 7)
function versionBits(version) {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
}

const MASK_FNS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function buildMatrix(version, alignCenters) {
  const size = 17 + version * 4;
  const mod = Array.from({ length: size }, () => new Int8Array(size));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));

  const set = (r, c, dark) => {
    mod[r][c] = dark ? 1 : 0;
    reserved[r][c] = 1;
  };

  const finder = (r0, c0) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = r0 + r, cc = c0 + c;
        if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
        const border = r === -1 || r === 7 || c === -1 || c === 7;
        const outer = r === 0 || r === 6 || c === 0 || c === 6;
        const center = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        set(rr, cc, !border && (outer || center));
      }
    }
  };
  finder(0, 0);
  finder(0, size - 7);
  finder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  for (const r0 of alignCenters) {
    for (const c0 of alignCenters) {
      if (reserved[r0][c0]) continue;
      for (let r = -2; r <= 2; r++) {
        for (let c = -2; c <= 2; c++) {
          const dark = Math.max(Math.abs(r), Math.abs(c)) === 2 || (r === 0 && c === 0);
          set(r0 + r, c0 + c, dark);
        }
      }
    }
  }

  // Reserve format info + dark module
  for (let i = 0; i < 9; i++) {
    if (!reserved[8][i]) set(8, i, false);
    if (!reserved[i][8]) set(i, 8, false);
  }
  for (let i = 0; i < 8; i++) {
    set(8, size - 1 - i, false);
    set(size - 1 - i, 8, false);
  }
  set(size - 8, 8, true);

  // Version info for v >= 7
  if (version >= 7) {
    const vb = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = Boolean((vb >>> i) & 1);
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(a, b, bit);
      set(b, a, bit);
    }
  }

  return { size, mod, reserved };
}

function writeFormat(mod, size, mask) {
  const fb = formatBits(mask);
  const bit = (i) => ((fb >>> i) & 1);
  // ISO/IEC 18004: MSB (bit 14) at (8,0) .. LSB (bit 0) at (0,8).
  for (let i = 0; i <= 5; i++) mod[8][i] = bit(14 - i);
  mod[8][7] = bit(8);
  mod[8][8] = bit(7);
  mod[7][8] = bit(6);
  for (let i = 0; i <= 5; i++) mod[i][8] = bit(i);
  // Split copy: MSB (bit 14) at (size-1,8) .. bit 8 at (size-7,8); bit 7 at (8,size-8) .. LSB (bit 0) at (8,size-1).
  for (let i = 0; i <= 6; i++) mod[size - 1 - i][8] = bit(14 - i);
  for (let i = 0; i <= 7; i++) mod[8][size - 8 + i] = bit(7 - i);
}

function penalty(mod, size) {
  let score = 0;
  // Run length
  for (let r = 0; r < size; r++) {
    let run = 1;
    for (let c = 1; c < size; c++) {
      if (mod[r][c] === mod[r][c - 1]) {
        run++;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else run = 1;
    }
  }
  for (let c = 0; c < size; c++) {
    let run = 1;
    for (let r = 1; r < size; r++) {
      if (mod[r][c] === mod[r - 1][c]) {
        run++;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else run = 1;
    }
  }
  // 2x2 blocks
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = mod[r][c];
      if (v === mod[r][c + 1] && v === mod[r + 1][c] && v === mod[r + 1][c + 1]) score += 3;
    }
  }
  // Balance
  let dark = 0;
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (mod[r][c]) dark++;
  const pct = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

export function qrMatrix(text) {
  const bytes = new TextEncoder().encode(text);
  const version = pickVersion(bytes.length);
  const params = VERSIONS_L[version];
  const codewords = encodeData(bytes, version, params);
  const { size, mod: base, reserved } = buildMatrix(version, params[6]);

  // Place data bits in zig-zag order
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    const upward = ((size - 1 - col) >> 1) % 2 === 0;
    for (let i = 0; i < size; i++) {
      const r = upward ? size - 1 - i : i;
      for (let j = 0; j < 2; j++) {
        const c = col - j;
        if (reserved[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (codewords[bitIdx >> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        base[r][c] = bit;
      }
    }
  }

  let best = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const fn = MASK_FNS[mask];
    const m = base.map((row, r) => row.map((v, c) => (reserved[r][c] ? v : v ^ (fn(r, c) ? 1 : 0))));
    writeFormat(m, size, mask);
    const s = penalty(m, size);
    if (s < bestScore) {
      bestScore = s;
      best = m;
    }
  }
  return { size, modules: best };
}

const HEX_COLOR = /^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/i;

export function qrSvg(text, { margin = 4, dark = "#0c1416", light = "#ffffff" } = {}) {
  const { size, modules } = qrMatrix(text);
  const m = Number.isInteger(margin) ? Math.min(32, Math.max(0, margin)) : 4;
  const fg = HEX_COLOR.test(String(dark)) ? String(dark) : "#0c1416";
  const bg = HEX_COLOR.test(String(light)) ? String(light) : "#ffffff";
  const view = size + m * 2;
  const parts = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) parts.push(`M${c + m},${r + m}h1v1h-1z`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${view} ${view}" width="220" height="220" shape-rendering="crispEdges" role="img" aria-label="Setup QR-Code"><rect width="${view}" height="${view}" fill="${bg}"/><path d="${parts.join("")}" fill="${fg}"/></svg>`;
}
