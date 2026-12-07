import type { PixelRect } from '../analysis/types';
import { detectImageType, SIGNATURE_BYTES } from '../security/image-signature';
import type { ImageType } from '../storage/object-storage';

export interface LoadedImage {
  readonly canvas: HTMLCanvasElement;
  readonly pixels: ImageData;
  readonly width: number;
  readonly height: number;
}

const MAX_ANALYSIS_SIDE = 1600;
const MAX_PREVIEW_SIDE = 1280;
const MAX_FILE_BYTES = 30 * 1024 * 1024;
const EXTENSIONS = [
  'jpg',
  'jpeg',
  'jfif',
  'png',
  'heic',
  'heif',
  'hif',
  'webp',
  'avif',
  'gif',
  'bmp',
  'tif',
  'tiff',
];

/** File-picker filter: every supported image format (SVG is deliberately excluded). */
export const ACCEPTED_FILES = [
  'image/jpeg',
  'image/png',
  'image/heic',
  'image/heif',
  'image/webp',
  'image/avif',
  'image/gif',
  'image/bmp',
  'image/tiff',
  ...EXTENSIONS.map((extension) => `.${extension}`),
].join(',');

export type FileCheck =
  | { readonly ok: true; readonly type: ImageType }
  | { readonly ok: false; readonly problem: string };

/**
 * Quick safety check before anything is uploaded: the size, no SVG, and the real format read from
 * the file's first bytes - that format is what gets declared to the server, whatever the file name
 * says. The server scans every upload again in full.
 */
export const checkFile = async (file: File): Promise<FileCheck> => {
  if (file.size === 0) {
    return { ok: false, problem: 'This file is empty. Please choose a photo.' };
  }
  if (file.size > MAX_FILE_BYTES) {
    return {
      ok: false,
      problem: 'This photo is larger than 30 MB. Please choose a smaller photo.',
    };
  }
  if (/svg/i.test(file.type) || /\.svgz?$/i.test(file.name)) {
    return {
      ok: false,
      problem: 'SVG files are not accepted because they can contain code. Please use a photo.',
    };
  }
  const type = detectImageType(new Uint8Array(await file.slice(0, SIGNATURE_BYTES).arrayBuffer()));
  return type === undefined
    ? {
        ok: false,
        problem:
          'This file is not a supported photo. Uploading other kinds of files may get this device locked out.',
      }
    : { ok: true, type };
};

const context = (canvas: HTMLCanvasElement): CanvasRenderingContext2D => {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (ctx === null) {
    throw new Error('This browser cannot process images.');
  }
  return ctx;
};

/** Decodes a photo (respecting its orientation) into a canvas no larger than 1600 px on its long side. */
export const loadImage = async (file: File): Promise<LoadedImage> => {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    try {
      await image.decode();
    } catch {
      throw new Error(
        'This photo could not be opened on this device. Please use a JPEG, PNG or HEIC photo.',
      );
    }
    const scale = Math.min(
      1,
      MAX_ANALYSIS_SIDE / Math.max(image.naturalWidth, image.naturalHeight),
    );
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = context(canvas);
    ctx.drawImage(image, 0, 0, width, height);
    return { canvas, pixels: ctx.getImageData(0, 0, width, height), width, height };
  } finally {
    URL.revokeObjectURL(url);
  }
};

export interface Overlay {
  readonly region?: PixelRect;
  readonly grid?: {
    readonly area: PixelRect;
    readonly cols: number;
    readonly rows: number;
    readonly used: readonly boolean[];
  };
}

/** JPEG preview for the report, with the measured area and the used/ignored grid cells drawn on top. */
export const renderPreview = (image: LoadedImage, overlay: Overlay): Promise<Blob> => {
  const scale = Math.min(1, MAX_PREVIEW_SIDE / Math.max(image.width, image.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(image.width * scale);
  canvas.height = Math.round(image.height * scale);
  const ctx = context(canvas);
  ctx.drawImage(image.canvas, 0, 0, canvas.width, canvas.height);
  const line = Math.max(2, canvas.width / 320);
  const grid = overlay.grid;
  if (grid !== undefined) {
    const cellWidth = (grid.area.width * scale) / grid.cols;
    const cellHeight = (grid.area.height * scale) / grid.rows;
    grid.used.forEach((used, index) => {
      const x = grid.area.x * scale + (index % grid.cols) * cellWidth;
      const y = grid.area.y * scale + Math.floor(index / grid.cols) * cellHeight;
      ctx.lineWidth = line / 2;
      ctx.strokeStyle = used ? 'rgba(20, 184, 166, 0.9)' : 'rgba(239, 68, 68, 0.9)';
      ctx.fillStyle = used ? 'rgba(20, 184, 166, 0.08)' : 'rgba(239, 68, 68, 0.25)';
      ctx.fillRect(x, y, cellWidth, cellHeight);
      ctx.strokeRect(x, y, cellWidth, cellHeight);
    });
  }
  if (overlay.region !== undefined) {
    const { x, y, width, height } = overlay.region;
    ctx.lineWidth = line;
    ctx.strokeStyle = '#f59e0b';
    ctx.strokeRect(x * scale, y * scale, width * scale, height * scale);
  }
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob === null) {
          reject(new Error('Could not create the photo preview.'));
        } else {
          resolve(blob);
        }
      },
      'image/jpeg',
      0.85,
    );
  });
};
