import type { UploadTarget } from '../../src/sessions/session-service';
import type { StackOutputs } from '../deployment';
import type { SmokeAws } from './aws';
import type { Browser } from './browser';
import type { Prerequisite, Runner } from './runner';

/** What later checks need from earlier ones. */
export interface SmokeState {
  /** The first experiment, which goes through the whole workflow. */
  sessionId?: string;
  /** The experiment started by signing in again. */
  secondSessionId?: string;
  /** Every experiment started, for the clean-up. */
  readonly sessionIds: string[];
  /** IP addresses touched during block tests, for clean-up. */
  readonly testIps: string[];
  /** Photos recorded in the first experiment; each is one DynamoDB item. */
  photosRecorded: number;
  whitePhotoId?: string;
  whiteUpload?: UploadTarget;
  blankUploaded: boolean;
  samplesUploaded: number;
  quarantinedPhotoId?: string;
  finished: boolean;
}

export interface SmokeContext {
  readonly base: string;
  readonly basePath: string;
  readonly outputs: StackOutputs;
  readonly username: string;
  readonly password: string;
  readonly totpSecret?: string;
  readonly sessionMinutes: number;
  readonly jpeg: Uint8Array<ArrayBuffer>;
  readonly aws: SmokeAws;
  readonly runner: Runner;
  /** The browser that signs in as the smoke-test user. */
  readonly browser: Browser;
  newBrowser(userAgent?: string): Browser;
  readonly state: SmokeState;
}

export const newState = (): SmokeState => ({
  sessionIds: [],
  testIps: [],
  photosRecorded: 0,
  blankUploaded: false,
  samplesUploaded: 0,
  finished: false,
});

export const prerequisites = (
  state: SmokeState,
): Readonly<
  Record<'signedIn' | 'white' | 'blank' | 'sample' | 'finished' | 'signedInAgain', Prerequisite>
> => ({
  signedIn: { met: () => state.sessionId !== undefined, reason: 'skipped: sign-in failed' },
  white: { met: () => state.whitePhotoId !== undefined, reason: 'skipped: no white calibration' },
  blank: { met: () => state.blankUploaded, reason: 'skipped: no blank' },
  sample: { met: () => state.samplesUploaded > 0, reason: 'skipped: no sample' },
  finished: { met: () => state.finished, reason: 'skipped: the experiment did not finish' },
  signedInAgain: {
    met: () => state.secondSessionId !== undefined,
    reason: 'skipped: signing in again failed',
  },
});
