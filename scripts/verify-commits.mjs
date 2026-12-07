// Verifies that recent commits on the current branch have valid Git signatures before deployment.
import { spawnSync } from 'node:child_process';

const countArg = process.argv[2] ?? '1';
const result = spawnSync('git', ['log', `-${countArg}`, '--format=%H %G? %an <%ae> %s'], {
  encoding: 'utf8',
  shell: false,
});

if (result.status !== 0) {
  console.error(result.stderr || 'Failed to read git commit signatures.');
  process.exit(1);
}

const lines = result.stdout.trim().split('\n').filter(Boolean);
const unsigned = lines.filter((line) => {
  const status = line.split(' ')[1];
  return status !== 'G' && status !== 'U';
});

if (unsigned.length > 0) {
  console.error('Unsigned or unverified commits found:');
  for (const line of unsigned) {
    console.error(`  ${line}`);
  }
  process.exit(1);
}

console.log(`Verified ${String(lines.length)} signed commit(s).`);
