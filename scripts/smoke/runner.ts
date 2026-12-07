export type Outcome = 'PASS' | 'FAIL' | 'SKIP';

export interface CheckResult {
  readonly name: string;
  readonly outcome: Outcome;
  readonly detail: string;
  readonly seconds: number;
}

/** Something an earlier check must have achieved, such as signing in. */
export interface Prerequisite {
  readonly met: () => boolean;
  readonly reason: string;
}

export function expect(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

export const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Runs checks one after another, recording each outcome; a check whose prerequisite failed is skipped. */
export class Runner {
  private readonly results: CheckResult[] = [];

  async check(
    name: string,
    run: () => Promise<string | undefined>,
    requires?: Prerequisite,
  ): Promise<void> {
    if (requires !== undefined && !requires.met()) {
      this.results.push({ name, outcome: 'SKIP', detail: requires.reason, seconds: 0 });
      return;
    }
    const started = Date.now();
    const seconds = (): number => (Date.now() - started) / 1000;
    try {
      const detail = await run();
      this.results.push({ name, outcome: 'PASS', detail: detail ?? '', seconds: seconds() });
    } catch (error) {
      this.results.push({
        name,
        outcome: 'FAIL',
        detail: describeError(error),
        seconds: seconds(),
      });
    }
  }

  /** Prints every result; true when every check passed. */
  report(): boolean {
    for (const { name, outcome, detail, seconds } of this.results) {
      const time = outcome === 'SKIP' ? '' : ` (${seconds.toFixed(1)} s)`;
      console.log(`${outcome}  ${name}${time}${detail === '' ? '' : ` - ${detail}`}`);
    }
    const count = (outcome: Outcome): number =>
      this.results.filter((result) => result.outcome === outcome).length;
    console.log(
      `${String(count('PASS'))}/${String(this.results.length)} checks passed, ${String(count('FAIL'))} failed, ${String(count('SKIP'))} skipped`,
    );
    return count('PASS') === this.results.length;
  }
}
