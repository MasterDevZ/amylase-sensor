import { inflateSync } from 'node:zlib';
import { measureGrid } from '../analysis/pixel-grid';
import type { GridMeasurement, PixelRect } from '../analysis/types';
import type { ImageType } from '../storage/object-storage';

export interface ImageDimensions {
  readonly width: number;
  readonly height: number;
}

const u16BE = (bytes: Uint8Array, at: number): number =>
  ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0);

const u32BE = (bytes: Uint8Array, at: number): number =>
  (((bytes[at] ?? 0) << 24) |
    ((bytes[at + 1] ?? 0) << 16) |
    ((bytes[at + 2] ?? 0) << 8) |
    (bytes[at + 3] ?? 0)) >>>
  0;

const u16LE = (bytes: Uint8Array, at: number): number =>
  (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8);

const u32LE = (bytes: Uint8Array, at: number): number =>
  ((bytes[at] ?? 0) |
    ((bytes[at + 1] ?? 0) << 8) |
    ((bytes[at + 2] ?? 0) << 16) |
    ((bytes[at + 3] ?? 0) << 24)) >>>
  0;

const jpegDimensions = (bytes: Uint8Array): ImageDimensions | undefined => {
  let offset = 2;
  while (offset + 4 < bytes.length) {
    if (bytes[offset] !== 0xff) break;
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset] ?? 0;
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) break;
    const len = u16BE(bytes, offset);
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && offset + 7 <= bytes.length) {
      const height = u16BE(bytes, offset + 3);
      const width = u16BE(bytes, offset + 5);
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    if (len < 2) break;
    offset += len;
  }
  return undefined;
};

const pngDimensions = (bytes: Uint8Array): ImageDimensions | undefined => {
  if (bytes.length < 24 || String.fromCharCode(...bytes.subarray(12, 16)) !== 'IHDR') {
    return undefined;
  }
  const width = u32BE(bytes, 16);
  const height = u32BE(bytes, 20);
  return width > 0 && height > 0 ? { width, height } : undefined;
};

const gifDimensions = (bytes: Uint8Array): ImageDimensions | undefined => {
  if (bytes.length < 10) return undefined;
  const width = u16LE(bytes, 6);
  const height = u16LE(bytes, 8);
  return width > 0 && height > 0 ? { width, height } : undefined;
};

const bmpDimensions = (bytes: Uint8Array): ImageDimensions | undefined => {
  if (bytes.length < 26) return undefined;
  const width = u32LE(bytes, 18);
  const rawHeight =
    bytes[22] !== undefined
      ? (bytes[22] |
          ((bytes[23] ?? 0) << 8) |
          ((bytes[24] ?? 0) << 16) |
          ((bytes[25] ?? 0) << 24)) >>
        0
      : 0;
  const height = Math.abs(rawHeight);
  return width > 0 && height > 0 ? { width, height } : undefined;
};

/** Reads pixel dimensions from common image container headers when available. */
export const readImageDimensions = (
  bytes: Uint8Array,
  type: ImageType,
): ImageDimensions | undefined => {
  if (type === 'image/jpeg') return jpegDimensions(bytes);
  if (type === 'image/png') return pngDimensions(bytes);
  if (type === 'image/gif') return gifDimensions(bytes);
  if (type === 'image/bmp') return bmpDimensions(bytes);
  return undefined;
};

const paeth = (a: number, b: number, c: number): number => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

const decodePngRgba = (
  bytes: Uint8Array,
): { width: number; height: number; data: Uint8ClampedArray } | undefined => {
  const dims = pngDimensions(bytes);
  if (dims === undefined || bytes.length < 33) return undefined;
  const bitDepth = bytes[24];
  const colorType = bytes[25];
  const interlace = bytes[28];
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || interlace !== 0) {
    return undefined;
  }
  const bpp = colorType === 6 ? 4 : 3;
  const idatParts: Uint8Array[] = [];
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const len = u32BE(bytes, offset);
    if (offset + 12 + len > bytes.length) return undefined;
    const chunkType = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    if (chunkType === 'IDAT') {
      idatParts.push(bytes.subarray(offset + 8, offset + 8 + len));
    } else if (chunkType === 'IEND') {
      break;
    }
    offset += 12 + len;
  }
  if (idatParts.length === 0) return undefined;
  const totalLen = idatParts.reduce((s, p) => s + p.byteLength, 0);
  const compressed = new Uint8Array(totalLen);
  let pos = 0;
  for (const part of idatParts) {
    compressed.set(part, pos);
    pos += part.byteLength;
  }
  let raw: Buffer;
  try {
    raw = inflateSync(compressed);
  } catch {
    return undefined;
  }
  const stride = dims.width * bpp;
  if (raw.length < dims.height * (1 + stride)) return undefined;
  const rgba = new Uint8ClampedArray(dims.width * dims.height * 4);
  const prevRow = new Uint8Array(stride);
  const curRow = new Uint8Array(stride);

  for (let y = 0; y < dims.height; y += 1) {
    const rowStart = y * (1 + stride);
    const filter = raw[rowStart] ?? 0;
    for (let x = 0; x < stride; x += 1) {
      const val = raw[rowStart + 1 + x] ?? 0;
      const a = x >= bpp ? (curRow[x - bpp] ?? 0) : 0;
      const b = prevRow[x] ?? 0;
      const c = x >= bpp ? (prevRow[x - bpp] ?? 0) : 0;
      if (filter === 0) curRow[x] = val;
      else if (filter === 1) curRow[x] = (val + a) & 0xff;
      else if (filter === 2) curRow[x] = (val + b) & 0xff;
      else if (filter === 3) curRow[x] = (val + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) curRow[x] = (val + paeth(a, b, c)) & 0xff;
      else return undefined;
    }
    for (let x = 0; x < dims.width; x += 1) {
      const src = x * bpp;
      const dst = (y * dims.width + x) * 4;
      rgba[dst] = curRow[src] ?? 0;
      rgba[dst + 1] = curRow[src + 1] ?? 0;
      rgba[dst + 2] = curRow[src + 2] ?? 0;
      rgba[dst + 3] = bpp === 4 ? (curRow[src + 3] ?? 255) : 255;
    }
    prevRow.set(curRow);
  }
  return { width: dims.width, height: dims.height, data: rgba };
};

/**
 * Recomputes a pixel grid on the server when a pure-Node lossless decoder is available (currently
 * 8-bit RGB/RGBA PNGs) so server-side research integrity checks can compare against browser values.
 */
export const recomputeGridFromImage = (
  bytes: Uint8Array,
  type: ImageType,
  area: PixelRect,
  cols: number,
  rows: number,
  mode: 'white' | 'region',
): GridMeasurement | undefined => {
  if (type !== 'image/png') {
    return undefined;
  }
  const decoded = decodePngRgba(bytes);
  if (decoded === undefined) {
    return undefined;
  }
  if (area.x + area.width > decoded.width || area.y + area.height > decoded.height) {
    return undefined;
  }
  return measureGrid(decoded.data, decoded.width, area, cols, rows, mode);
};
