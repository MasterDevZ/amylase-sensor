export interface ObjectStorage {
  /** With contentLength, the link only accepts a body of exactly that many bytes. */
  createUploadUrl(
    key: string,
    contentType: string,
    expiresInSeconds: number,
    contentLength?: number,
  ): Promise<string>;
  createDownloadUrl(
    key: string,
    fileName: string,
    contentType: string,
    expiresInSeconds: number,
  ): Promise<string>;
  putObject(key: string, body: Uint8Array | string, contentType: string): Promise<void>;
  getObject(key: string): Promise<Uint8Array | undefined>;
  headObject(key: string): Promise<{ readonly size: number } | undefined>;
  moveObject(fromKey: string, toKey: string): Promise<void>;
  deleteObject?(key: string): Promise<void>;
}

export const IMAGE_TYPES = [
  'image/jpeg',
  'image/png',
  'image/heic',
  'image/heif',
  'image/webp',
  'image/avif',
  'image/gif',
  'image/bmp',
  'image/tiff',
] as const;

export type ImageType = (typeof IMAGE_TYPES)[number];

const EXTENSIONS: Readonly<Record<ImageType, string>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/tiff': 'tiff',
};

const sessionPrefix = (sessionId: string): string => `sessions/${sessionId}`;

export const storageKeys = {
  original: (sessionId: string, photoId: string, type: ImageType): string =>
    `${sessionPrefix(sessionId)}/photos/${photoId}/original.${EXTENSIONS[type]}`,
  preview: (sessionId: string, photoId: string): string =>
    `${sessionPrefix(sessionId)}/photos/${photoId}/preview.jpg`,
  /** Immutable post-scan locations unreachable by the browser's upload URLs. */
  verifiedOriginal: (sessionId: string, photoId: string, type: ImageType): string =>
    `${sessionPrefix(sessionId)}/verified/${photoId}/original.${EXTENSIONS[type]}`,
  verifiedPreview: (sessionId: string, photoId: string): string =>
    `${sessionPrefix(sessionId)}/verified/${photoId}/preview.jpg`,
  analysis: (sessionId: string, photoId: string): string =>
    `${sessionPrefix(sessionId)}/photos/${photoId}/analysis.json`,
  report: (sessionId: string): string => `${sessionPrefix(sessionId)}/report.pdf`,
  snapshot: (sessionId: string): string => `${sessionPrefix(sessionId)}/session.json`,
  /** Unsafe uploads are moved here, away from the experiment's files. */
  quarantine: (sessionId: string, photoId: string, fileName: string): string =>
    `quarantine/${sessionId}/${photoId}/${fileName}`,
};
