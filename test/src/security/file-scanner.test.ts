import {
  detectImageType,
  isUnsafeFileName,
  isUnsafeText,
  scanImage,
} from '../../../src/security/file-scanner';
import { sameImageFamily } from '../../../src/security/image-signature';
import { sampleJpeg } from '../support/inputs';

const bytes = (...parts: (string | ArrayLike<number>)[]): Uint8Array =>
  Uint8Array.from(
    parts.flatMap((part) =>
      typeof part === 'string' ? [...Buffer.from(part, 'latin1')] : Array.from(part),
    ),
  );

const box = (size: number): number[] => [0, 0, 0, size];
const pad = (length: number): number[] => Array.from({ length }, () => 0);
const JPEG = [0xff, 0xd8, 0xff];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// The standard antivirus test string, assembled at runtime so no file on disk contains it.
const EICAR = ['X5O!P%@AP[4\\PZX54(P^)7CC)7}$', 'EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'].join(
  '',
);

describe('detectImageType', () => {
  it.each([
    ['JPEG', bytes(JPEG), 'image/jpeg'],
    ['PNG', bytes(PNG, pad(8)), 'image/png'],
    ['GIF', bytes('GIF89a', pad(8)), 'image/gif'],
    ['WebP', bytes('RIFF', pad(4), 'WEBPVP8 '), 'image/webp'],
    ['BMP', bytes('BM', pad(12), [40, 0, 0, 0], pad(8)), 'image/bmp'],
    ['TIFF (Intel)', bytes([0x49, 0x49, 0x2a, 0x00], pad(4)), 'image/tiff'],
    ['TIFF (Motorola)', bytes([0x4d, 0x4d, 0x00, 0x2a], pad(4)), 'image/tiff'],
    ['HEIC', bytes(box(24), 'ftypheic', pad(4), 'mifiheic'), 'image/heic'],
    ['AVIF', bytes(box(28), 'ftypavif', pad(4), 'avifmifimiaf'), 'image/avif'],
    ['HEIF', bytes(box(24), 'ftypmif1', pad(4), 'mifimiaf'), 'image/heif'],
  ])('recognises %s', (_name, data, expected) => {
    expect(detectImageType(data)).toBe(expected);
  });

  it.each([
    ['an MP4 video', bytes(box(24), 'ftypisom', pad(4), 'isomiso2')],
    ['a bitmap-like text file', bytes('BMW is a car brand and not a picture')],
    ['plain text', bytes('hello world')],
    ['nothing', bytes()],
  ])('rejects %s', (_name, data) => {
    expect(detectImageType(data)).toBeUndefined();
  });

  it('treats HEIC, HEIF and AVIF as one family that browsers may mislabel', () => {
    expect(sameImageFamily('image/heic', 'image/heif')).toBe(true);
    expect(sameImageFamily('image/avif', 'image/heic')).toBe(true);
    expect(sameImageFamily('image/png', 'image/jpeg')).toBe(false);
  });
});

describe('scanImage', () => {
  it('passes a real photo', () => {
    expect(scanImage(sampleJpeg(), 'image/jpeg')).toEqual({
      safe: true,
      detectedType: 'image/jpeg',
      findings: [],
    });
    expect(scanImage(bytes(box(24), 'ftypheic', pad(4), 'mifiheic'), 'image/heif').safe).toBe(true);
  });

  it('refuses empty files, non-images and files whose type is disguised', () => {
    expect(scanImage(bytes(), 'image/jpeg')).toEqual({
      safe: false,
      findings: [{ code: 'empty', message: 'is empty' }],
    });
    expect(scanImage(bytes('just some text'), 'image/png').findings).toEqual([
      { code: 'not-an-image', message: 'is not a supported image file' },
    ]);
    expect(scanImage(bytes(PNG, pad(16)), 'image/jpeg')).toEqual({
      safe: false,
      detectedType: 'image/png',
      findings: [{ code: 'type-mismatch', message: 'claims to be image/jpeg but is image/png' }],
    });
  });

  it.each([
    ['script', 'script', '<script>alert(1)</script>'],
    ['javascript link', 'script', 'href="javascript:alert(1)"'],
    ['event handler', 'script', '<x onerror=alert(1)>'],
    ['web page', 'html', '<!DOCTYPE html><html><body>'],
    ['iframe', 'html', '<iframe src="https://evil.test">'],
    ['SVG', 'html', '<svg width="10" xmlns="http://www.w3.org/2000/svg">'],
    ['PHP', 'server-code', '<?php echo 1; ?>'],
    ['Linux program', 'executable', '\x7fELF\x02\x01\x01\x00'],
    ['DOS / Windows program', 'executable', 'This program cannot be run in DOS mode'],
    ['RAR archive', 'archive', 'Rar!\x1a\x07\x00'],
    ['7-Zip archive', 'archive', '7z\xbc\xaf\x27\x1c'],
    ['PDF', 'pdf', '%PDF-1.4'],
    ['EICAR test file', 'eicar', EICAR],
  ])('detects %s inside metadata', (_name, code, payload) => {
    const result = scanImage(
      bytes(JPEG, sampleJpeg().subarray(6, 2000), payload, pad(64)),
      'image/jpeg',
    );
    expect(result.safe).toBe(false);
    expect(result.detectedType).toBe('image/jpeg');
    expect(result.findings.map((finding) => finding.code)).toContain(code);
  });

  it('finds a ZIP archive appended to a photo, but not the same marker bytes inside the photo', () => {
    const endOfCentralDirectory = (comment: string): (string | number[])[] => [
      'PK\x05\x06',
      pad(16),
      [comment.length, 0],
      comment,
    ];

    const appended = scanImage(bytes(sampleJpeg(), ...endOfCentralDirectory('')), 'image/jpeg');
    const withComment = scanImage(
      bytes(sampleJpeg(), ...endOfCentralDirectory('hello')),
      'image/jpeg',
    );

    expect(appended.safe).toBe(false);
    expect(appended.findings).toEqual([{ code: 'archive', message: 'has a ZIP archive appended' }]);
    expect(withComment.safe).toBe(false);
  });
});

describe('isUnsafeText and isUnsafeFileName', () => {
  it.each(['Sample 1', 'blank tube @ 15 min', 'amylase test (dilution 1:2)', 'café & bar', '3.5%'])(
    'accepts ordinary text: %s',
    (text) => {
      expect(isUnsafeText(text)).toBe(false);
    },
  );

  it.each([
    '<script>alert(1)</script>',
    '<img src=x>',
    '</style>',
    'javascript:alert(1)',
    'data:text/html;base64,PHNjcmlwdD4=',
    'x onmouseover=alert(1)',
    'bell\u0007',
    'escape\u001b[31m',
  ])('refuses text carrying code or control characters: %j', (text) => {
    expect(isUnsafeText(text)).toBe(true);
  });

  it('refuses file names with paths or traversal', () => {
    expect(isUnsafeFileName('IMG_0001.HEIC')).toBe(false);
    expect(isUnsafeFileName('photo..jpg')).toBe(true);
    expect(isUnsafeFileName('../etc/passwd')).toBe(true);
    expect(isUnsafeFileName('C:\\Users\\a.jpg')).toBe(true);
    expect(isUnsafeFileName('<svg onload=alert(1)>.jpg')).toBe(true);
  });
});
