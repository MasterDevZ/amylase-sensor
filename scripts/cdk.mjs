// Runs the CDK CLI with its build output in the system temp folder: OneDrive-synced folders lock
// files mid-bundling (EPERM on rename). Usage: node scripts/cdk.mjs <cdk arguments>
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const output = path.join(os.tmpdir(), 'amylase-sensor-cdk.out');
const result = spawnSync(
  'npx',
  ['--no-install', 'cdk', ...process.argv.slice(2), '--output', `"${output}"`],
  {
    stdio: 'inherit',
    shell: true,
  },
);
process.exit(result.status ?? 1);
