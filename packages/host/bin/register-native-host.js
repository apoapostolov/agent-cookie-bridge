#!/usr/bin/env node
const fs = require('node:fs');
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

  if (flags['write-manifest'] === true) {
    const lock = await registration.acquireInstallLock(installDir);
    try {
      registration.assertInstallLockHeld(lock);
      registration.ensureLauncherInstalled(hostPath);
      registration.assertInstallLockHeld(lock);
      const written = registration.writeManifest({ browser: browser, extensionId: flags['extension-id'], hostPath: hostPath, installDir: installDir });
      console.log(JSON.stringify({ ok: true, data: { manifestPath: written.path } }, null, 2));
    } finally {
      await registration.releaseInstallLock(lock);
    }
    return;
  }

  if (browser === 'firefox') {
    if (!flags['profile-dir']) throw new Error('Firefox registration needs --profile-dir');
    const lock = await registration.acquireInstallLock(installDir);
    try {
      registration.assertInstallLockHeld(lock);
      registration.ensureLauncherInstalled(hostPath);
      registration.assertInstallLockHeld(lock);
      const targetDir = path.join(flags['profile-dir'], 'native-messaging-hosts');
      registration.assertInstallLockHeld(lock);
      fs.mkdirSync(targetDir, { recursive: true });
      const profileManifest = path.join(targetDir, manifest.name + '.json');
      fs.writeFileSync(profileManifest, JSON.stringify(manifest, null, 2) + '\n');
      console.log(JSON.stringify({ ok: true, data: { manifestPath: profileManifest, installManifestPath: manifestPath } }, null, 2));
    } finally {
      await registration.releaseInstallLock(lock);
    }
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
