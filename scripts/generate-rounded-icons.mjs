#!/usr/bin/env node
// Generate HearthLens app icons as a pure vector rasterization of the BrandLogo
// geometry (64x64 logical coordinate space), using 4x4 supersampling (SSAA).
//
// Zero third-party dependencies and zero bitmap masters: uses only Node built-in
// modules (fs / path / url / zlib). Re-running always produces byte-identical output.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const SIZES = [16, 24, 32, 48, 64, 128, 256];
// Apple ICNS container uses standard PNG chunks. `icp4/icp5/icp6` cover
// 16/32/64, `ic07/ic08/ic09/ic10` cover 128/256/512/1024, and the retina
// aliases `ic11..ic14` reuse 32/64/256/512 for crisp Finder/Dock rendering.
const ICNS_EXTRA_SIZES = [512, 1024];
const ICNS_TYPES = [
  ["icp4", 16],
  ["icp5", 32],
  ["icp6", 64],
  ["ic07", 128],
  ["ic08", 256],
  ["ic09", 512],
  ["ic10", 1024],
  ["ic11", 32],
  ["ic12", 64],
  ["ic13", 256],
  ["ic14", 512],
];
const SUPERSAMPLE = 4;
const LOGICAL_SIZE = 64;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const iconsDir = path.join(repoRoot, "src-tauri", "icons");

// -------------------- CRC32 / PNG encode --------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii");
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  typeBytes.copy(out, 4);
  data.copy(out, 8);
  const crc = crc32(Buffer.concat([typeBytes, data]));
  out.writeUInt32BE(crc, 8 + data.length);
  return out;
}

function encodePngRgba(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: None
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(
      raw,
      y * (stride + 1) + 1
    );
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// -------------------- Color / gradient helpers --------------------

function hexToRgb(hex) {
  return [
    parseInt(hex.slice(1, 3), 16) / 255,
    parseInt(hex.slice(3, 5), 16) / 255,
    parseInt(hex.slice(5, 7), 16) / 255,
  ];
}

function stop(pos, hex, alpha = 1) {
  const [r, g, b] = hexToRgb(hex);
  return { pos, r, g, b, a: alpha };
}

function evalStops(stops, t, out) {
  const u = t <= 0 ? 0 : t >= 1 ? 1 : t;
  if (u <= stops[0].pos) {
    out[0] = stops[0].r;
    out[1] = stops[0].g;
    out[2] = stops[0].b;
    out[3] = stops[0].a;
    return;
  }
  const last = stops[stops.length - 1];
  if (u >= last.pos) {
    out[0] = last.r;
    out[1] = last.g;
    out[2] = last.b;
    out[3] = last.a;
    return;
  }
  for (let i = 0; i < stops.length - 1; i++) {
    const s0 = stops[i];
    const s1 = stops[i + 1];
    if (u >= s0.pos && u <= s1.pos) {
      const span = s1.pos - s0.pos;
      const k = span <= 0 ? 0 : (u - s0.pos) / span;
      out[0] = s0.r + (s1.r - s0.r) * k;
      out[1] = s0.g + (s1.g - s0.g) * k;
      out[2] = s0.b + (s1.b - s0.b) * k;
      out[3] = s0.a + (s1.a - s0.a) * k;
      return;
    }
  }
}

function linearT(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 0) return 0;
  return ((px - x1) * dx + (py - y1) * dy) / len2;
}

function radialT(px, py, cx, cy, r) {
  if (r <= 0) return 0;
  return Math.hypot(px - cx, py - cy) / r;
}

// -------------------- Geometry helpers --------------------

function sdRoundRect(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - (hw - r);
  const qy = Math.abs(py - cy) - (hh - r);
  const ax = Math.max(qx, 0);
  const ay = Math.max(qy, 0);
  return Math.hypot(ax, ay) + Math.min(Math.max(qx, qy), 0) - r;
}

function distSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 <= 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function cross2(ax, ay, bx, by, px, py) {
  return (bx - ax) * (py - ay) - (by - ay) * (px - ax);
}

function insideTriangle(px, py, ax, ay, bx, by, cx, cy) {
  const d1 = cross2(ax, ay, bx, by, px, py);
  const d2 = cross2(bx, by, cx, cy, px, py);
  const d3 = cross2(cx, cy, ax, ay, px, py);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

// -------------------- Color stops --------------------

const BG_STOPS = [
  stop(0, "#2a3a52"),
  stop(0.52, "#172235"),
  stop(1, "#0a101d"),
];

const CARD_FILL_STOPS = [
  stop(0, "#9dc4f0", 0.12),
  stop(0.55, "#0f1a2c", 0.05),
  stop(1, "#050a13", 0.25),
];

const CARD_STROKE_STOPS = [
  stop(0, "#d7e9ff", 0.55),
  stop(0.5, "#9db9d8", 0.22),
  stop(1, "#7ea2c9", 0.38),
];

const GLOW_STOPS = [
  stop(0, "#38bdf8", 0.5),
  stop(0.55, "#2563eb", 0.2),
  stop(1, "#1d4ed8", 0),
];

const LENS_RING_STOPS = [
  stop(0, "#f2f9ff", 0.95),
  stop(0.24, "#b9d3ee", 0.78),
  stop(0.5, "#7897b9", 0.55),
  stop(0.72, "#a9c8e8", 0.72),
  stop(1, "#e5f3ff", 0.9),
];

const LENS_INNER_STOPS = [
  stop(0, "#0c1626", 0.96),
  stop(0.62, "#101c30", 0.9),
  stop(1, "#1a2c47", 0.86),
];

const SHEEN_STOPS = [stop(0, "#ffffff", 0.62), stop(1, "#ffffff", 0)];

const FACET_TL_STOPS = [
  stop(0, "#dff6ff"),
  stop(0.55, "#8fdcff"),
  stop(1, "#38bdf8"),
];
const FACET_TR_STOPS = [
  stop(0, "#c3ecff"),
  stop(0.55, "#5bc7fb"),
  stop(1, "#2b8fe6"),
];
const FACET_BL_STOPS = [
  stop(0, "#7dd3fc"),
  stop(0.55, "#38bdf8"),
  stop(1, "#1d6fe0"),
];
const FACET_BR_STOPS = [
  stop(0, "#60c8ff"),
  stop(0.55, "#2f9bf0"),
  stop(1, "#2563eb"),
];

const REFRACTION_STOPS = [
  stop(0, "#ffffff", 0.2),
  stop(0.5, "#f0fbff", 0.95),
  stop(1, "#bae6fd", 0.35),
];

const EDGE_HIGHLIGHT_RGB = hexToRgb("#dceeff");
const EDGE_HIGHLIGHT_ALPHA = 0.2;

// CSS linear-gradient(145deg) endpoints spanning the 64x64 box.
const BG_ANGLE = (145 * Math.PI) / 180;
const BG_DIR_X = Math.sin(BG_ANGLE);
const BG_DIR_Y = -Math.cos(BG_ANGLE);
const BG_HALF = 32 * (Math.abs(BG_DIR_X) + Math.abs(BG_DIR_Y));
const BG_X1 = 32 - BG_DIR_X * BG_HALF;
const BG_Y1 = 32 - BG_DIR_Y * BG_HALF;
const BG_X2 = 32 + BG_DIR_X * BG_HALF;
const BG_Y2 = 32 + BG_DIR_Y * BG_HALF;

const CRYSTAL_TOP = [32, 21.1];
const CRYSTAL_LEFT = [24.4, 32.3];
const CRYSTAL_BOTTOM = [32, 43.4];
const CRYSTAL_RIGHT = [39.6, 32.3];
const CRYSTAL_CENTER = [32, 32.3];

// -------------------- Painter's-order sample compositing --------------------

// Preallocated gradient evaluation output [r, g, b, a]
const scratch = new Float64Array(4);

function blend(state, r, g, b, a) {
  if (a <= 0) return;
  if (a > 1) a = 1;
  const inv = 1 - a;
  state[0] = r * a + state[0] * inv;
  state[1] = g * a + state[1] * inv;
  state[2] = b * a + state[2] * inv;
  state[3] = a + state[3] * inv;
}

function sampleLayer(px, py, state) {
  // 1. Outer rounded-square base (dark night cold blue, 145deg gradient).
  const sdBase = sdRoundRect(px, py, 32, 32, 30.2, 30.2, 15.2);
  const inBase = sdBase <= 0;
  if (inBase) {
    evalStops(BG_STOPS, linearT(px, py, BG_X1, BG_Y1, BG_X2, BG_Y2), scratch);
    blend(state, scratch[0], scratch[1], scratch[2], 1);
    // Subtle cool-white inner rim highlight clipped strictly inside the base.
    if (sdBase >= -0.85) {
      blend(
        state,
        EDGE_HIGHLIGHT_RGB[0],
        EDGE_HIGHLIGHT_RGB[1],
        EDGE_HIGHLIGHT_RGB[2],
        EDGE_HIGHLIGHT_ALPHA
      );
    }
  }

  // 2. Vertical card silhouette.
  const sdCard = sdRoundRect(px, py, 32, 32, 15.8, 22.6, 5.4);
  if (sdCard <= 0) {
    evalStops(CARD_FILL_STOPS, linearT(px, py, 32, 9, 32, 55), scratch);
    blend(state, scratch[0], scratch[1], scratch[2], scratch[3]);
  }
  if (Math.abs(sdCard) <= 0.85) {
    evalStops(CARD_STROKE_STOPS, linearT(px, py, 17, 10, 48, 54), scratch);
    blend(state, scratch[0], scratch[1], scratch[2], scratch[3]);
  }
  const sdCardInner = sdRoundRect(px, py, 32, 32, 13.7, 20.5, 3.8);
  if (Math.abs(sdCardInner) <= 0.4) {
    const rgb = hexToRgb("#cfe4fa");
    blend(state, rgb[0], rgb[1], rgb[2], 0.14);
  }

  // 3. Soft ice-blue glow.
  const dCenter = Math.hypot(px - 32, py - 32);
  const dGlow = Math.hypot(px - 32, py - 32.5);
  if (dGlow <= 17.5) {
    evalStops(GLOW_STOPS, dGlow / 17.5, scratch);
    blend(state, scratch[0], scratch[1], scratch[2], scratch[3]);
  }

  // 4. Frosted silver-blue optical lens ring.
  if (Math.abs(dCenter - 15.9) <= 1.8) {
    evalStops(LENS_RING_STOPS, linearT(px, py, 17, 17, 47, 47), scratch);
    blend(state, scratch[0], scratch[1], scratch[2], scratch[3]);
  }
  if (dCenter <= 14.1) {
    evalStops(LENS_INNER_STOPS, radialT(px, py, 32, 32, 15), scratch);
    blend(state, scratch[0], scratch[1], scratch[2], scratch[3]);
  }
  if (Math.abs(dCenter - 14.1) <= 0.35) {
    const rgb = hexToRgb("#0a1220");
    blend(state, rgb[0], rgb[1], rgb[2], 0.65);
  }
  if (Math.abs(dCenter - 17.7) <= 0.3) {
    const rgb = hexToRgb("#eaf5ff");
    blend(state, rgb[0], rgb[1], rgb[2], 0.28);
  }
  if (Math.abs(dCenter - 14.9) <= 0.575) {
    let deg = (Math.atan2(py - 32, px - 32) * 180) / Math.PI;
    if (deg < -180) deg += 360;
    if (deg >= -134.5 && deg <= -56.5) {
      evalStops(SHEEN_STOPS, linearT(px, py, 22, 18, 38, 27), scratch);
      blend(state, scratch[0], scratch[1], scratch[2], scratch[3]);
    } else if (deg >= 34.9 && deg <= 110.1) {
      const rgb = hexToRgb("#dff2ff");
      blend(state, rgb[0], rgb[1], rgb[2], 0.26);
    }
  }

  // 5. Faceted ice-blue mana crystal rhombic prism.
  if (
    insideTriangle(
      px,
      py,
      CRYSTAL_TOP[0],
      CRYSTAL_TOP[1],
      CRYSTAL_LEFT[0],
      CRYSTAL_LEFT[1],
      CRYSTAL_CENTER[0],
      CRYSTAL_CENTER[1]
    )
  ) {
    evalStops(FACET_TL_STOPS, linearT(px, py, 32, 21, 24, 33), scratch);
    blend(state, scratch[0], scratch[1], scratch[2], 1);
  }
  if (
    insideTriangle(
      px,
      py,
      CRYSTAL_TOP[0],
      CRYSTAL_TOP[1],
      CRYSTAL_RIGHT[0],
      CRYSTAL_RIGHT[1],
      CRYSTAL_CENTER[0],
      CRYSTAL_CENTER[1]
    )
  ) {
    evalStops(FACET_TR_STOPS, linearT(px, py, 32, 21, 40, 33), scratch);
    blend(state, scratch[0], scratch[1], scratch[2], 1);
  }
  if (
    insideTriangle(
      px,
      py,
      CRYSTAL_LEFT[0],
      CRYSTAL_LEFT[1],
      CRYSTAL_BOTTOM[0],
      CRYSTAL_BOTTOM[1],
      CRYSTAL_CENTER[0],
      CRYSTAL_CENTER[1]
    )
  ) {
    evalStops(FACET_BL_STOPS, linearT(px, py, 24, 32, 32, 43), scratch);
    blend(state, scratch[0], scratch[1], scratch[2], 1);
  }
  if (
    insideTriangle(
      px,
      py,
      CRYSTAL_RIGHT[0],
      CRYSTAL_RIGHT[1],
      CRYSTAL_BOTTOM[0],
      CRYSTAL_BOTTOM[1],
      CRYSTAL_CENTER[0],
      CRYSTAL_CENTER[1]
    )
  ) {
    evalStops(FACET_BR_STOPS, linearT(px, py, 40, 32, 32, 43), scratch);
    blend(state, scratch[0], scratch[1], scratch[2], 1);
  }

  // Axis hairlines.
  const dAxisV = distSegment(px, py, 32, 21.1, 32, 43.4);
  const dAxisH = distSegment(px, py, 24.4, 32.3, 39.6, 32.3);
  if (Math.min(dAxisV, dAxisH) <= 0.175) {
    const rgb = hexToRgb("#e8f8ff");
    blend(state, rgb[0], rgb[1], rgb[2], 0.38);
  }

  // Outer diamond outline.
  const dDiamond = Math.min(
    distSegment(px, py, CRYSTAL_TOP[0], CRYSTAL_TOP[1], CRYSTAL_LEFT[0], CRYSTAL_LEFT[1]),
    distSegment(px, py, CRYSTAL_LEFT[0], CRYSTAL_LEFT[1], CRYSTAL_BOTTOM[0], CRYSTAL_BOTTOM[1]),
    distSegment(
      px,
      py,
      CRYSTAL_BOTTOM[0],
      CRYSTAL_BOTTOM[1],
      CRYSTAL_RIGHT[0],
      CRYSTAL_RIGHT[1]
    ),
    distSegment(px, py, CRYSTAL_RIGHT[0], CRYSTAL_RIGHT[1], CRYSTAL_TOP[0], CRYSTAL_TOP[1])
  );
  if (dDiamond <= 0.225) {
    const rgb = hexToRgb("#eaf8ff");
    blend(state, rgb[0], rgb[1], rgb[2], 0.55);
  }

  // Horizontal refraction highlight.
  if (distSegment(px, py, 24.6, 32.3, 39.4, 32.3) <= 0.425) {
    evalStops(REFRACTION_STOPS, linearT(px, py, 24, 32.3, 40, 32.3), scratch);
    blend(state, scratch[0], scratch[1], scratch[2], scratch[3]);
  }

  // Upper-left ridge highlight.
  if (distSegment(px, py, 29.6, 23.6, 31.2, 26.2) <= 0.275) {
    const rgb = hexToRgb("#ffffff");
    blend(state, rgb[0], rgb[1], rgb[2], 0.7);
  }
}

function renderTarget(size) {
  const out = new Uint8Array(size * size * 4);
  const scale = LOGICAL_SIZE / size;
  const state = new Float64Array(4);
  const subStep = 1 / SUPERSAMPLE;
  const samplesPerPixel = SUPERSAMPLE * SUPERSAMPLE;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumA = 0;
      for (let sj = 0; sj < SUPERSAMPLE; sj++) {
        const ly = (py + (sj + 0.5) * subStep) * scale;
        for (let si = 0; si < SUPERSAMPLE; si++) {
          const lx = (px + (si + 0.5) * subStep) * scale;
          state[0] = 0;
          state[1] = 0;
          state[2] = 0;
          state[3] = 0;
          sampleLayer(lx, ly, state);
          sumR += state[0];
          sumG += state[1];
          sumB += state[2];
          sumA += state[3];
        }
      }
      const o = (py * size + px) * 4;
      const avgA = sumA / samplesPerPixel;
      if (avgA <= 0) {
        out[o] = 0;
        out[o + 1] = 0;
        out[o + 2] = 0;
        out[o + 3] = 0;
        continue;
      }
      const r = sumR / samplesPerPixel / avgA;
      const g = sumG / samplesPerPixel / avgA;
      const b = sumB / samplesPerPixel / avgA;
      out[o] = Math.round(Math.max(0, Math.min(1, r)) * 255);
      out[o + 1] = Math.round(Math.max(0, Math.min(1, g)) * 255);
      out[o + 2] = Math.round(Math.max(0, Math.min(1, b)) * 255);
      out[o + 3] = Math.round(Math.max(0, Math.min(1, avgA)) * 255);
    }
  }
  return out;
}

// -------------------- ICO build --------------------

function buildIco(frames) {
  const count = frames.length;
  const header = Buffer.alloc(6 + count * 16);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);
  let offset = header.length;
  frames.forEach((frame, index) => {
    const entry = 6 + index * 16;
    header[entry] = frame.size === 256 ? 0 : frame.size;
    header[entry + 1] = frame.size === 256 ? 0 : frame.size;
    header[entry + 2] = 0; // color count
    header[entry + 3] = 0; // reserved
    header.writeUInt16LE(0, entry + 4); // planes
    header.writeUInt16LE(32, entry + 6); // bits per pixel
    header.writeUInt32LE(frame.png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += frame.png.length;
  });
  return Buffer.concat([header, ...frames.map((frame) => frame.png)]);
}

// Build a standard Apple ICNS container:
//   "icns" + 4-byte big-endian total file length + repeated
//   [4-byte ASCII chunk type][4-byte big-endian chunk length incl. 8-byte header][PNG bytes]
function buildIcns(frames) {
  const pngBySize = new Map(frames.map((frame) => [frame.size, frame.png]));
  const chunks = [];
  for (const [type, size] of ICNS_TYPES) {
    const png = pngBySize.get(size);
    if (!png) throw new Error(`ICNS ${type}: missing ${size}x${size} PNG frame`);
    const header = Buffer.alloc(8);
    header.write(type, 0, 4, "ascii");
    header.writeUInt32BE(8 + png.length, 4);
    chunks.push(Buffer.concat([header, png]));
  }
  const body = Buffer.concat(chunks);
  const fileHeader = Buffer.alloc(8);
  fileHeader.write("icns", 0, 4, "ascii");
  fileHeader.writeUInt32BE(8 + body.length, 4);
  return Buffer.concat([fileHeader, body]);
}

function alphaAt(rgba, size, x, y) {
  return rgba[(y * size + x) * 4 + 3];
}

function pixelAt(rgba, size, x, y) {
  const o = (y * size + x) * 4;
  return [rgba[o], rgba[o + 1], rgba[o + 2], rgba[o + 3]];
}

function printAlphaMatrix(label, rgba, size, width = 4) {
  const rows = [];
  for (let y = 0; y < width; y++) {
    const row = [];
    for (let x = 0; x < width; x++) row.push(String(alphaAt(rgba, size, x, y)).padStart(3, " "));
    rows.push(row.join(" "));
  }
  console.log(`${label} top-left ${width}x${width} alpha:\n${rows.join("\n")}`);
}

function main() {
  const frames = [];
  for (const size of SIZES) {
    const rgba = renderTarget(size);
    const corners = [
      alphaAt(rgba, size, 0, 0),
      alphaAt(rgba, size, size - 1, 0),
      alphaAt(rgba, size, 0, size - 1),
      alphaAt(rgba, size, size - 1, size - 1),
    ];
    if (corners.some((alpha) => alpha !== 0)) {
      throw new Error(`${size}x${size}: corner alpha must be 0, got ${corners.join(",")}`);
    }
    const center = pixelAt(rgba, size, Math.floor(size / 2), Math.floor(size / 2));
    if (center[3] !== 255) {
      throw new Error(`${size}x${size}: center pixel must be opaque, got alpha=${center[3]}`);
    }
    if (center[2] <= center[0]) {
      throw new Error(
        `${size}x${size}: center crystal must lean cold blue (B > R), got rgb=${center.slice(0, 3).join(",")}`
      );
    }
    const png = encodePngRgba(size, size, rgba);
    frames.push({ size, png });
    console.log(
      `${size}x${size}: png=${png.length} bytes, corners=[${corners.join(",")}], center=[${center.join(
        ","
      )}]`
    );
    if (size === 16 || size === 24 || size === 32) {
      printAlphaMatrix(`${size}x${size}`, rgba, size, 4);
    }
  }
  const ico = buildIco(frames);
  fs.mkdirSync(iconsDir, { recursive: true });
  fs.writeFileSync(path.join(iconsDir, "icon.ico"), ico);
  const png32 = frames.find((frame) => frame.size === 32).png;
  const png128 = frames.find((frame) => frame.size === 128).png;
  const png256 = frames.find((frame) => frame.size === 256).png;
  fs.writeFileSync(path.join(iconsDir, "32x32.png"), png32);
  fs.writeFileSync(path.join(iconsDir, "128x128.png"), png128);
  fs.writeFileSync(path.join(iconsDir, "128x128@2x.png"), png256);

  // Render the extra large sizes needed only by the macOS ICNS container.
  const icnsFrames = frames.slice();
  for (const size of ICNS_EXTRA_SIZES) {
    const rgba = renderTarget(size);
    const center = pixelAt(rgba, size, Math.floor(size / 2), Math.floor(size / 2));
    if (center[3] !== 255 || center[2] <= center[0]) {
      throw new Error(`${size}x${size}: ICNS frame sanity check failed`);
    }
    const png = encodePngRgba(size, size, rgba);
    icnsFrames.push({ size, png });
    console.log(`${size}x${size}: png=${png.length} bytes (ICNS)`);
  }
  const icns = buildIcns(icnsFrames);
  fs.writeFileSync(path.join(iconsDir, "icon.icns"), icns);

  console.log(
    `Wrote icon.ico (${ico.length} bytes, 7 frames), 32x32.png (${png32.length} bytes), 128x128.png (${png128.length} bytes), 128x128@2x.png (${png256.length} bytes), icon.icns (${icns.length} bytes, ${ICNS_TYPES.length} chunks)`
  );
}

main();
