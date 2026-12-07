import type { ImageType } from '../storage/object-storage';
import { detectImageType, sameImageFamily } from './image-signature';

export { detectImageType } from './image-signature';

export interface ScanFinding {
  readonly code: string;
  readonly message: string;
}

export interface ScanResult {
  readonly safe: boolean;
  readonly detectedType?: ImageType;
  readonly findings: readonly ScanFinding[];
}

const IMAGE_FORMAT_LABEL: Readonly<Record<ImageType, string>> = {
  'image/jpeg': 'JPEG',
  'image/png': 'PNG',
  'image/heic': 'HEIC',
  'image/heif': 'HEIF',
  'image/webp': 'WebP',
  'image/avif': 'AVIF',
  'image/gif': 'GIF',
  'image/bmp': 'BMP',
  'image/tiff': 'TIFF',
};

const imageLabel = (type: ImageType): string => IMAGE_FORMAT_LABEL[type];

/** Byte patterns that never belong in a photo; long enough that random image data cannot match by chance. */
const DANGEROUS_CONTENT: readonly {
  readonly code: string;
  readonly pattern: RegExp;
  readonly message: string;
}[] = [
  {
    code: 'script',
    pattern:
      /<script[\s>/]|<\/script>|javascript:|vbscript:|\son(?:error|load|click|mouseover|focus)\s*=/i,
    message: 'contains script code',
  },
  {
    code: 'html',
    pattern:
      /<!doctype html|<html[\s>]|<iframe[\s>]|<object[\s>]|<embed[\s>]|<svg[\s>][^]{0,200}?xmlns/i,
    message: 'contains web page or SVG markup',
  },
  {
    code: 'server-code',
    pattern: /<\?php\s/i,
    message: 'contains server-side code',
  },
  {
    code: 'executable',
    // eslint-disable-next-line no-control-regex -- binary file signatures contain control bytes
    pattern: /This program cannot be run in DOS mode|\x7fELF[\x01\x02][\x01\x02]\x01/,
    message: 'contains an executable program',
  },
  {
    code: 'archive',
    // eslint-disable-next-line no-control-regex -- binary file signatures contain control bytes
    pattern: /Rar!\x1a\x07|7z\xbc\xaf\x27\x1c/,
    message: 'contains a hidden archive',
  },
  {
    code: 'pdf',
    pattern: /%PDF-\d\.\d/,
    message: 'contains a PDF document',
  },
  {
    code: 'eicar',
    pattern: /X5O!P%@AP\[4\\PZX54\(P\^\)7CC\)7\}\$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!\$H\+H\*/,
    message: 'matches a known malware signature',
  },
];

/**
 * True when the file ends with a ZIP "end of central directory" record (signature PK\5\6 whose comment
 * length reaches exactly the end of the file), which is how ZIP readers find an appended archive.
 * Requiring the exact length keeps random photo bytes from matching.
 */
const hasZipTrailer = (bytes: Uint8Array): boolean => {
  const end = bytes.length;
  for (let at = end - 22; at >= Math.max(0, end - 22 - 0xffff); at -= 1) {
    if (
      bytes[at] === 0x50 &&
      bytes[at + 1] === 0x4b &&
      bytes[at + 2] === 0x05 &&
      bytes[at + 3] === 0x06 &&
      at + 22 + ((bytes[at + 20] ?? 0) | ((bytes[at + 21] ?? 0) << 8)) === end
    ) {
      return true;
    }
  }
  return false;
};

/**
 * Checks an uploaded image: it must really be one of the allowed formats, and neither the pixels nor
 * the metadata (EXIF, XMP, comments) may carry scripts, markup, programs, archives or malware signatures.
 */
export const scanImage = (bytes: Uint8Array, declaredType: ImageType): ScanResult => {
  if (bytes.length === 0) {
    return { safe: false, findings: [{ code: 'empty', message: 'is empty' }] };
  }
  const detectedType = detectImageType(bytes);
  const findings: ScanFinding[] = [];

  if (detectedType === undefined) {
    findings.push({
      code: 'not-an-image',
      message: 'is not a supported image file',
    });
  } else if (!sameImageFamily(detectedType, declaredType)) {
    findings.push({
      code: 'type-mismatch',
      message: `looks like ${imageLabel(detectedType)} instead of ${imageLabel(declaredType)}`,
    });
  }

  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
  for (const { code, pattern, message } of DANGEROUS_CONTENT) {
    if (pattern.test(text)) {
      findings.push({ code, message });
    }
  }

  if (hasZipTrailer(bytes)) {
    findings.push({ code: 'archive', message: 'has a ZIP archive appended' });
  }

  return {
    safe: findings.length === 0,
    ...(detectedType === undefined ? {} : { detectedType }),
    findings,
  };
};

const UNSAFE_TEXT: readonly RegExp[] = [
  // eslint-disable-next-line no-control-regex -- control characters are exactly what this rejects
  /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/,
  /<\s*\/?\s*(?:script|iframe|object|embed|svg|img|link|style|meta|base|form)\b/i,
  /javascript:|vbscript:|data:text\/html/i,
  /\bon(?:error|load|click|mouseover|focus|blur)\s*=/i,
];

/** True when user-entered text carries markup, script, or control characters. */
export const isUnsafeText = (value: string): boolean =>
  UNSAFE_TEXT.some((pattern) => pattern.test(value));

/** File names must not carry paths, traversal or unsafe text. */
export const isUnsafeFileName = (value: string): boolean =>
  /[\\/]|\.\./.test(value) || isUnsafeText(value);
