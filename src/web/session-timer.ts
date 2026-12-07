const WARN_MS = 10 * 60_000;
const DANGER_MS = 2 * 60_000;
const AUTO_FINISH_MS = 30_000;

export interface TimerCallbacks {
  readonly onAlmostOver: () => void;
  readonly onOver: () => void;
}

export const formatRemaining = (milliseconds: number): string => {
  const seconds = Math.max(0, Math.ceil(milliseconds / 1000));
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
};

/** Counts down to the server's session expiry (corrected for clock difference) in the header chip. */
export class SessionTimer {
  private interval: number | undefined;
  private warned = false;

  constructor(private readonly chip: HTMLElement) {}

  start(expiresAt: string, serverTime: string, callbacks: TimerCallbacks): void {
    this.stop();
    this.warned = false;
    const offset = Date.parse(serverTime) - Date.now();
    const end = Date.parse(expiresAt);
    const tick = (): void => {
      const remaining = end - (Date.now() + offset);
      this.chip.hidden = false;
      this.chip.textContent = `Experiment ${formatRemaining(remaining)}`;
      this.chip.className = `timer${remaining <= DANGER_MS ? ' danger' : remaining <= WARN_MS ? ' warn' : ''}`;
      if (remaining <= AUTO_FINISH_MS && !this.warned) {
        this.warned = true;
        callbacks.onAlmostOver();
      }
      if (remaining <= 0) {
        this.stop();
        callbacks.onOver();
      }
    };
    tick();
    this.interval = window.setInterval(tick, 1000);
  }

  stop(): void {
    if (this.interval !== undefined) {
      window.clearInterval(this.interval);
      this.interval = undefined;
    }
  }

  hide(): void {
    this.stop();
    this.chip.hidden = true;
  }
}
