const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const core = require('@agent-cookie-bridge/core');

const LAUNCHER_NAME = 'native-host-v1.exe';

function buildManifest(options) {
  const input = options || {};
  const manifest = {
    name: core.NATIVE_HOST_NAME,
    description: 'Agent Cookie Bridge native messaging host',
    path: input.hostPath,
    type: 'stdio'
  };
  if (input.browser === 'chrome') {
    if (!input.extensionId) throw new Error('Chrome native messaging needs --extension-id');
    manifest.allowed_origins = ['chrome-extension://' + input.extensionId + '/'];
  } else if (input.browser === 'firefox') {
    manifest.allowed_extensions = ['bridge@agent-cookie-bridge.local'];
  } else {
    throw new Error('Browser must be chrome or firefox');
  }
  return manifest;
}

function manifestFileName(browser) {
  if (browser === 'chrome') return 'native-host-chrome.json';
  if (browser === 'firefox') return 'native-host-firefox.json';
  throw new Error('Browser must be chrome or firefox');
}

function writeManifest(options) {
  const input = options || {};
  fs.mkdirSync(input.installDir, { recursive: true });
  const manifest = buildManifest(input);
  const file = path.join(input.installDir, manifestFileName(input.browser));
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n');
  return { manifest: manifest, path: file };
}

function launcherPath(installDir) {
  const template = path.join(__dirname, '..', 'bin', LAUNCHER_NAME);
  const digest = crypto.createHash('sha256').update(fs.readFileSync(template)).digest('hex').slice(0, 12);
  return path.join(installDir, 'native-host-v1-' + digest + '.exe');
}

function registryKey(browser) {
  if (browser === 'chrome') return 'HKCU:\\Software\\Google\\Chrome\\NativeMessagingHosts\\' + core.NATIVE_HOST_NAME;
  if (browser === 'firefox') return 'HKCU:\\Software\\Mozilla\\NativeMessagingHosts\\' + core.NATIVE_HOST_NAME;
  throw new Error('Browser must be chrome or firefox');
}

module.exports = { buildManifest, manifestFileName, writeManifest, registryKey, launcherPath };
