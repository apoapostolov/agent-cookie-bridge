#!/usr/bin/env node
const os = require('node:os');
const path = require('node:path');
const registration = require('../src/registration');

function parseArgs(argv) {
  const flags = {};
  for (let index = 2; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next;
      index += 1;
    } else {
      flags[key] = true;
    }
  }
  return flags;
}

async function main() {
  const flags = parseArgs(process.argv);
  const browser = flags.browser;
  const installDir = flags['install-dir'] || path.join(os.homedir(), 'AppData', 'Local', 'AgentCookieBridge');
  const hostPath = flags['host-path'] || registration.launcherPath(installDir);
  const manifest = registration.buildManifest({ browser: browser, extensionId: flags['extension-id'], hostPath: hostPath });
  const manifestName = registration.manifestFileName(browser);
  const manifestPath = path.join(installDir, manifestName);

  if (flags['dry-run'] === true) {
    console.log(JSON.stringify({
      ok: true,
      manifestFileName: manifestName,
      manifestPath: manifestPath,
      manifest: manifest,
      registryKey: registration.registryKey(browser),
      registryKeys: {
        chrome: registration.registryKey('chrome'),
        firefox: registration.registryKey('firefox')
      }
    }, null, 2));
    return;
  }

  if (flags['write-manifest'] === true || browser === 'firefox') {
    const operation = flags['write-manifest'] === true ? 'install-manifest' : 'register';
    let profileDir = '';
    if (operation === 'register' && browser === 'firefox') {
      if (typeof flags['profile-dir'] !== 'string' || !flags['profile-dir'].trim()) throw new Error('Firefox registration needs --profile-dir');
      profileDir = flags['profile-dir'];
      if (!path.isAbsolute(profileDir)) throw new Error('Firefox profile directory must be absolute: ' + profileDir);
    }
    const result = await registration.runProtectedRegistration({
      mode: 'register',
      operation: operation,
      installDir: installDir,
      browser: browser,
      extensionId: flags['extension-id'],
      hostPath: hostPath,
      profileDir: profileDir,
      manifest: manifest,
      expectedLauncherDigest: registration.launcherDigestFull(),
      launcherTemplate: registration.launcherTemplatePath(),
      nodePath: process.execPath,
      hostScriptPath: path.join(__dirname, 'native-host.js'),
      browserManifestDir: operation === 'register' && !registration.isWindows() ? registration.nativeMessagingDirectory(browser, registration.platform()) : '',
      browserManifestName: registration.nativeMessagingManifestName()
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log(JSON.stringify({
    ok: false,
    error: {
      code: 'CHROME_REGISTRY_REQUIRED',
      message: 'Run the PowerShell registration script to set the native messaging registry keys.'
    },
    manifestFileName: manifestName,
    manifestPath: manifestPath,
    manifest: manifest,
    registryKey: registration.registryKey(browser),
    registryKeys: {
      chrome: registration.registryKey('chrome'),
      firefox: registration.registryKey('firefox')
    }
  }, null, 2));
}

main().catch((error) => {
  console.error(JSON.stringify({
    ok: false,
    error: {
      code: error.code || 'REGISTRATION_FAILED',
      message: error.message
    }
  }, null, 2));
  process.exitCode = 1;
});
