import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateSync } from "node:zlib";

// desktop/icons/purr.icns and purr.ico once shipped a 128 px image whose
// artwork stopped a third of the way down: macOS drew it for the About window
// and the app switcher, so the icon showed up cut off. Every image in both
// files must decode at its declared size and hold artwork from top to bottom.

/** Edge length in pixels of each image type macOS reads from an icns file. */
const PNG_TYPES: Record<string, number> = {
  icp4: 16,
  icp5: 32,
  icp6: 64,
  ic07: 128,
  ic08: 256,
  ic09: 512,
  ic10: 1024,
  ic11: 32,
  ic12: 64,
  ic13: 256,
  ic14: 512,
};
/** Packed RGB images; their alpha lives in the matching mask entry. */
const RGB_TYPES: Record<string, number> = { is32: 16, il32: 32, ih32: 48, it32: 128 };
/** 8-bit alpha masks, stored raw. */
const MASK_TYPES: Record<string, number> = { s8mk: 16, l8mk: 32, h8mk: 48, t8mk: 128 };
/** Entries that carry no image. */
const METADATA_TYPES = new Set(["TOC ", "icnV", "info", "name"]);

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

interface Alpha {
  width: number;
  height: number;
  /** Row-major alpha, one byte per pixel. */
  alpha: Uint8Array;
}

function readIcns(bytes: Uint8Array): Array<{ type: string; data: Uint8Array }> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  assert.equal(ascii(0), "icns", "file magic");
  assert.equal(view.getUint32(4), bytes.length, "declared file length");
  const entries: Array<{ type: string; data: Uint8Array }> = [];
  let at = 8;
  while (at < bytes.length) {
    const length = view.getUint32(at + 4);
    assert.ok(length >= 8 && at + length <= bytes.length, `entry at ${at} overruns the file`);
    entries.push({ type: ascii(at), data: bytes.subarray(at + 8, at + length) });
    at += length;
  }
  return entries;
}

/** Decodes an 8-bit, non-interlaced RGB or RGBA PNG down to its alpha channel. */
function decodePngAlpha(png: Uint8Array): Alpha {
  assert.deepEqual([...png.subarray(0, 8)], PNG_SIGNATURE, "PNG signature");
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let width = 0;
  let height = 0;
  let colorType = -1;
  const idat: Uint8Array[] = [];
  for (let at = 8; at < png.length;) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(...png.subarray(at + 4, at + 8));
    const data = png.subarray(at + 8, at + 8 + length);
    if (type === "IHDR") {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      assert.equal(data[8], 8, "bit depth");
      colorType = data[9] ?? -1;
      assert.equal(data[12], 0, "interlace method");
    } else if (type === "IDAT") {
      idat.push(data);
    }
    at += 12 + length;
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  assert.ok(channels > 0, `unsupported PNG colour type ${colorType}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  assert.equal(raw.length, height * (stride + 1), "decompressed image size");

  const alpha = new Uint8Array(width * height);
  let previous = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = Uint8Array.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? (line[x - channels] ?? 0) : 0;
      const up = previous[x] ?? 0;
      const upLeft = x >= channels ? (previous[x - channels] ?? 0) : 0;
      let predictor = 0;
      if (filter === 1) predictor = left;
      else if (filter === 2) predictor = up;
      else if (filter === 3) predictor = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const [pa, pb, pc] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - upLeft)];
        predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      } else assert.equal(filter, 0, `row ${y} filter type`);
      line[x] = ((line[x] ?? 0) + predictor) & 0xff;
    }
    for (let x = 0; x < width; x++) {
      alpha[y * width + x] = channels === 4 ? (line[x * 4 + 3] ?? 0) : 0xff;
    }
    previous = line;
  }
  return { width, height, alpha };
}

/** Checks a packed RGB entry unpacks to exactly size × size pixels. */
function assertPackedRgb(type: string, data: Uint8Array, size: number): void {
  // it32 starts with four zero bytes; the others start with the run data.
  let at = type === "it32" ? 4 : 0;
  for (let channel = 0; channel < 3; channel++) {
    let pixels = 0;
    while (pixels < size * size) {
      const code = data[at++];
      assert.ok(code !== undefined, `${type}: data ends inside channel ${channel}`);
      if (code < 0x80) {
        pixels += code + 1;
        at += code + 1;
      } else {
        pixels += code - 125;
        at += 1;
      }
    }
    assert.equal(pixels, size * size, `${type}: channel ${channel} pixel count`);
  }
  assert.equal(at, data.length, `${type}: trailing bytes after the image`);
}

/** Asserts each third of the image, top to bottom, has a visible pixel. */
function assertArtworkInEveryThird(type: string, { width, height, alpha }: Alpha): void {
  for (let third = 0; third < 3; third++) {
    const from = Math.floor((third * height) / 3);
    const to = Math.floor(((third + 1) * height) / 3);
    const rows = alpha.subarray(from * width, to * width);
    assert.ok(
      rows.some((a) => a > 0),
      `${type} (${width}x${height}): rows ${from}–${to - 1} are fully transparent`,
    );
  }
}

void test("every image in desktop/icons/purr.icns decodes at its size with artwork top to bottom", () => {
  const entries = readIcns(readFileSync(join(process.cwd(), "desktop/icons/purr.icns")));
  const types = entries.map((entry) => entry.type);
  assert.ok(types.includes("ic07"), "the 128 px image (ic07) is present");
  assert.ok(types.includes("ic10"), "the 1024 px image (ic10) is present");

  for (const { type, data } of entries) {
    const pngSize = PNG_TYPES[type];
    const rgbSize = RGB_TYPES[type];
    const maskSize = MASK_TYPES[type];
    if (pngSize !== undefined) {
      const image = decodePngAlpha(data);
      assert.deepEqual([image.width, image.height], [pngSize, pngSize], `${type} dimensions`);
      assertArtworkInEveryThird(type, image);
    } else if (rgbSize !== undefined) {
      assertPackedRgb(type, data, rgbSize);
    } else if (maskSize !== undefined) {
      assert.equal(data.length, maskSize * maskSize, `${type} mask size`);
      assertArtworkInEveryThird(type, { width: maskSize, height: maskSize, alpha: data });
    } else {
      assert.ok(METADATA_TYPES.has(type), `unexpected icns entry type ${JSON.stringify(type)}`);
    }
  }
});

/** Reads an ico file's directory; a stored width or height of 0 means 256. */
function readIco(bytes: Uint8Array): Array<{ size: number; data: Uint8Array }> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(view.getUint16(0, true), 0, "ico reserved field");
  assert.equal(view.getUint16(2, true), 1, "ico image type (1 = icon)");
  const count = view.getUint16(4, true);
  const entries: Array<{ size: number; data: Uint8Array }> = [];
  for (let i = 0; i < count; i++) {
    const record = 6 + 16 * i;
    const width = view.getUint8(record) || 256;
    const height = view.getUint8(record + 1) || 256;
    assert.equal(width, height, `ico entry ${i} is square`);
    const length = view.getUint32(record + 8, true);
    const offset = view.getUint32(record + 12, true);
    assert.ok(offset + length <= bytes.length, `ico entry ${i} overruns the file`);
    entries.push({ size: width, data: bytes.subarray(offset, offset + length) });
  }
  return entries;
}

/** Decodes a 32-bit uncompressed ico bitmap (BGRA rows, bottom-up) to its alpha channel. */
function decodeBmpAlpha(dib: Uint8Array): Alpha {
  const view = new DataView(dib.buffer, dib.byteOffset, dib.byteLength);
  const headerSize = view.getUint32(0, true);
  const width = view.getInt32(4, true);
  // The stored height covers the colour rows and the 1-bit AND mask below them.
  const height = view.getInt32(8, true) / 2;
  assert.equal(view.getUint16(14, true), 32, "ico bitmap bit depth");
  assert.equal(view.getUint32(16, true), 0, "ico bitmap compression");
  assert.ok(headerSize + width * height * 4 <= dib.length, "ico bitmap pixel data size");
  const alpha = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = headerSize + (height - 1 - y) * width * 4;
    for (let x = 0; x < width; x++) alpha[y * width + x] = dib[row + x * 4 + 3] ?? 0;
  }
  return { width, height, alpha };
}

void test("every image in desktop/icons/purr.ico decodes at its size with artwork top to bottom", () => {
  const entries = readIco(readFileSync(join(process.cwd(), "desktop/icons/purr.ico")));
  assert.ok(
    entries.some((entry) => entry.size === 128),
    "the 128 px image is present",
  );

  for (const [i, { size, data }] of entries.entries()) {
    const isPng = PNG_SIGNATURE.every((byte, at) => data[at] === byte);
    const image = isPng ? decodePngAlpha(data) : decodeBmpAlpha(data);
    const label = `ico entry ${i}`;
    assert.deepEqual([image.width, image.height], [size, size], `${label} dimensions`);
    assertArtworkInEveryThird(label, image);
  }
});
