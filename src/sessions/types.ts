import type { BlankComparison } from '../analysis/blank-comparison';
import type { RegionMeasurement } from '../analysis/region-analysis';
import type { GridMeasurement, PixelRect } from '../analysis/types';
import type { WhiteCalibration } from '../analysis/white-calibration';
import type { ScanFinding } from '../security/file-scanner';

export type SessionStatus = 'active' | 'finished';

export interface SessionRecord {
  readonly sessionId: string;
  readonly username: string;
  /** SHA-256 of the cookie secret; the secret itself is never stored. */
  readonly secretHash: string;
  readonly startedAt: string;
  readonly expiresAt: string;
  readonly status: SessionStatus;
  readonly timeZone: string;
  readonly userAgent: string;
  readonly previousSessionId?: string;
  readonly whitePhotoId?: string;
  readonly blankPhotoId?: string;
  readonly finishedAt?: string;
  readonly reportKey?: string;
  /** DynamoDB TTL epoch seconds for automatic record expiration. */
  readonly ttl?: number;
}

export type PhotoKind = 'white' | 'blank' | 'sample';

export type PhotoSource = 'camera' | 'upload';

export interface PhotoFile {
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly previewSize?: number;
  readonly source: PhotoSource;
}

export interface SampleDetails {
  readonly label: string;
  /** Estimated from the image by the dilution model; absent until that model is available. */
  readonly dilutionFactor?: number;
  readonly notes: string;
  readonly sequence: number;
}

export interface PhotoScan {
  readonly status: 'clean' | 'unsafe';
  readonly detectedType?: string;
  readonly findings: readonly ScanFinding[];
  readonly scannedAt: string;
}

export type MeasurementSource = 'server-recomputed' | 'browser-reported';

export interface PhotoRecord {
  readonly sessionId: string;
  readonly photoId: string;
  readonly kind: PhotoKind;
  readonly createdAt: string;
  readonly file: PhotoFile;
  readonly image: { readonly width: number; readonly height: number };
  readonly region?: PixelRect;
  readonly grid: GridMeasurement;
  readonly originalKey: string;
  readonly previewKey: string;
  /** Immutable post-scan copies unreachable by the presigned upload URLs. */
  readonly verifiedOriginalKey?: string;
  readonly verifiedPreviewKey?: string;
  readonly measurementSource?: MeasurementSource;
  readonly uploaded: boolean;
  readonly replaced: boolean;
  /** The upload failed the security scan and its files were moved to quarantine. */
  readonly quarantined?: boolean;
  readonly scan?: PhotoScan;
  readonly sample?: SampleDetails;
  readonly white?: WhiteCalibration;
  readonly measurement?: RegionMeasurement;
  readonly comparison?: BlankComparison;
  readonly comparedWith?: { readonly whitePhotoId: string; readonly blankPhotoId?: string };
}

export type SessionChanges = Partial<
  Pick<SessionRecord, 'whitePhotoId' | 'blankPhotoId' | 'status' | 'finishedAt' | 'reportKey'>
>;

export type PhotoChanges = Partial<
  Pick<
    PhotoRecord,
    | 'uploaded'
    | 'replaced'
    | 'quarantined'
    | 'scan'
    | 'verifiedOriginalKey'
    | 'verifiedPreviewKey'
    | 'measurementSource'
  >
>;

export interface SessionStore {
  createSession(session: SessionRecord): Promise<void>;
  findSession(sessionId: string): Promise<SessionRecord | undefined>;
}

export interface SessionRepository extends SessionStore {
  updateSession(sessionId: string, changes: SessionChanges): Promise<void>;
  putPhoto(photo: PhotoRecord): Promise<void>;
  updatePhoto(sessionId: string, photoId: string, changes: PhotoChanges): Promise<void>;
  listPhotos(sessionId: string): Promise<PhotoRecord[]>;
}

export const isExpired = (session: SessionRecord, now: Date): boolean =>
  Date.parse(session.expiresAt) <= now.getTime();
