/**
 * Zero-WASM, zero-dependency dynamic 1200x630 Open Graph PNG renderer
 * for Cloudflare Workers Free Tier (<5ms CPU via pre-baked anti-aliased
 * glyph atlas + native C++ CompressionStream('deflate')).
 */
import { OG_FONTS, OG_LOGO } from "./og_atlas.js";

const W = 1200;
const H = 630;
const STRIDE = 1 + W * 3; // 1 PNG filter byte + RGB per pixel

let decodedAssetsPromise = null;
let cachedBaseCanvas = null;

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

async function zlibInflate(bytes) {
  const ds = new DecompressionStream("deflate");
  const writer = ds.writable.getWriter();
  writer.write(bytes);
  writer.close();
  const chunks = [];
  let total = 0;
  const reader = ds.readable.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

async function zlibDeflate(bytes) {
  const cs = new CompressionStream("deflate");
  const writer = cs.writable.getWriter();
  writer.write(bytes);
  writer.close();
  const chunks = [];
  let total = 0;
  const reader = cs.readable.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

async function getDecodedAssets() {
  if (!decodedAssetsPromise) {
    decodedAssetsPromise = (async () => {
      const logoPixels = await zlibInflate(b64ToBytes(OG_LOGO.b64));
      const fonts = {};
      for (const [name, spec] of Object.entries(OG_FONTS)) {
        const data = await zlibInflate(b64ToBytes(spec.b64));
        fonts[name] = { lh: spec.lh, g: spec.g, data };
      }
      return { logo: { w: OG_LOGO.w, h: OG_LOGO.h, data: logoPixels }, fonts };
    })();
  }
  return decodedAssetsPromise;
}

// Precomputed CRC32 table for PNG chunks
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(typeBytes, dataBytes) {
  let c = 0xffffffff;
  for (let i = 0; i < typeBytes.length; i += 1) {
    c = CRC_TABLE[(c ^ typeBytes[i]) & 0xff] ^ (c >>> 8);
  }
  for (let i = 0; i < dataBytes.length; i += 1) {
    c = CRC_TABLE[(c ^ dataBytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(typeStr, data) {
  const typeBytes = new Uint8Array([
    typeStr.charCodeAt(0),
    typeStr.charCodeAt(1),
    typeStr.charCodeAt(2),
    typeStr.charCodeAt(3)
  ]);
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length, false);
  out.set(typeBytes, 4);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(typeBytes, data), false);
  return out;
}

function createCanvas(bgR, bgG, bgB) {
  const buf = new Uint8Array(H * STRIDE);
  // Build one template scanline and stamp across all rows (fast bulk copy)
  const row = new Uint8Array(STRIDE);
  row[0] = 0; // PNG filter type 0 (None)
  for (let x = 0; x < W; x += 1) {
    const o = 1 + x * 3;
    row[o] = bgR;
    row[o + 1] = bgG;
    row[o + 2] = bgB;
  }
  for (let y = 0; y < H; y += 1) {
    buf.set(row, y * STRIDE);
  }
  return buf;
}

function blendPixel(buf, x, y, r, g, b, a) {
  if (x < 0 || x >= W || y < 0 || y >= H || a <= 0) return;
  const o = y * STRIDE + 1 + x * 3;
  if (a >= 255) {
    buf[o] = r;
    buf[o + 1] = g;
    buf[o + 2] = b;
    return;
  }
  const inv = 255 - a;
  buf[o] = (r * a + buf[o] * inv + 127) / 255;
  buf[o + 1] = (g * a + buf[o + 1] * inv + 127) / 255;
  buf[o + 2] = (b * a + buf[o + 2] * inv + 127) / 255;
}

function fillRect(buf, x0, y0, w, h, r, g, b) {
  const sx = Math.max(0, x0 | 0);
  const sy = Math.max(0, y0 | 0);
  const ex = Math.min(W, (x0 + w) | 0);
  const ey = Math.min(H, (y0 + h) | 0);
  for (let y = sy; y < ey; y += 1) {
    const base = y * STRIDE + 1;
    for (let x = sx; x < ex; x += 1) {
      const o = base + x * 3;
      buf[o] = r;
      buf[o + 1] = g;
      buf[o + 2] = b;
    }
  }
}

function fillRoundedRect(buf, x0, y0, w, h, radius, fillRgb, strokeRgb, strokeW = 2) {
  const x1 = x0 + w;
  const y1 = y0 + h;
  const r = Math.min(radius, Math.floor(w / 2), Math.floor(h / 2));
  const rIn = Math.max(0, r - strokeW);
  const r2 = r * r;
  const rIn2 = rIn * rIn;

  // Fast interior horizontal band (no corner math!)
  fillRect(buf, x0 + strokeW, y0 + r, w - strokeW * 2, h - r * 2, fillRgb[0], fillRgb[1], fillRgb[2]);
  if (strokeW > 0 && strokeRgb) {
    fillRect(buf, x0, y0 + r, strokeW, h - r * 2, strokeRgb[0], strokeRgb[1], strokeRgb[2]);
    fillRect(buf, x1 - strokeW, y0 + r, strokeW, h - r * 2, strokeRgb[0], strokeRgb[1], strokeRgb[2]);
    fillRect(buf, x0 + r, y0, w - r * 2, strokeW, strokeRgb[0], strokeRgb[1], strokeRgb[2]);
    fillRect(buf, x0 + r, y1 - strokeW, w - r * 2, strokeW, strokeRgb[0], strokeRgb[1], strokeRgb[2]);
  }
  fillRect(buf, x0 + r, y0 + strokeW, w - r * 2, r - strokeW, fillRgb[0], fillRgb[1], fillRgb[2]);
  fillRect(buf, x0 + r, y1 - r, w - r * 2, r - strokeW, fillRgb[0], fillRgb[1], fillRgb[2]);

  // 4 corners (small r x r loops)
  const corners = [
    [x0 + r, y0 + r, -1, -1],
    [x1 - r - 1, y0 + r, 1, -1],
    [x0 + r, y1 - r - 1, -1, 1],
    [x1 - r - 1, y1 - r - 1, 1, 1]
  ];
  for (const [cx, cy, sx, sy] of corners) {
    for (let dy = 0; dy <= r; dy += 1) {
      for (let dx = 0; dx <= r; dx += 1) {
        const d2 = dx * dx + dy * dy;
        if (d2 > r2) continue;
        const px = cx + dx * sx;
        const py = cy + dy * sy;
        if (strokeW > 0 && strokeRgb && d2 >= rIn2) {
          blendPixel(buf, px, py, strokeRgb[0], strokeRgb[1], strokeRgb[2], 255);
        } else {
          blendPixel(buf, px, py, fillRgb[0], fillRgb[1], fillRgb[2], 255);
        }
      }
    }
  }
}

function drawSoftGlow(buf, cx, cy, maxR, r, g, b, maxAlpha) {
  const sy = Math.max(0, (cy - maxR) | 0);
  const ey = Math.min(H, (cy + maxR) | 0);
  const sx = Math.max(0, (cx - maxR) | 0);
  const ex = Math.min(W, (cx + maxR) | 0);
  const maxR2 = maxR * maxR;
  for (let y = sy; y < ey; y += 1) {
    const dy = y - cy;
    const dy2 = dy * dy;
    const base = y * STRIDE + 1;
    for (let x = sx; x < ex; x += 1) {
      const dx = x - cx;
      const d2 = dx * dx + dy2;
      if (d2 >= maxR2) continue;
      const t = 1 - d2 / maxR2;
      const a = (t * t * maxAlpha) | 0;
      if (a <= 0) continue;
      const o = base + x * 3;
      const inv = 255 - a;
      buf[o] = (r * a + buf[o] * inv) >> 8;
      buf[o + 1] = (g * a + buf[o + 1] * inv) >> 8;
      buf[o + 2] = (b * a + buf[o + 2] * inv) >> 8;
    }
  }
}

function drawLogo(buf, logo, x0, y0) {
  const { w, h, data } = logo;
  for (let y = 0; y < h; y += 1) {
    const py = y0 + y;
    if (py < 0 || py >= H) continue;
    for (let x = 0; x < w; x += 1) {
      const idx = (y * w + x) * 4;
      const a = data[idx + 3];
      if (a === 0) continue;
      blendPixel(buf, x0 + x, py, data[idx], data[idx + 1], data[idx + 2], a);
    }
  }
}

function sanitizeRenderText(raw) {
  return String(raw || "")
    .replace(/[\u2013\u2014]/g, "\u2014")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[^\x20-\x7E\u00B7\u2014]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function measureText(font, text) {
  let w = 0;
  for (let i = 0; i < text.length; i += 1) {
    const g = font.g[text[i]] || font.g[" "];
    if (g) w += g[4];
  }
  return w;
}

function wrapLines(font, text, maxWidth, maxLines) {
  const clean = sanitizeRenderText(text);
  if (!clean) return [];
  const words = clean.split(" ");
  const lines = [];
  let cur = "";
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    const test = cur ? `${cur} ${word}` : word;
    if (measureText(font, test) <= maxWidth || !cur) {
      cur = test;
    } else {
      lines.push(cur);
      cur = word;
      if (lines.length >= maxLines - 1) {
        // Append remaining words onto last line with ellipsis if overflowing
        let rem = words.slice(i).join(" ");
        while (rem.length > 3 && measureText(font, `${rem}...`) > maxWidth) {
          rem = rem.slice(0, -1).trimEnd();
        }
        lines.push(measureText(font, words.slice(i).join(" ")) > maxWidth ? `${rem}...` : words.slice(i).join(" "));
        return lines;
      }
    }
  }
  if (cur) {
    if (measureText(font, cur) > maxWidth) {
      let cut = cur;
      while (cut.length > 3 && measureText(font, `${cut}...`) > maxWidth) {
        cut = cut.slice(0, -1).trimEnd();
      }
      cur = `${cut}...`;
    }
    lines.push(cur);
  }
  return lines.slice(0, maxLines);
}

function drawText(buf, font, text, x0, y0, rgb) {
  const clean = sanitizeRenderText(text);
  const [r, g, b] = rgb;
  let penX = x0 | 0;
  for (let i = 0; i < clean.length; i += 1) {
    const meta = font.g[clean[i]] || font.g[" "];
    if (!meta) continue;
    const [gx, gy, gw, gh, adv, offset] = meta;
    if (gw > 0 && gh > 0) {
      let pixIdx = 0;
      for (let row = 0; row < gh; row += 1) {
        const py = (y0 + gy + row) | 0;
        if (py < 0 || py >= H) {
          pixIdx += gw;
          continue;
        }
        const rowBase = py * STRIDE + 1;
        for (let col = 0; col < gw; col += 1) {
          const byteVal = font.data[offset + (pixIdx >> 1)];
          const nibble = (pixIdx & 1) === 0 ? (byteVal >> 4) : (byteVal & 0x0f);
          pixIdx += 1;
          if (nibble === 0) continue;
          const px = (penX + gx + col) | 0;
          if (px < 0 || px >= W) continue;
          const a = nibble * 17; // 0..15 -> 0..255
          const o = rowBase + px * 3;
          if (a >= 255) {
            buf[o] = r;
            buf[o + 1] = g;
            buf[o + 2] = b;
          } else {
            const inv = 255 - a;
            buf[o] = (r * a + buf[o] * inv) >> 8;
            buf[o + 1] = (g * a + buf[o + 1] * inv) >> 8;
            buf[o + 2] = (b * a + buf[o + 2] * inv) >> 8;
          }
        }
      }
    }
    penX += adv;
  }
}

function getBaseCanvas(logo, fonts) {
  if (cachedBaseCanvas) return cachedBaseCanvas.slice();
  const base = createCanvas(12, 13, 16); // #0c0d10
  drawSoftGlow(base, 130, 120, 380, 46, 204, 143, 36);
  fillRoundedRect(base, 44, 44, W - 88, H - 88, 26, [20, 22, 27], [41, 45, 54], 2);
  drawLogo(base, logo, 92, 88);
  drawText(base, fonts.brand, "AMAES Toolkit", 182, 95, [244, 244, 245]);
  fillRect(base, 92, 188, W - 184, 2, 38, 42, 51);
  drawText(base, fonts.pill, "study-tool-amaes.pages.dev", 92, H - 90, [139, 144, 154]);
  const rightText = "Independent Student Study Resource";
  const rightW = measureText(fonts.pill, rightText);
  drawText(base, fonts.pill, rightText, W - 92 - rightW, H - 90, [111, 117, 130]);
  cachedBaseCanvas = base;
  return cachedBaseCanvas.slice();
}

export async function renderDynamicOgPng({ kicker, title, subtitle, pills = [], badge = "" }) {
  const { logo, fonts } = await getDecodedAssets();

  const buf = getBaseCanvas(logo, fonts);

  // Kicker
  drawText(buf, fonts.pill, kicker || "FREE STUDY ARCHIVE", 182, 134, [52, 211, 153]);

  // Optional top-right subject/track code badge
  if (badge) {
    const cleanBadge = sanitizeRenderText(badge).slice(0, 18);
    const bw = measureText(fonts.brand, cleanBadge) + 36;
    const bx = W - 92 - bw;
    fillRoundedRect(buf, bx, 96, bw, 52, 14, [24, 38, 34], [52, 211, 153], 2);
    drawText(buf, fonts.brand, cleanBadge, bx + 18, 108, [110, 231, 183]);
  }

  // Title (up to 2 lines, auto-wrapped)
  const titleLines = wrapLines(fonts.title, title || "AMAES Toolkit", W - 184, 2);
  let y = 216;
  for (const line of titleLines) {
    drawText(buf, fonts.title, line, 92, y, [255, 255, 255]);
    y += 58;
  }

  // Subtitle (up to 2 lines)
  const subLines = wrapLines(fonts.sub, subtitle || "", W - 184, titleLines.length > 1 ? 2 : 3);
  y += 10;
  for (const line of subLines) {
    drawText(buf, fonts.sub, line, 92, y, [196, 199, 206]);
    y += 34;
  }

  // Pills row
  let px = 92;
  const py = 452;
  for (const rawPill of pills.slice(0, 4)) {
    const pill = sanitizeRenderText(rawPill);
    if (!pill) continue;
    const pw = measureText(fonts.pill, pill) + 32;
    if (px + pw > W - 92) break;
    fillRoundedRect(buf, px, py, pw, 40, 20, [29, 33, 41], [52, 57, 70], 2);
    drawText(buf, fonts.pill, pill, px + 16, py + 10, [228, 228, 231]);
    px += pw + 12;
  }

  // Encode PNG (IHDR + IDAT + IEND)
  const ihdr = new Uint8Array(13);
  const idv = new DataView(ihdr.buffer);
  idv.setUint32(0, W, false);
  idv.setUint32(4, H, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: Truecolor RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const idatData = await zlibDeflate(buf);
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const c1 = pngChunk("IHDR", ihdr);
  const c2 = pngChunk("IDAT", idatData);
  const c3 = pngChunk("IEND", new Uint8Array(0));

  const png = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  let off = 0;
  png.set(sig, off); off += sig.length;
  png.set(c1, off); off += c1.length;
  png.set(c2, off); off += c2.length;
  png.set(c3, off);
  return png;
}
