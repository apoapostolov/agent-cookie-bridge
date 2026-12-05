const core = require('@agent-cookie-bridge/core');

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

function registryKey(browser) {
  if (browser !== 'chrome') throw new Error('Only Chrome uses a native messaging registry key');
  return 'HKCU:\\Software\\Google\\Chrome\\NativeMessagingHosts\\' + core.NATIVE_HOST_NAME;
}

module.exports = { buildManifest, registryKey };
