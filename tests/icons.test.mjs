import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import zlib from "node:zlib";

const ICON_SIZES = [16, 24, 32, 48, 64, 128, 256];
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function readIcoFrames(filePath) {
  const ico = readFileSync(filePath);
  assert.equal(ico.readUInt16LE(0), 0, "ICO reserved field");
  assert.equal(ico.readUInt16LE(2), 1, "ICO type must be icon (1)");
  const count = ico.readUInt16LE(4);
  const frames = [];
  for (let i = 0; i < count; i++) {
    const entry = 6 + i * 16;
    const width = ico[entry] || 256;
    const height = ico[entry + 1] || 256;
    const colors = ico[entry + 2];
    const reserved = ico[entry + 3];
    const planes = ico.readUInt16LE(entry + 4);
    const bpp = ico.readUInt16LE(entry + 6);
    const bytes = ico.readUInt32LE(entry + 8);
    const offset = ico.readUInt32LE(entry + 12);
    assert.ok(offset >= 6 + count * 16, "frame offset must follow directory");
    assert.ok(offset + bytes <= ico.length, "frame payload must fit inside ICO");
    frames.push({
      width,
      height,
      colors,
      reserved,
      planes,
      bpp,
      bytes,
      offset,
      png: ico.subarray(offset, offset + bytes),
    });
  }
  return { ico, frames };
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePngRgba(png, label) {
  assert.ok(png.subarray(0, 8).equals(PNG_SIGNATURE), `${label}: PNG signature`);
  let offset = 8;
  let ihdr = null;
  const idat = [];
  let sawIend = false;
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString("ascii", offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") ihdr = data;
    else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") sawIend = true;
    offset += 12 + length;
  }
  assert.ok(ihdr && sawIend, `${label}: IHDR/IEND chunks required`);
  const width = ihdr.readUInt32BE(0);
  const height = ihdr.readUInt32BE(4);
  const bitDepth = ihdr[8];
  const colorType = ihdr[9];
  assert.equal(bitDepth, 8, `${label}: 8-bit PNG`);
  assert.ok(colorType === 6 || colorType === 2, `${label}: RGB/RGBA PNG`);
  assert.equal(ihdr[12], 0, `${label}: non-interlaced`);
  const channels = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  assert.equal(raw.length, (stride + 1) * height, `${label}: inflated byte count`);
  const rgba = new Uint8Array(width * height * 4);
  let prev = Buffer.alloc(stride);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const row = Buffer.from(raw.subarray(pos, pos + stride));
    pos += stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? row[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let value = row[x];
      if (filter === 1) value = (value + a) & 255;
      else if (filter === 2) value = (value + b) & 255;
      else if (filter === 3) value = (value + ((a + b) >> 1)) & 255;
      else if (filter === 4) value = (value + paeth(a, b, c)) & 255;
      else assert.equal(filter, 0, `${label}: unsupported PNG filter ${filter}`);
      row[x] = value;
    }
    for (let x = 0; x < width; x++) {
      const out = (y * width + x) * 4;
      if (channels === 4) {
        rgba[out] = row[x * 4];
        rgba[out + 1] = row[x * 4 + 1];
        rgba[out + 2] = row[x * 4 + 2];
        rgba[out + 3] = row[x * 4 + 3];
      } else {
        rgba[out] = row[x * 3];
        rgba[out + 1] = row[x * 3 + 1];
        rgba[out + 2] = row[x * 3 + 2];
        rgba[out + 3] = 255;
      }
    }
    prev = row;
  }
  return { width, height, bitDepth, colorType, rgba };
}

function alphaAt(frame, x, y) {
  return frame.rgba[(y * frame.width + x) * 4 + 3];
}

function pixelAt(frame, x, y) {
  const o = (y * frame.width + x) * 4;
  return [frame.rgba[o], frame.rgba[o + 1], frame.rgba[o + 2], frame.rgba[o + 3]];
}

function logicalPixel(frame, lx, ly) {
  const x = Math.min(frame.width - 1, Math.max(0, Math.floor((lx / 64) * frame.width)));
  const y = Math.min(frame.height - 1, Math.max(0, Math.floor((ly / 64) * frame.height)));
  return pixelAt(frame, x, y);
}

function loadIconSet() {
  const { frames } = readIcoFrames("src-tauri/icons/icon.ico");
  const decoded = frames.map((frame) => {
    const png = decodePngRgba(frame.png, `ICO frame ${frame.width}`);
    return { ...frame, ...png, png };
  });
  return { frames, decoded };
}

test("icon.ico embeds exactly 7 PNG frames at 16/24/32/48/64/128/256", () => {
  const { frames, decoded } = loadIconSet();
  assert.equal(frames.length, 7);
  assert.deepEqual(frames.map((frame) => frame.width), ICON_SIZES);
  assert.deepEqual(frames.map((frame) => frame.height), ICON_SIZES);
  for (const frame of frames) {
    assert.equal(frame.bpp, 32, `${frame.width}: 32 bpp`);
    assert.ok(frame.png.subarray(0, 8).equals(PNG_SIGNATURE), `${frame.width}: embedded PNG`);
  }
  for (const frame of decoded) {
    assert.equal(frame.width, frame.height);
    assert.equal(frame.bitDepth, 8);
    assert.equal(frame.colorType, 6, "RGBA PNG");
    assert.equal(frame.rgba.length, frame.width * frame.height * 4);
  }
});

test("32x32.png and 128x128.png are byte-identical to their ICO frames", () => {
  const { frames } = loadIconSet();
  const png32 = readFileSync("src-tauri/icons/32x32.png");
  const png128 = readFileSync("src-tauri/icons/128x128.png");
  const frame32 = frames.find((frame) => frame.width === 32);
  const frame128 = frames.find((frame) => frame.width === 128);
  assert.ok(frame32 && frame128);
  assert.equal(png32.equals(frame32.png), true, "32x32.png bytes must equal ICO 32x32 frame");
  assert.equal(png128.equals(frame128.png), true, "128x128.png bytes must equal ICO 128x128 frame");
  assert.equal(decodePngRgba(png32, "32x32.png").width, 32);
  assert.equal(decodePngRgba(png128, "128x128.png").width, 128);
});

test("every frame has clean transparent corners and an opaque cold-blue center", () => {
  const { decoded } = loadIconSet();
  for (const frame of decoded) {
    const size = frame.width;
    const corners = [
      [0, 0],
      [size - 1, 0],
      [0, size - 1],
      [size - 1, size - 1],
    ];
    for (const [x, y] of corners) {
      assert.equal(alphaAt(frame, x, y), 0, `${size}: corner (${x},${y}) alpha`);
      assert.deepEqual(
        pixelAt(frame, x, y),
        [0, 0, 0, 0],
        `${size}: corner (${x},${y}) must be clean transparent with no stray color`
      );
    }
    const mid = Math.floor(size / 2);
    const center = pixelAt(frame, mid, mid);
    assert.equal(center[3], 255, `${size}: center alpha must be 255`);
    assert.ok(center[0] + center[1] + center[2] > 0, `${size}: center must be non-empty`);
    assert.ok(center[2] > center[0], `${size}: center crystal must lean cold blue (B > R)`);
  }
});

test("16x16 and 32x32 corners show clear 4x4 SSAA rounded transparency", () => {
  const { decoded } = loadIconSet();
  for (const size of [16, 32]) {
    const frame = decoded.find((item) => item.width === size);
    assert.ok(frame, `${size}: frame exists`);
    const span = size === 16 ? 4 : 6;
    const matrix = [];
    for (let y = 0; y < span; y++) {
      for (let x = 0; x < span; x++) matrix.push(alphaAt(frame, x, y));
    }
    assert.equal(matrix[0], 0, `${size}: (0,0) must be fully transparent`);
    // Corner whitespace: top-left row/column starts transparent.
    assert.equal(alphaAt(frame, 1, 0), 0, `${size}: (1,0) must stay transparent`);
    assert.equal(alphaAt(frame, 0, 1), 0, `${size}: (0,1) must stay transparent`);
    const partial = new Set(matrix.filter((alpha) => alpha > 0 && alpha < 255));
    assert.ok(partial.size >= 3, `${size}: corner should show multiple AA alpha steps, got ${[...partial]}`);
    assert.equal(Math.max(...matrix), 255, `${size}: corner transitions to full opacity`);
    // Mirror symmetry is expected for a centered rounded square.
    assert.equal(alphaAt(frame, size - 1, 0), 0);
    assert.equal(alphaAt(frame, 0, size - 1), 0);
    assert.equal(alphaAt(frame, size - 1, size - 1), 0);
  }
});

test("frames carry a cold-blue dark background and ice-blue crystal", () => {
  const { decoded } = loadIconSet();
  for (const frame of decoded) {
    const size = frame.width;
    // Pure background sample at logical (10, 32): inside base, outside card/lens/glow.
    const bg = logicalPixel(frame, 10, 32);
    assert.equal(bg[3], 255, `${size}: background sample opaque`);
    assert.ok(bg[2] > bg[0], `${size}: background must lean cold blue (B > R)`);
    assert.ok(bg[2] - bg[0] >= 8, `${size}: background blue dominance too weak`);
    // Crystal facet sample (upper-left facet around logical (30, 28)).
    const crystal = logicalPixel(frame, 30, 27);
    assert.equal(crystal[3], 255, `${size}: crystal sample opaque`);
    assert.ok(crystal[2] > crystal[0], `${size}: crystal must lean ice blue (B > R)`);
    assert.ok(crystal[2] >= 120, `${size}: crystal should be visibly bright blue`);
  }
});

test("generator is pure vector using built-in modules only and never reads git masters", () => {
  const src = readFileSync("scripts/generate-rounded-icons.mjs", "utf8");
  assert.match(src, /node:zlib/);
  assert.match(src, /SUPERSAMPLE = 4/);
  assert.match(src, /LOGICAL_SIZE = 64/);
  assert.equal(/from\s+["'](?!node:)/.test(src), false, "generator must only import Node built-ins");
  assert.equal(/require\s*\(/.test(src), false, "generator must not use require");
  assert.equal(/child_process/.test(src), false, "generator must not spawn git or other processes");
  assert.equal(/git\s+show|execFileSync|execSync|spawnSync/.test(src), false, "no git master dependency");
  assert.equal(/HEAD:src-tauri/.test(src), false, "must not read ICO from git HEAD");
});

test("128x128@2x.png matches the 256px ICO frame and icon.icns is a valid ICNS container", () => {
  const { frames } = loadIconSet();
  const png256 = readFileSync("src-tauri/icons/128x128@2x.png");
  const frame256 = frames.find((frame) => frame.width === 256);
  assert.ok(frame256);
  assert.equal(png256.equals(frame256.png), true, "128x128@2x.png must equal the 256px ICO frame");
  assert.equal(decodePngRgba(png256, "128x128@2x.png").width, 256);

  const icns = readFileSync("src-tauri/icons/icon.icns");
  assert.equal(icns.toString("ascii", 0, 4), "icns");
  assert.equal(icns.readUInt32BE(4), icns.length, "ICNS total length header must match file size");
  let offset = 8;
  const chunks = new Map();
  while (offset < icns.length) {
    assert.ok(offset + 8 <= icns.length, "ICNS chunk header fits");
    const type = icns.toString("ascii", offset, offset + 4);
    const length = icns.readUInt32BE(offset + 4);
    assert.ok(length >= 8, `${type}: chunk length includes header`);
    assert.ok(offset + length <= icns.length, `${type}: chunk payload fits`);
    const payload = icns.subarray(offset + 8, offset + length);
    assert.ok(payload.subarray(0, 8).equals(PNG_SIGNATURE), `${type}: PNG payload`);
    assert.equal(chunks.has(type), false, `${type}: unique chunk`);
    chunks.set(type, payload);
    offset += length;
  }
  assert.equal(offset, icns.length, "ICNS chunks fill the container exactly");
  const expected = {
    icp4: 16,
    icp5: 32,
    icp6: 64,
    ic07: 128,
    ic08: 256,
    ic09: 512,
    ic10: 1024,
  };
  for (const [type, size] of Object.entries(expected)) {
    const payload = chunks.get(type);
    assert.ok(payload, `missing ICNS chunk ${type}`);
    const decoded = decodePngRgba(payload, `ICNS ${type}`);
    assert.equal(decoded.width, size, `${type}: width`);
    assert.equal(decoded.height, size, `${type}: height`);
    assert.equal(decoded.bitDepth, 8);
    assert.equal(decoded.colorType, 6);
  }
  // Retina aliases reuse the same crisp PNG frames.
  assert.ok(chunks.get("ic11").equals(chunks.get("icp5")));
  assert.ok(chunks.get("ic12").equals(chunks.get("icp6")));
  assert.ok(chunks.get("ic13").equals(chunks.get("ic08")));
  assert.ok(chunks.get("ic14").equals(chunks.get("ic09")));
});
