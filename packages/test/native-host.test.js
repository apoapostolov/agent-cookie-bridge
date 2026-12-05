const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('@agent-cookie-bridge/core');
const mailbox = require(path.resolve(__dirname, '..', 'host', 'src', 'mailbox.js'));
const registration = require(path.resolve(__dirname, '..', 'host', 'src', 'registration.js'));
const configStore = require(path.resolve(__dirname, '..', 'host', 'src', 'config.js'));

const nativeHost = path.resolve(__dirname, '..', 'host', 'bin', 'native-host.js');

function waitFor(file, timeoutMs) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      if (fs.existsSync(file)) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error('Timed out waiting for ' + file));
      }
    }, 20);
  });
}

test('the native host relays a mailbox request through a framed browser response', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-native-'));
  const child = spawn(process.execPath, [nativeHost, '--mailbox', temp], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, { ACB_HOME: path.join(temp, 'home') })
  });
  const seen = [];
  const decoder = core.createFrameDecoder((message) => {
    seen.push(message);
    child.stdin.write(Buffer.from(core.encodeMessage({
      type: core.MESSAGE.RESPONSE,
      requestId: message.requestId,
      ok: true,
      data: { status: 'ok' }
    })));
  }, (error) => seen.push({ error: error.message }));
  child.stdout.on('data', (chunk) => decoder.push(chunk));

  try {
    const id = mailbox.writeRequest(temp, { type: core.MESSAGE.PING });
    await waitFor(mailbox.responsePath(temp, id), 5000);
    const response = JSON.parse(fs.readFileSync(mailbox.responsePath(temp, id), 'utf8'));
    assert.equal(seen.length, 1);
    assert.equal(seen[0].type, core.MESSAGE.PING);
    assert.equal(seen[0].requestId, id);
    assert.equal(response.ok, true);
    assert.equal(response.data.status, 'ok');
    assert.equal(fs.existsSync(mailbox.requestPath(temp, id)), false);
  } finally {
    child.stdin.end();
    await new Promise((resolve) => child.once('exit', resolve));
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('the native host pushes the host allowlist to the extension on startup', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-config-'));
  const home = path.join(temp, 'home');
  const previous = process.env.ACB_HOME;
  process.env.ACB_HOME = home;
  configStore.initConfig({ allowlist: ['example.test'] });
  if (previous === undefined) delete process.env.ACB_HOME;
  else process.env.ACB_HOME = previous;

  const child = spawn(process.execPath, [nativeHost, '--mailbox', path.join(temp, 'mailbox')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, { ACB_HOME: home })
  });
  const frames = [];
  const decoder = core.createFrameDecoder((message) => frames.push(message));
  child.stdout.on('data', (chunk) => decoder.push(chunk));
  try {
    await waitForFile(() => frames.length > 0, 5000);
    assert.equal(frames[0].type, core.MESSAGE.CONFIG);
    assert.deepEqual(frames[0].config.allowlist, ['example.test']);
  } finally {
    child.stdin.end();
    await new Promise((resolve) => child.once('exit', resolve));
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

function waitForFile(predicate, timeoutMs) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error('Timed out waiting for native host startup message'));
      }
    }, 20);
  });
}

test('native messaging manifests carry the correct origin keys', () => {
  const chrome = registration.buildManifest({ browser: 'chrome', extensionId: 'abcdefghijklmnop', hostPath: 'C:/native-host.exe' });
  assert.deepEqual(chrome.allowed_origins, ['chrome-extension://abcdefghijklmnop/']);
  assert.equal(chrome.allowed_extensions, undefined);

  const firefox = registration.buildManifest({ browser: 'firefox', hostPath: 'C:/native-host.exe' });
  assert.deepEqual(firefox.allowed_extensions, ['bridge@agent-cookie-bridge.local']);
  assert.equal(firefox.allowed_origins, undefined);
  assert.equal(registration.registryKey('chrome').endsWith(core.NATIVE_HOST_NAME), true);
});

test('Chrome and Firefox use separate manifest files in one install directory', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-registration-'));
  const hostPath = 'C:/native-host.exe';
  try {
    assert.equal(registration.manifestFileName('chrome'), 'native-host-chrome.json');
    assert.equal(registration.manifestFileName('firefox'), 'native-host-firefox.json');

    const firefoxWrite = registration.writeManifest({ browser: 'firefox', hostPath, installDir: temp });
    const beforeChrome = fs.readFileSync(firefoxWrite.path, 'utf8');
    const chromeWrite = registration.writeManifest({ browser: 'chrome', extensionId: 'abcdefghijklmnop', hostPath, installDir: temp });

    assert.equal(path.basename(firefoxWrite.path), 'native-host-firefox.json');
    assert.equal(path.basename(chromeWrite.path), 'native-host-chrome.json');
    assert.equal(fs.readFileSync(firefoxWrite.path, 'utf8'), beforeChrome);
    assert.equal(JSON.parse(beforeChrome).path, hostPath);
    assert.deepEqual(JSON.parse(beforeChrome).allowed_extensions, ['bridge@agent-cookie-bridge.local']);
    assert.equal(chromeWrite.manifest.path, hostPath);
    assert.deepEqual(JSON.parse(fs.readFileSync(chromeWrite.path, 'utf8')).allowed_origins, ['chrome-extension://abcdefghijklmnop/']);
    assert.equal(JSON.parse(fs.readFileSync(chromeWrite.path, 'utf8')).allowed_extensions, undefined);

    const script = fs.readFileSync(path.resolve(__dirname, '..', 'host', 'scripts', 'register-native-host.ps1'), 'utf8');
    assert.match(script, /native-host-chrome\.json/);
    assert.match(script, /native-host-firefox\.json/);
    assert.match(script, /native-host-launch\.rs/);
    assert.match(script, /native-host\.exe/);
    assert.match(script, /rustc/);
    assert.match(script, /HKCU:\\Software\\Mozilla\\NativeMessagingHosts\\/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
