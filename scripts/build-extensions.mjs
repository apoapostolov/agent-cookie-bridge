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

for (const target of ['chrome', 'firefox']) {
  const source = path.join(root, 'packages', target, 'src');
  const dist = path.join(root, 'packages', target, 'dist');
  fs.mkdirSync(dist, { recursive: true });
  fs.copyFileSync(path.join(source, 'manifest.json'), path.join(dist, 'manifest.json'));
  for (const icon of icons) {
    fs.copyFileSync(path.join(root, 'assets', icon), path.join(dist, icon));
  }
  fs.copyFileSync(path.join(root, 'packages', 'core', 'src', 'shared.js'), path.join(dist, 'shared.js'));
  fs.copyFileSync(path.join(root, 'packages', 'core', 'extension', 'background.js'), path.join(dist, 'background.js'));
  fs.copyFileSync(polyfill, path.join(dist, 'browser-polyfill.min.js'));
  fs.writeFileSync(path.join(dist, 'worker.js'), worker);
  console.log('built packages/' + target + '/dist: ' + fs.readdirSync(dist).sort().join(', '));
}
