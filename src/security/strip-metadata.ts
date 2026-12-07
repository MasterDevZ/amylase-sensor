import type { ImageType } from '../storage/object-storage';

const JPEG_STRIP_MARKERS = new Set([0xe1, 0xed, 0xfe]); // APP1 (EXIF/XMP), APP13 (IPTC), COM

const stripJpegMetadata = (bytes: Uint8Array): Uint8Array => {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return bytes;
  }
  const chunks: Uint8Array[] = [bytes.subarray(0, 2)];
  let offset = 2;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      chunks.push(bytes.subarray(offset));
      return concat(chunks);
    }
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.length) break;
    const marker = bytes[offset] ?? 0;
    offset += 1;
    if (marker === 0xda || marker === 0xd9) {
      // SOS or EOI: copy the rest of the image stream verbatim.
      chunks.push(new Uint8Array([0xff, marker]), bytes.subarray(offset));
      return concat(chunks);
    }
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      chunks.push(new Uint8Array([0xff, marker]));
      continue;
    }
    if (offset + 2 > bytes.length) {
      return bytes;
    }
    const segmentLength = ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
    const segmentEnd = offset + segmentLength;
    if (segmentLength < 2 || segmentEnd > bytes.length) {
      return bytes;
    }
    if (!JPEG_STRIP_MARKERS.has(marker)) {
      chunks.push(new Uint8Array([0xff, marker]), bytes.subarray(offset, segmentEnd));
    }
    offset = segmentEnd;
  }
  return concat(chunks);
};

const PNG_STRIP_CHUNKS = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME']);

const stripPngMetadata = (bytes: Uint8Array): Uint8Array => {
  if (bytes.length < 8) {
    return bytes;
  }
  const chunks: Uint8Array[] = [bytes.subarray(0, 8)];
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length =
      (((bytes[offset] ?? 0) << 24) |
        ((bytes[offset + 1] ?? 0) << 16) |
        ((bytes[offset + 2] ?? 0) << 8) |
        (bytes[offset + 3] ?? 0)) >>>
      0;
    const total = 12 + length;
    if (offset + total > bytes.length) {
      return bytes;
    }
    const type = String.fromCharCode(
      bytes[offset + 4] ?? 0,
      bytes[offset + 5] ?? 0,
      bytes[offset + 6] ?? 0,
      bytes[offset + 7] ?? 0,
    );
    if (!PNG_STRIP_CHUNKS.has(type)) {
      chunks.push(bytes.subarray(offset, offset + total));
    }
    offset += total;
    if (type === 'IEND') {
      break;
    }
  }
  return concat(chunks);
};

const WEBP_STRIP_CHUNKS = new Set(['EXIF', 'XMP ']);

const stripWebpMetadata = (bytes: Uint8Array): Uint8Array => {
  if (bytes.length < 12) {
    return bytes;
  }
  const chunks: Uint8Array[] = [bytes.subarray(12, 12)];
  let offset = 12;
  let stripped = false;
  while (offset + 8 <= bytes.length) {
    const fourCc = String.fromCharCode(
      bytes[offset] ?? 0,
      bytes[offset + 1] ?? 0,
      bytes[offset + 2] ?? 0,
      bytes[offset + 3] ?? 0,
    );
    const size =
      ((bytes[offset + 4] ?? 0) |
        ((bytes[offset + 5] ?? 0) << 8) |
        ((bytes[offset + 6] ?? 0) << 16) |
        ((bytes[offset + 7] ?? 0) << 24)) >>>
      0;
    const padded = size + (size % 2);
    if (offset + 8 + padded > bytes.length) {
      return bytes;
    }
    if (WEBP_STRIP_CHUNKS.has(fourCc)) {
      stripped = true;
    } else {
      chunks.push(bytes.subarray(offset, offset + 8 + padded));
    }
    offset += 8 + padded;
  }
  if (!stripped) {
    return bytes;
  }
  const body = concat(chunks);
  const header = new Uint8Array(12);
  header.set(bytes.subarray(0, 12));
  const riffSize = 4 + body.length;
  header[4] = riffSize & 0xff;
  header[5] = (riffSize >> 8) & 0xff;
  header[6] = (riffSize >> 16) & 0xff;
  header[7] = (riffSize >> 24) & 0xff;
  return concat([header, body]);
};

const concat = (parts: readonly Uint8Array[]): Uint8Array => {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  return out;
};

/** Removes EXIF/GPS/XMP/comment metadata blocks from supported image formats. */
export const stripImageMetadata = (bytes: Uint8Array, type: ImageType): Uint8Array => {
  if (type === 'image/jpeg') return stripJpegMetadata(bytes);
  if (type === 'image/png') return stripPngMetadata(bytes);
  if (type === 'image/webp') return stripWebpMetadata(bytes);
  return bytes;
};
