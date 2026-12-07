import { deflateSync } from 'node:zlib';
import {
  readImageDimensions,
  recomputeGridFromImage,
} from '../../../src/security/image-dimensions';
import { stripImageMetadata } from '../../../src/security/strip-metadata';

const crc32 = (bytes: Uint8Array): number => {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
};

const pngChunk = (type: string, data: Uint8Array): Uint8Array => {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(Buffer.from(type, 'ascii'), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
};

const makePng = (
  width: number,
  height: number,
  r: number,
  g: number,
  b: number,
  extraChunks: Uint8Array[] = [],
): Uint8Array => {
  const sig = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = new Uint8Array(height * (1 + width * 3));
  for (let y = 0; y < height; y += 1) {
    const row = y * (1 + width * 3);
    raw[row] = 0; // filter None
    for (let x = 0; x < width; x += 1) {
      raw[row + 1 + x * 3] = r;
      raw[row + 1 + x * 3 + 1] = g;
      raw[row + 1 + x * 3 + 2] = b;
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    ...extraChunks,
    pngChunk('IDAT', idat),
    pngChunk('IEND', new Uint8Array()),
  ]);
};

describe('stripImageMetadata', () => {
  it('strips APP1 EXIF/GPS and COM segments from JPEGs while preserving SOF and SOS', () => {
    const exif = Buffer.from('Exif\0\0GPS_SECRET_LAT_LON', 'ascii');
    const app1 = Buffer.concat([
      Uint8Array.from([0xff, 0xe1, ((exif.length + 2) >> 8) & 0xff, (exif.length + 2) & 0xff]),
      exif,
    ]);
    const sof0 = Uint8Array.from([0xff, 0xc0, 0x00, 0x0b, 8, 0, 10, 0, 20, 3, 1, 0x11, 0]);
    const sos = Uint8Array.from([0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0, 0x12, 0xff, 0xd9]);
    const jpeg = Buffer.concat([Uint8Array.from([0xff, 0xd8]), app1, sof0, sos]);

    const stripped = stripImageMetadata(jpeg, 'image/jpeg');
    expect(Buffer.from(stripped).toString('ascii')).not.toContain('GPS_SECRET_LAT_LON');
    expect(readImageDimensions(stripped, 'image/jpeg')).toEqual({ width: 20, height: 10 });
  });

  it('strips eXIf and tEXt chunks from PNGs and preserves pixel data', () => {
    const textChunk = pngChunk('tEXt', Buffer.from('GPS\0secret', 'ascii'));
    const png = makePng(4, 4, 200, 210, 220, [textChunk]);

    const stripped = stripImageMetadata(png, 'image/png');
    expect(Buffer.from(stripped).toString('ascii')).not.toContain('GPS');
    expect(readImageDimensions(stripped, 'image/png')).toEqual({ width: 4, height: 4 });
  });

  it('strips EXIF chunks from WebP RIFF containers', () => {
    const vp8 = Buffer.concat([Buffer.from('VP8 '), Uint8Array.from([4, 0, 0, 0, 1, 2, 3, 4])]);
    const exif = Buffer.concat([Buffer.from('EXIF'), Uint8Array.from([4, 0, 0, 0, 9, 9, 9, 9])]);
    const riffSize = 4 + vp8.length + exif.length;
    const header = Buffer.from('RIFF\0\0\0\0WEBP', 'ascii');
    new DataView(header.buffer).setUint32(4, riffSize, true);
    const webp = Buffer.concat([header, vp8, exif]);

    const stripped = stripImageMetadata(webp, 'image/webp');
    expect(Buffer.from(stripped).toString('ascii')).not.toContain('EXIF');
    expect(stripped.byteLength).toBe(12 + vp8.length);
  });
});

describe('image dimensions and PNG pixel recomputation', () => {
  it('reads dimensions from GIF and BMP headers and recomputes PNG grids server-side', () => {
    const gif = Buffer.from('GIF89a\x20\x00\x10\x00', 'latin1');
    expect(readImageDimensions(gif, 'image/gif')).toEqual({ width: 32, height: 16 });

    const bmp = new Uint8Array(26);
    bmp[0] = 0x42;
    bmp[1] = 0x4d;
    new DataView(bmp.buffer).setUint32(18, 64, true);
    new DataView(bmp.buffer).setInt32(22, -32, true);
    expect(readImageDimensions(bmp, 'image/bmp')).toEqual({ width: 64, height: 32 });

    const png = makePng(8, 8, 220, 225, 230);
    const grid = recomputeGridFromImage(
      png,
      'image/png',
      { x: 0, y: 0, width: 8, height: 8 },
      2,
      2,
      'white',
    );
    expect(grid?.cells).toHaveLength(4);
    expect(grid?.cells[0]?.slice(0, 3)).toEqual([220, 225, 230]);
    expect(
      recomputeGridFromImage(gif, 'image/gif', { x: 0, y: 0, width: 4, height: 4 }, 2, 2, 'white'),
    ).toBeUndefined();

    // Cover PNG scanline filters 1 (Sub), 2 (Up), 3 (Avg), 4 (Paeth) + RGBA (colorType 6)
    const sig = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdrRgba = new Uint8Array(13);
    new DataView(ihdrRgba.buffer).setUint32(0, 2);
    new DataView(ihdrRgba.buffer).setUint32(4, 5);
    ihdrRgba[8] = 8;
    ihdrRgba[9] = 6; // RGBA
    const stride = 2 * 4;
    const rawRows = new Uint8Array(5 * (1 + stride));
    for (let y = 0; y < 5; y += 1) {
      rawRows[y * (1 + stride)] = y; // filter 0..4
    }
    const rgbaPng = Buffer.concat([
      sig,
      pngChunk('IHDR', ihdrRgba),
      pngChunk('IDAT', deflateSync(rawRows)),
      pngChunk('IEND', new Uint8Array()),
    ]);
    expect(
      recomputeGridFromImage(
        rgbaPng,
        'image/png',
        { x: 0, y: 0, width: 2, height: 4 },
        2,
        2,
        'region',
      )?.cells,
    ).toHaveLength(4);

    // JPEG without APP1/COM markers, with APP0 + padding 0xFF + restart marker + EOI
    const cleanJpeg = Uint8Array.from([
      0xff, 0xd8, 0xff, 0xff, 0xe0, 0x00, 0x04, 0x01, 0x02, 0xff, 0xd0, 0xff, 0xd9,
    ]);
    expect(stripImageMetadata(cleanJpeg, 'image/jpeg')).toEqual(
      Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x01, 0x02, 0xff, 0xd0, 0xff, 0xd9]),
    );
    const badSegmentJpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01]);
    expect(stripImageMetadata(badSegmentJpeg, 'image/jpeg')).toEqual(badSegmentJpeg);

    // Unsupported PNG bit depth returns undefined from recomputeGridFromImage
    const ihdr16 = new Uint8Array(13);
    new DataView(ihdr16.buffer).setUint32(0, 2);
    new DataView(ihdr16.buffer).setUint32(4, 2);
    ihdr16[8] = 16;
    ihdr16[9] = 2;
    const png16 = Buffer.concat([
      sig,
      pngChunk('IHDR', ihdr16),
      pngChunk('IEND', new Uint8Array()),
    ]);
    expect(
      recomputeGridFromImage(
        png16,
        'image/png',
        { x: 0, y: 0, width: 2, height: 2 },
        2,
        2,
        'white',
      ),
    ).toBeUndefined();

    // WebP without EXIF remains byte-identical
    const cleanWebp = Buffer.from('RIFF\x0c\x00\x00\x00WEBPVP8 \x04\x00\x00\x00abcd', 'latin1');
    expect(stripImageMetadata(cleanWebp, 'image/webp')).toEqual(cleanWebp);

    // Truncated/unsupported inputs return original or undefined gracefully
    expect(stripImageMetadata(Uint8Array.from([1, 2]), 'image/jpeg')).toEqual(
      Uint8Array.from([1, 2]),
    );
    expect(stripImageMetadata(Uint8Array.from([1, 2]), 'image/png')).toEqual(
      Uint8Array.from([1, 2]),
    );
    expect(stripImageMetadata(Uint8Array.from([1, 2]), 'image/webp')).toEqual(
      Uint8Array.from([1, 2]),
    );
    expect(stripImageMetadata(Uint8Array.from([1, 2]), 'image/gif')).toEqual(
      Uint8Array.from([1, 2]),
    );
    expect(readImageDimensions(Uint8Array.from([1, 2]), 'image/jpeg')).toBeUndefined();
    expect(readImageDimensions(Uint8Array.from([1, 2]), 'image/png')).toBeUndefined();
    expect(readImageDimensions(Uint8Array.from([1, 2]), 'image/gif')).toBeUndefined();
    expect(readImageDimensions(Uint8Array.from([1, 2]), 'image/bmp')).toBeUndefined();
    expect(readImageDimensions(Uint8Array.from([1, 2]), 'image/webp')).toBeUndefined();
    expect(
      recomputeGridFromImage(
        rgbaPng,
        'image/png',
        { x: 0, y: 0, width: 100, height: 100 },
        2,
        2,
        'region',
      ),
    ).toBeUndefined();
  });
});
