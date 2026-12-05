#!/usr/bin/env node
const fs = require('node:fs');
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

const flags = parseArgs(process.argv);
const browser = flags.browser;
const hostPath = flags['host-path'] || '%LOCALAPPDATA%\\AgentCookieBridge\\native-host.cmd';
const manifest = registration.buildManifest({ browser: browser, extensionId: flags['extension-id'], hostPath: hostPath });

if (flags['dry-run'] === true) {
  console.log(JSON.stringify({ ok: true, manifest: manifest, registryKey: browser === 'chrome' ? registration.registryKey(browser) : null }, null, 2));
} else if (browser === 'firefox') {
  if (!flags['profile-dir']) throw new Error('Firefox registration needs --profile-dir');
  const targetDir = path.join(flags['profile-dir'], 'native-messaging-hosts');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(targetDir, manifest.name + '.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(JSON.stringify({ ok: true, data: { manifestPath: path.join(targetDir, manifest.name + '.json') } }, null, 2));
} else {
  console.log(JSON.stringify({
    ok: false,
    error: {
      code: 'CHROME_REGISTRY_REQUIRED',
      message: 'Run the PowerShell registration script to set the Chrome registry key.'
    },
    manifest: manifest,
    registryKey: registration.registryKey(browser)
  }, null, 2));
}
