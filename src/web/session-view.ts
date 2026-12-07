import { toHex } from '../analysis/color';
import { experimentNumber } from '../sessions/experiment-number';
import type { PhotoSummary, ReportDownload, SessionState } from '../sessions/session-service';
import type { ApiClient } from './api-client';
import { busy, friendlyError, h, message } from './dom';
import { checkMark, countdownRing, icon, tubeFigure, type IconName } from './icons';
import { PhotoCapture, type SampleFields } from './photo-capture';
import { comparisonResult, fixed, regionResult, statusBadge, whiteResult } from './results-view';
import type { SessionTimer } from './session-timer';

/** The completion page closes after this long, matching the download link's lifetime. */
const PAGE_LIFETIME_MS = 15 * 60_000;

const reducedMotion = (): boolean => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Animates a number from 0 up to `target` in `element`. */
const countUp = (element: HTMLElement, target: number): void => {
  if (reducedMotion() || target <= 0) {
    return;
  }
  const start = performance.now();
  const step = (now: number): void => {
    const progress = Math.min((now - start) / 900, 1);
    element.textContent = String(Math.round(target * (1 - (1 - progress) ** 3)));
    if (progress < 1) {
      requestAnimationFrame(step);
    }
  };
  element.textContent = '0';
  requestAnimationFrame(step);
};

const CONFETTI_COLOURS = ['#14b8a6', '#0ea5e9', '#6366f1', '#f59e0b', '#ec4899', '#22c55e'];

/** A one-off burst of confetti pieces animated by CSS. */
const confetti = (): HTMLElement => {
  const layer = h('div', { class: 'confetti', 'aria-hidden': 'true' });
  for (let index = 0; index < 28; index += 1) {
    const piece = h('i');
    piece.style.left = `${String((index * 37) % 100)}%`;
    piece.style.backgroundColor = CONFETTI_COLOURS[index % CONFETTI_COLOURS.length] ?? '#14b8a6';
    piece.style.animationDelay = `${String((index % 7) * 0.09)}s`;
    piece.style.animationDuration = `${String(1.6 + (index % 5) * 0.25)}s`;
    layer.append(piece);
  }
  return layer;
};

export interface SessionViewEvents {
  readonly onSignedOut: (timedOut: boolean) => void;
}

type StepState = 'done' | 'current' | 'disabled' | 'open';

interface Step {
  readonly number: string;
  readonly title: string;
  readonly icon: IconName;
  readonly state: StepState;
  readonly badge: HTMLElement | null;
}

const card = (step: Step, ...body: (Node | null)[]): HTMLElement =>
  h(
    'section',
    {
      class: `card ${step.state}`,
      'aria-disabled': step.state === 'disabled' ? 'true' : undefined,
    },
    h(
      'div',
      { class: 'step-header' },
      h(
        'span',
        { class: 'step-icon' },
        icon(step.state === 'done' ? 'check' : step.icon),
        h('span', { class: 'step-number' }, step.number),
      ),
      h('h2', {}, step.title),
      step.badge,
    ),
    ...body,
  );

const hint = (iconName: IconName, text: string): HTMLElement =>
  h('p', { class: 'hint' }, icon(iconName), h('span', {}, text));

const time = (iso: string): string =>
  new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** The single-page session workflow: white calibration, blank, samples, then finish with a PDF. */
export class SessionView {
  private state: SessionState | undefined;
  private finished = false;

  constructor(
    private readonly root: HTMLElement,
    private readonly api: ApiClient,
    private readonly timer: SessionTimer,
    private readonly events: SessionViewEvents,
  ) {}

  async load(): Promise<void> {
    this.state = await this.api.get<SessionState>('api/session');
    this.timer.start(this.state.session.expiresAt, this.state.session.serverTime, {
      onAlmostOver: () => {
        void this.finish(true);
      },
      onOver: () => {
        if (!this.finished) {
          this.events.onSignedOut(true);
        }
      },
    });
    this.render();
  }

  private render(): void {
    const state = this.state;
    if (state === undefined || this.finished) {
      return;
    }
    const whiteOk = state.white?.white !== undefined && state.white.white.status !== 'fail';
    const blankOk =
      state.blank?.measurement !== undefined && state.blank.measurement.status !== 'fail';
    const hasSamples = state.samples.length > 0;
    const states: readonly StepState[] = [
      whiteOk ? 'done' : 'current',
      !whiteOk ? 'disabled' : blankOk ? 'done' : 'current',
      !blankOk ? 'disabled' : hasSamples ? 'done' : 'current',
      hasSamples ? 'current' : 'open',
    ];
    const readyToFinish =
      whiteOk &&
      state.white.uploaded &&
      blankOk &&
      state.blank.uploaded &&
      state.samples.some((sample) => sample.uploaded && sample.measurement?.status !== 'fail');
    this.root.replaceChildren(
      this.sessionBar(state),
      this.progress(states),
      this.whiteStep(state.white, states[0] ?? 'current'),
      this.blankStep(state.blank, states[1] ?? 'disabled', !hasSamples),
      this.samplesStep(state.samples, states[2] ?? 'disabled'),
      this.finishStep(states[3] ?? 'open', readyToFinish),
    );
  }

  private progress(states: readonly StepState[]): HTMLElement {
    const labels = ['White', 'Blank', 'Samples', 'Finish'];
    return h(
      'ol',
      { class: 'progress', 'aria-label': 'Experiment progress' },
      ...labels.map((label, index) => {
        const state = states[index];
        return h(
          'li',
          {
            class: state === 'done' || state === 'current' ? state : undefined,
            'aria-current': state === 'current' ? 'step' : undefined,
          },
          label,
        );
      }),
    );
  }

  private sessionBar(state: SessionState): HTMLElement {
    const bar = h(
      'div',
      { class: 'session-bar' },
      h(
        'div',
        {},
        h('h1', {}, 'Your experiment'),
        h(
          'div',
          { class: 'session-meta' },
          h('span', { class: 'chip' }, `Signed in as ${state.session.username}`),
          h('span', { class: 'chip' }, `#${experimentNumber(state.session.sessionId)}`),
          h('span', { class: 'chip' }, icon('clock'), `Started ${time(state.session.startedAt)}`),
        ),
      ),
    );
    if (state.session.hasPreviousSession) {
      const previous = h(
        'button',
        { type: 'button', class: 'link-button' },
        icon('file'),
        "Previous experiment's PDF",
      );
      previous.addEventListener('click', () => {
        void busy(previous, 'Preparing...', () =>
          this.download('api/session/previous-report', bar),
        );
      });
      bar.append(previous);
    }
    if (
      typeof window.PublicKeyCredential !== 'undefined' &&
      typeof navigator.credentials !== 'undefined'
    ) {
      const addPasskey = h(
        'button',
        { type: 'button', class: 'link-button' },
        icon('lock'),
        'Add passkey',
      );
      addPasskey.addEventListener('click', () => {
        void busy(addPasskey, 'Registering...', () => this.registerPasskey(bar));
      });
      bar.append(addPasskey);
    }
    return bar;
  }

  private whiteStep(white: PhotoSummary | undefined, state: StepState): HTMLElement {
    const locked = this.state?.blank !== undefined;
    return card(
      {
        number: '1',
        title: 'White calibration',
        icon: 'paper',
        state,
        badge: statusBadge(white?.white?.status),
      },
      h(
        'p',
        { class: 'muted' },
        'Photograph plain white paper inside the light box (flash off). It is compared with pure white (255, 255, 255) to correct the camera colours for this experiment.',
      ),
      white?.white === undefined ? null : whiteResult(white.white),
      white?.white?.status === 'fail'
        ? message(
            'fail',
            'Calibration failed. Fix the problems above and retake the white photo before continuing.',
          )
        : null,
      locked
        ? hint('lock', 'Locked: the blank has been recorded with this calibration.')
        : new PhotoCapture(this.api, {
            kind: 'white',
            analyseLabel: 'Analyse white photo',
            onRecorded: (photo) => {
              this.recorded(photo);
            },
          }).element,
    );
  }

  private blankStep(
    blank: PhotoSummary | undefined,
    state: StepState,
    canChange: boolean,
  ): HTMLElement {
    const enabled = state !== 'disabled';
    return card(
      {
        number: '2',
        title: 'Blank',
        icon: 'tube',
        state,
        badge: statusBadge(blank?.measurement?.status),
      },
      h(
        'p',
        { class: 'muted' },
        'Photograph the blank tube (no amylase) right after heating, then drag a box over the liquid.',
      ),
      blank?.measurement === undefined ? null : regionResult(blank.measurement),
      blank?.measurement?.status === 'fail'
        ? message('fail', 'The blank could not be measured. Retake it before adding samples.')
        : null,
      !enabled
        ? hint('lock', 'Available after a successful white calibration.')
        : canChange
          ? new PhotoCapture(this.api, {
              kind: 'blank',
              analyseLabel: 'Analyse blank',
              whiteGains: this.state?.white?.white?.gains,
              onRecorded: (photo) => {
                this.recorded(photo);
              },
            }).element
          : hint('lock', 'Locked: samples have been compared with this blank.'),
    );
  }

  private samplesStep(samples: readonly PhotoSummary[], state: StepState): HTMLElement {
    const enabled = state !== 'disabled';
    const label = h('input', {
      id: 'sample-label',
      maxlength: '60',
      value: `Sample ${String(samples.length + 1)}`,
      autocomplete: 'off',
    });
    const notes = h('textarea', {
      id: 'sample-notes',
      maxlength: '500',
      placeholder: 'Optional notes',
    });
    const fields = (): SampleFields | string =>
      label.value.trim() === ''
        ? 'Enter a sample label.'
        : { label: label.value.trim(), notes: notes.value.trim() };
    return card(
      {
        number: '3',
        title: 'Samples',
        icon: 'flask',
        state,
        badge:
          samples.length === 0
            ? null
            : h('span', { class: 'badge pass' }, `${String(samples.length)} recorded`),
      },
      h(
        'p',
        { class: 'muted' },
        'Photograph each sample tube right after heating. Each one is compared with the blank and the white calibration.',
      ),
      ...samples.map((sample) => this.sampleResult(sample)),
      enabled
        ? h(
            'div',
            { class: 'sample-result' },
            h('h3', {}, `New sample ${String(samples.length + 1)}`),
            h('label', { for: 'sample-label' }, 'Label'),
            label,
            h('label', { for: 'sample-notes' }, 'Notes'),
            notes,
            new PhotoCapture(this.api, {
              kind: 'sample',
              analyseLabel: 'Analyse sample',
              whiteGains: this.state?.white?.white?.gains,
              sampleFields: fields,
              onRecorded: (photo) => {
                this.recorded(photo);
              },
            }).element,
          )
        : hint('lock', 'Available after a successful blank.'),
    );
  }

  private sampleResult(sample: PhotoSummary): HTMLElement {
    return h(
      'div',
      { class: 'sample-result' },
      h(
        'div',
        { class: 'step-header' },
        h('h3', {}, `${String(sample.sample?.sequence ?? '')}. ${sample.sample?.label ?? ''}`),
        statusBadge(sample.measurement?.status),
      ),
      h(
        'p',
        { class: 'muted' },
        `Dilution ${
          sample.sample?.dilutionFactor === undefined
            ? 'pending the dilution model'
            : `1:${fixed(sample.sample.dilutionFactor, 0)}`
        }${sample.sample?.notes ? ` - ${sample.sample.notes}` : ''}`,
      ),
      sample.measurement === undefined ? null : regionResult(sample.measurement),
      sample.comparison === undefined ? null : comparisonResult(sample.comparison),
    );
  }

  private finishStep(state: StepState, ready: boolean): HTMLElement {
    const finish = h(
      'button',
      { type: 'button', disabled: ready ? undefined : '' },
      icon('file'),
      'Finish experiment & download PDF',
    );
    const output = h('div');
    finish.addEventListener('click', () => {
      if (
        window.confirm(
          'Finish this experiment? No more photos can be added, and you will need to sign in again for a new experiment.',
        )
      ) {
        void busy(finish, 'Creating PDF...', () => this.finish(false));
      }
    });
    return card(
      { number: '4', title: 'Finish', icon: 'file', state, badge: null },
      h(
        'p',
        { class: 'muted' },
        'Creates the PDF report with all photos, results and what each sample was compared against, then closes the experiment.',
      ),
      h('div', { class: 'button-row' }, finish),
      ready
        ? null
        : hint(
            'lock',
            'Available once the white calibration, the blank and at least one sample are uploaded successfully.',
          ),
      output,
    );
  }

  /** Brand link: leaving mid-experiment signs out (after confirming); afterwards it just navigates. */
  async leave(): Promise<void> {
    if (this.finished) {
      this.events.onSignedOut(false);
      return;
    }
    if (
      !window.confirm(
        'Leave this experiment and return to the sign-in page? Your results so far are kept, and signing in again starts a new experiment.',
      )
    ) {
      return;
    }
    this.finished = true;
    this.timer.hide();
    try {
      await this.api.post('api/logout');
    } finally {
      this.events.onSignedOut(false);
    }
  }

  private async finish(automatic: boolean): Promise<void> {
    if (this.finished) {
      return;
    }
    try {
      const report = await this.api.post<ReportDownload>('api/session/finish');
      this.finished = true;
      this.timer.hide();
      this.showReport(report, automatic);
    } catch (error) {
      this.root.prepend(
        message('fail', error instanceof Error ? error.message : 'Could not create the report.'),
      );
    }
  }

  private showReport(report: ReportDownload, automatic = false): void {
    const state = this.state;
    const again = h(
      'button',
      { type: 'button', class: 'secondary' },
      icon('restart'),
      'Start a new experiment',
    );
    again.addEventListener('click', () => {
      this.events.onSignedOut(false);
    });
    const download = h(
      'a',
      {
        class: 'button',
        href: report.reportUrl,
        download: report.fileName,
        target: '_blank',
        rel: 'noopener',
      },
      icon('download'),
      'Download PDF report',
    );
    const tubes = [
      ...(state?.blank?.measurement === undefined
        ? []
        : [{ label: 'Blank', color: state.blank.measurement.raw }]),
      ...(state?.samples ?? []).flatMap((sample) =>
        sample.measurement === undefined
          ? []
          : [{ label: sample.sample?.label ?? 'Sample', color: sample.measurement.raw }],
      ),
    ];
    const stat = (value: string, label: string, count?: number): HTMLElement => {
      const strong = h('strong', {}, value);
      if (count !== undefined) {
        countUp(strong, count);
      }
      return h('div', { class: 'stat' }, strong, h('span', {}, label));
    };
    const ring = countdownRing();
    const remaining = h('span', { class: 'countdown-text' }, '15:00');
    const expiresAt = Date.now() + PAGE_LIFETIME_MS;
    const tick = (): void => {
      const left = expiresAt - Date.now();
      ring.setRemaining(left / PAGE_LIFETIME_MS);
      const seconds = Math.max(0, Math.ceil(left / 1000));
      remaining.textContent = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
      if (left <= 0) {
        window.clearInterval(interval);
        this.events.onSignedOut(false);
      }
    };
    const interval = window.setInterval(tick, 1000);
    tick();
    this.root.replaceChildren(
      h(
        'section',
        { class: 'card complete' },
        confetti(),
        checkMark(),
        h('h1', {}, automatic ? 'Time is up - experiment complete' : 'Experiment complete'),
        h(
          'p',
          { class: 'lead' },
          automatic
            ? 'The time limit was reached, so your results were saved and the report was created for you.'
            : 'Your results are saved and the PDF report is ready.',
        ),
        state === undefined
          ? null
          : h(
              'div',
              { class: 'stats' },
              stat(
                String(state.samples.length),
                state.samples.length === 1 ? 'Sample' : 'Samples',
                state.samples.length,
              ),
              stat(time(state.session.startedAt), 'Started'),
              stat(time(new Date().toISOString()), 'Finished'),
              stat(`#${experimentNumber(state.session.sessionId)}`, 'Experiment'),
            ),
        tubes.length === 0
          ? null
          : h(
              'div',
              { class: 'tube-rack', 'aria-label': 'Measured colours as photographed' },
              ...tubes.map(({ label, color }, index) => {
                const tube = h(
                  'div',
                  { class: 'tube', title: `${label}: ${toHex(color)}` },
                  tubeFigure(toHex(color)),
                  h('span', {}, label),
                  h('small', {}, toHex(color).toUpperCase()),
                );
                tube.style.animationDelay = `${String(0.15 + index * 0.08)}s`;
                return tube;
              }),
            ),
        tubes.length === 0
          ? null
          : h(
              'p',
              { class: 'hint center' },
              'Tube colours are the average colours measured in your photos.',
            ),
        h('div', { class: 'button-row' }, download, again),
        h(
          'div',
          {
            class: 'countdown',
            role: 'timer',
            'aria-label': 'Time until you are taken back to the home page',
          },
          ring.element,
          h('span', {}, 'Back to the home page in ', remaining),
        ),
        h(
          'p',
          { class: 'note' },
          icon('info'),
          h(
            'span',
            {},
            'Your PDF link works for 15 minutes. After that, you will be taken back to the home page automatically.',
          ),
        ),
      ),
    );
  }

  private async registerPasskey(container: HTMLElement): Promise<void> {
    try {
      const toB64 = (buf: ArrayBuffer): string => {
        const bytes = new Uint8Array(buf);
        let bin = '';
        for (const byte of bytes) bin += String.fromCharCode(byte);
        return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
      };
      const fromB64 = (val: string): ArrayBuffer => {
        const padded = val.replace(/-/g, '+').replace(/_/g, '/');
        const bin = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
        return out.buffer;
      };
      const opts = await this.api.post<{
        challenge: string;
        challengeToken: string;
        rp: PublicKeyCredentialRpEntity;
        user: { id: string; name: string; displayName: string };
        pubKeyCredParams: PublicKeyCredentialParameters[];
        authenticatorSelection: AuthenticatorSelectionCriteria;
        attestation?: AttestationConveyancePreference;
        timeout: number;
      }>('api/auth/passkey/register/options');
      const created = (await navigator.credentials.create({
        publicKey: {
          challenge: fromB64(opts.challenge),
          rp: opts.rp,
          user: { ...opts.user, id: fromB64(opts.user.id) },
          pubKeyCredParams: opts.pubKeyCredParams,
          authenticatorSelection: opts.authenticatorSelection,
          attestation: opts.attestation ?? 'none',
          timeout: opts.timeout,
        },
      })) as PublicKeyCredential | null;
      if (created === null) return;
      const att = created.response as AuthenticatorAttestationResponse;
      await this.api.post('api/auth/passkey/register/verify', {
        challengeToken: opts.challengeToken,
        clientDataJSON: toB64(att.clientDataJSON),
        attestationObject: toB64(att.attestationObject),
      });
      container.append(
        message(
          'info',
          'Passkey saved to your device and Apple Passwords. Next time you can sign in with it directly.',
        ),
      );
    } catch (error) {
      container.append(
        message('fail', friendlyError(error, 'We could not save your passkey on this device.')),
      );
    }
  }

  private async download(path: string, container: HTMLElement): Promise<void> {
    try {
      const report = await this.api.post<ReportDownload>(path);
      window.open(report.reportUrl, '_blank', 'noopener');
    } catch (error) {
      container.append(
        message('fail', error instanceof Error ? error.message : 'Could not get the report.'),
      );
    }
  }

  private recorded(photo: PhotoSummary): void {
    void this.load().catch((error: unknown) => {
      this.root.prepend(
        message(
          'fail',
          error instanceof Error
            ? error.message
            : `Saved photo ${photo.photoId.slice(0, 8)}, but could not refresh.`,
        ),
      );
    });
  }
}
