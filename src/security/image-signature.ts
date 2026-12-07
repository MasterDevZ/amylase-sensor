import type { ImageType } from '../storage/object-storage';

/** How many leading bytes "detectImageType" needs to read. */
export const SIGNATURE_BYTES = 128;

const ascii = (bytes: Uint8Array, start: number, length: number): string =>
  String.fromCharCode(...bytes.subarray(start, start + length));

const startsWith = (bytes: Uint8Array, signature: readonly number[], offset = 0): boolean =>
  signature.every((value, index) => bytes[offset + index] === value);

const BMP_HEADER_SIZES = new Set([12, 40, 52, 56, 64, 108, 124]);

/**
 * Returns the image format indicated by the leading bytes ("magic number"), or undefined if it is not
 * one shared by the browser (to declare the real type) and the server (to verify it).
 */
export const detectImageType = (bytes: Uint8Array): ImageType | undefined => {
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) {
    return 'image/jpeg';
  }
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return 'image/png';
  }
  if (['GIF87a', 'GIF89a'].includes(ascii(bytes, 0, 6))) {
    return 'image/gif';
  }
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') {
    return 'image/webp';
  }
  if (
    ascii(bytes, 0, 2) === 'BM' &&
    bytes.length >= 18 &&
    BMP_HEADER_SIZES.has((bytes[14] ?? 0) | ((bytes[15] ?? 0) << 8))
  ) {
    return 'image/bmp';
  }
  if (startsWith(bytes, [0x49, 0x49, 0x2a, 0x00]) || startsWith(bytes, [0x4d, 0x4d, 0x00, 0x2a])) {
    return 'image/tiff';
  }
  if (ascii(bytes, 4, 4) === 'ftyp') {
    const boxSize =
      (((bytes[0] ?? 0) << 24) |
        ((bytes[1] ?? 0) << 16) |
        ((bytes[2] ?? 0) << 8) |
        (bytes[3] ?? 0)) >>>
      0;
    const brands = ascii(bytes, 8, Math.min(Math.max(boxSize - 8, 4), 64));
    if (/avi[fs]/.test(brands)) {
      return 'image/avif';
    }
    if (/hei[cxms]|hev[cxms]/.test(brands)) {
      return 'image/heic';
    }
    if (/mif1|msf1/.test(brands)) {
      return 'image/heif';
    }
  }
  return undefined;
};

/** Formats that may legitimately be reported under one another's MIME type by browsers. */
const FAMILY: Readonly<Record<ImageType, string>> = {
  'image/jpeg': 'jpeg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/tiff': 'tiff',
  'image/heic': 'isobmff',
  'image/heif': 'isobmff',
  'image/avif': 'isobmff',
};

export const sameImageFamily = (first: ImageType, second: ImageType): boolean =>
  FAMILY[first] === FAMILY[second];
