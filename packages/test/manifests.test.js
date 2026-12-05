const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('@agent-cookie-bridge/core');

const root = path.resolve(__dirname, '..', '..');

test('the Firefox build uses background scripts without a service worker', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'packages', 'firefox', 'dist', 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, core.VERSION);
  assert.deepEqual(manifest.background.scripts, ['browser-polyfill.min.js', 'shared.js', 'background.js']);
  assert.equal(Object.hasOwn(manifest.background, 'service_worker'), false);
  assert.deepEqual(manifest.browser_specific_settings.gecko.data_collection_permissions.required, ['none']);
  assert.equal(manifest.browser_specific_settings.gecko.strict_min_version, '140.0');
});

test('the Chrome build uses a service worker', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'packages', 'chrome', 'dist', 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, core.VERSION);
  assert.equal(manifest.background.service_worker, 'worker.js');
});

test('the build copies the shared core and polyfill into both extension packages', () => {
  for (const target of ['chrome', 'firefox']) {
    const dist = path.join(root, 'packages', target, 'dist');
    for (const file of ['manifest.json', 'worker.js', 'shared.js', 'background.js', 'browser-polyfill.min.js']) {
      assert.equal(fs.existsSync(path.join(dist, file)), true, target + '/' + file + ' is missing');
    }
    const worker = fs.readFileSync(path.join(dist, 'worker.js'), 'utf8');
    assert.match(worker, /importScripts\('browser-polyfill\.min\.js'\)/);
    assert.match(worker, /importScripts\('shared\.js'\)/);
    assert.match(worker, /importScripts\('background\.js'\)/);
  }
});
