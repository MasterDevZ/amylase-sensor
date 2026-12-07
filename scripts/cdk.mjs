// Runs the CDK CLI with its build output in a fresh per-run temp folder and without shell interpolation.
// Usage: node scripts/cdk.mjs <cdk arguments>
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BOOTSTRAP_QUALIFIER = 'amylasesns';
const args = process.argv.slice(2);
const extraArgs =
  args[0] === 'bootstrap' && !args.includes('--qualifier')
    ? ['--qualifier', BOOTSTRAP_QUALIFIER]
    : [];

const output = mkdtempSync(path.join(os.tmpdir(), 'amylase-sensor-cdk-'));
try {
  const result = spawnSync(
    'npx',
    ['--no-install', 'cdk', ...args, ...extraArgs, '--output', output],
    {
      stdio: 'inherit',
      shell: false,
    },
  );
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(output, { recursive: true, force: true });
}
