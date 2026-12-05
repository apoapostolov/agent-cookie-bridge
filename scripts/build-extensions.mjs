import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const icons = ['icon-16.png', 'icon-32.png', 'icon-48.png', 'icon-128.png'];
const polyfillCandidates = [
  path.join(root, 'node_modules', 'webextension-polyfill', 'dist', 'browser-polyfill.min.js'),
  path.join(root, 'packages', 'core', 'node_modules', 'webextension-polyfill', 'dist', 'browser-polyfill.min.js')
];
const polyfill = polyfillCandidates.find((candidate) => fs.existsSync(candidate));
if (!polyfill) throw new Error('webextension-polyfill is missing. Run npm install first.');

const worker = [
  "importScripts('browser-polyfill.min.js');",
  "importScripts('shared.js');",
  "importScripts('background.js');",
  ''
].join('\n');

function publishDirectory(staging, dist) {
  const backup = dist + '.previous';
  fs.rmSync(backup, { recursive: true, force: true });
  if (fs.existsSync(dist)) fs.renameSync(dist, backup);
  try {
    fs.renameSync(staging, dist);
  } catch (error) {
    if (!fs.existsSync(dist) && fs.existsSync(backup)) fs.renameSync(backup, dist);
    throw error;
  }
  fs.rmSync(backup, { recursive: true, force: true });
}

for (const target of ['chrome', 'firefox']) {
  const packageRoot = path.join(root, 'packages', target);
  const source = path.join(packageRoot, 'src');
  const dist = path.join(packageRoot, 'dist');
  const staging = fs.mkdtempSync(path.join(packageRoot, 'dist-staging-'));

  try {
    fs.copyFileSync(path.join(source, 'manifest.json'), path.join(staging, 'manifest.json'));
    for (const icon of icons) {
      fs.copyFileSync(path.join(root, 'assets', icon), path.join(staging, icon));
    }
    fs.copyFileSync(path.join(root, 'packages', 'core', 'src', 'shared.js'), path.join(staging, 'shared.js'));
    fs.copyFileSync(path.join(root, 'packages', 'core', 'extension', 'background.js'), path.join(staging, 'background.js'));
    fs.copyFileSync(polyfill, path.join(staging, 'browser-polyfill.min.js'));
    fs.writeFileSync(path.join(staging, 'worker.js'), worker);
    publishDirectory(staging, dist);
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }

  console.log('built packages/' + target + '/dist: ' + fs.readdirSync(dist).sort().join(', '));
}
