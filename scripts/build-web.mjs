import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.resolve(process.argv[2] ?? path.join(root, 'dist', 'web'));

await mkdir(outDir, { recursive: true });
await build({
  entryPoints: [path.join(root, 'src', 'web', 'main.ts')],
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['safari15', 'chrome100', 'firefox100'],
  outfile: path.join(outDir, 'app.js'),
  legalComments: 'none',
  logLevel: 'warning',
});

for (const file of ['index.html', 'app.css', 'icon.svg', 'hero.svg']) {
  await copyFile(path.join(root, 'src', 'web', file), path.join(outDir, file));
}

// Content-hashed URLs let browsers cache the script and styles for a year, refreshing on every deploy.
const pagePath = path.join(outDir, 'index.html');
let page = await readFile(pagePath, 'utf8');
for (const file of ['app.js', 'app.css', 'icon.svg']) {
  const hash = createHash('sha256')
    .update(await readFile(path.join(outDir, file)))
    .digest('hex')
    .slice(0, 12);
  page = page.replaceAll(`assets/${file}`, `assets/${file}?v=${hash}`);
}

await writeFile(pagePath, page);
