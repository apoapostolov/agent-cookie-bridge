const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('@agent-cookie-bridge/core');

const LAUNCHER_NAME = 'native-host-v1.exe';
const POSIX_LAUNCHER_NAME = 'native-host-v1.sh';
const SIDECAR_NAME = 'native-host-launch.cfg';

function isWindows(platform) {
  return (platform || process.platform) === 'win32';
}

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

function launcherTemplateName(platform) {
  return isWindows(platform) ? LAUNCHER_NAME : POSIX_LAUNCHER_NAME;
}

function launcherTemplatePath(platform) {
  return path.join(__dirname, '..', 'bin', launcherTemplateName(platform));
}

function launcherDigestFull(platform) {
  return crypto.createHash('sha256').update(fs.readFileSync(launcherTemplatePath(platform))).digest('hex');
}

function launcherDigest(platform) {
  return launcherDigestFull(platform).slice(0, 12);
}

function launcherPath(installDir, platform) {
  const extension = isWindows(platform) ? '.exe' : '.sh';
  return path.join(installDir, 'native-host-v1-' + launcherDigest(platform) + extension);
}

function powerShellCommand() {
  const root = process.env.SystemRoot || 'C:\\Windows';
  const executable = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  let stats;
  try {
    stats = fs.statSync(executable);
  } catch (error) {
    const failure = new Error('Windows PowerShell was not found at ' + executable);
    failure.code = 'POWERSHELL_NOT_FOUND';
    throw failure;
  }
  if (!stats.isFile()) {
    const failure = new Error('Windows PowerShell is not a file at ' + executable);
    failure.code = 'POWERSHELL_NOT_FOUND';
    throw failure;
  }
  return executable;
}

function platform() {
  return process.platform;
}

function nativeMessagingDirectory(browser, platform = process.platform, home) {
  const root = home || os.homedir();
  if (isWindows(platform)) return '';
  if (browser === 'chrome') {
    return platform === 'darwin'
      ? path.join(root, 'Library', 'Application Support', 'Google', 'Chrome', 'NativeMessagingHosts')
      : path.join(root, '.config', 'google-chrome', 'NativeMessagingHosts');
  }
  if (browser === 'firefox') {
    return platform === 'darwin'
      ? path.join(root, 'Library', 'Application Support', 'Mozilla', 'NativeMessagingHosts')
      : path.join(root, '.mozilla', 'native-messaging-hosts');
  }
  throw new Error('Browser must be chrome or firefox');
}

function nativeMessagingManifestName() {
  return core.NATIVE_HOST_NAME + '.json';
}

function decodeUtf8Chunks(chunks) {
  return Buffer.concat(chunks.map((chunk) => Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))).toString('utf8');
}

function launcherConfigPath(installDir) {
  return path.join(installDir, SIDECAR_NAME);
}

function installationError(message) {
  const error = new Error(message);
  error.code = 'LAUNCHER_NOT_INSTALLED';
  return error;
}

function readLauncherConfig(configPath) {
  const values = { node: '', hostScript: '' };
  for (const line of fs.readFileSync(configPath, 'utf8').split(/\r?\n/)) {
    if (line.startsWith('node=')) values.node = line.slice('node='.length);
    if (line.startsWith('hostScript=')) values.hostScript = line.slice('hostScript='.length);
  }
  return values;
}

function validateConfiguredPath(value, label, configPath) {
  let stats;
  try {
    stats = fs.statSync(value);
  } catch (error) {
    throw installationError(label + ' must be an absolute existing file: ' + value + ' in ' + configPath);
  }
  if (!path.isAbsolute(value) || !stats.isFile()) {
    throw installationError(label + ' must be an absolute existing file: ' + value + ' in ' + configPath);
  }
}

function ensureLauncherInstalled(hostPath) {
  if (!path.isAbsolute(hostPath)) throw installationError('Launcher path must be absolute: ' + hostPath);
  if (!fs.existsSync(hostPath)) throw installationError('Launcher is not published: ' + hostPath);

  const actual = crypto.createHash('sha256').update(fs.readFileSync(hostPath)).digest('hex');
  if (actual !== launcherDigestFull()) throw installationError('Launcher hash mismatch: ' + hostPath);

  const configPath = launcherConfigPath(path.dirname(hostPath));
  if (!fs.existsSync(configPath)) throw installationError('Launcher config is not published: ' + configPath);
  const config = readLauncherConfig(configPath);
  validateConfiguredPath(config.node, 'node', configPath);
  validateConfiguredPath(config.hostScript, 'hostScript', configPath);
  return { hostPath: hostPath, configPath: configPath, config: config };
}

function lockTimeoutError() {
  const error = new Error('another native host registration is still writing the install directory');
  error.code = 'REGISTRATION_LOCKED';
  return error;
}

function holderFailureError(state) {
  const diagnostic = String(state.diagnostic || '').trim() || 'lock holder exited without a diagnostic';
  const error = new Error('native host lock holder failed: ' + diagnostic);
  error.code = 'LOCK_HOLDER_FAILED';
  error.diagnostic = diagnostic;
  return error;
}

function updateDiagnostic(state) {
  state.diagnostic = ['stdout: ' + (state.stdout || '').trim(), 'stderr: ' + (state.stderr || '').trim(), state.exit || ''].filter(Boolean).join(' | ');
}

function waitForHolderReady(child, timeoutMs, state) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishReady = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      state.ready = true;
      resolve();
    };
    const finishError = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };
    const capture = (field, chunk) => {
      state[field] = (state[field] || '') + chunk.toString();
      updateDiagnostic(state);
    };
    const lines = () => (state.stdout || '').split(/\r?\n/);
    const timer = setTimeout(() => {
      child.kill();
      finishError(lockTimeoutError());
    }, timeoutMs + 250);
    child.stdout.on('data', (chunk) => {
      capture('stdout', chunk);
      if (lines().includes('TIMEOUT')) {
        child.kill();
        finishError(lockTimeoutError());
      } else if (lines().includes('READY')) {
        finishReady();
      }
    });
    child.stderr.on('data', (chunk) => capture('stderr', chunk));
    child.once('error', (error) => {
      state.exit = 'error: ' + error.message;
      updateDiagnostic(state);
      finishError(holderFailureError(state));
    });
    child.once('exit', (code, signal) => {
      state.exit = 'exit code=' + code + ' signal=' + (signal || 'none');
      updateDiagnostic(state);
      if (settled) {
        if (state.ready && !state.releasing && !state.failure) state.failure = holderFailureError(state);
        return;
      }
      if (lines().includes('TIMEOUT')) finishError(lockTimeoutError());
      else finishError(holderFailureError(state));
    });
  });
}

function pythonCommand() {
  return process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
}

async function acquireInstallLock(installDir, timeoutMs = 10000) {
  const windows = isWindows();
  const state = { ready: false, releasing: false, stdout: '', stderr: '', diagnostic: '' };
  let child;
  if (windows) {
    child = spawn(powerShellCommand(), [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      path.join(__dirname, '..', 'scripts', 'native-host-lock-holder.ps1'),
      '-TimeoutMs',
      String(timeoutMs)
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
  } else {
    fs.mkdirSync(installDir, { recursive: true });
    child = spawn(pythonCommand(), [
      path.join(__dirname, '..', 'scripts', 'native-host-lock-holder.py'),
      '--path',
      path.join(installDir, '.registration.lock'),
      '--timeout-ms',
      String(timeoutMs)
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
  }
  await waitForHolderReady(child, timeoutMs, state);
  return { child: child, kind: windows ? 'windows-mutex' : 'posix-flock', state: state };
}

async function releaseInstallLock(lock) {
  if (!lock || !lock.child) return;
  const child = lock.child;
  if (lock.state) lock.state.releasing = true;
  if (child.stdin && !child.stdin.destroyed) child.stdin.end();
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill();
      resolve();
    }, 2000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function runProtectedRegistration(command, timeoutMs = 10000) {
  const windows = isWindows();
  fs.mkdirSync(command.installDir, { recursive: true });
  const child = windows
    ? spawn(powerShellCommand(), [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      path.join(__dirname, '..', 'scripts', 'native-host-lock-holder.ps1'),
      '-CommandMode',
      '-TimeoutMs',
      String(timeoutMs)
    ], { stdio: ['pipe', 'pipe', 'pipe'] })
    : spawn(pythonCommand(), [
      path.join(__dirname, '..', 'scripts', 'native-host-lock-holder.py'),
      '--command',
      '--path',
      path.join(command.installDir, '.registration.lock'),
      '--timeout-ms',
      String(timeoutMs)
    ], { stdio: ['pipe', 'pipe', 'pipe'] });

  return new Promise((resolve, reject) => {
    const stdoutChunks = [];
    let stdout = '';
    let stderr = '';
    let spawnError = '';
    let exitInfo = '';
    let settled = false;
    let readySeen = false;
    let timer = null;
    const diagnostic = () => ['stdout: ' + stdout.trim(), 'stderr: ' + (stderr || spawnError).trim(), exitInfo].filter(Boolean).join(' | ');
    const clearAcquisitionTimer = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const finishError = (error) => {
      if (settled) return;
      settled = true;
      clearAcquisitionTimer();
      reject(error);
    };
    const finish = () => {
      if (settled) return;
      const lines = stdout.split(/\r?\n/);
      if (lines.includes('TIMEOUT')) {
        finishError(lockTimeoutError());
        return;
      }
      const resultLine = lines.find((line) => line.startsWith('RESULT '));
      if (!resultLine) {
        finishError(holderFailureError({ diagnostic: diagnostic() }));
        return;
      }
      let result;
      try {
        result = JSON.parse(resultLine.slice('RESULT '.length));
      } catch (error) {
        finishError(holderFailureError({ diagnostic: diagnostic() }));
        return;
      }
      settled = true;
      clearAcquisitionTimer();
      if (result.ok) {
        resolve(result);
        return;
      }
      const code = result.error && result.error.code;
      const message = (result.error && result.error.message) || 'lock holder reported failure';
      if (code === 'LOCK_HOLDER_FAILED') {
        reject(holderFailureError({ diagnostic: message + ' | ' + diagnostic() }));
        return;
      }
      const error = new Error(message);
      error.code = code || 'LOCK_HOLDER_FAILED';
      error.diagnostic = diagnostic();
      reject(error);
    };
    timer = setTimeout(() => {
      if (readySeen) return;
      child.kill();
      finishError(lockTimeoutError());
    }, timeoutMs + 250);
    child.stdout.on('data', (chunk) => {
      stdoutChunks.push(Buffer.from(chunk));
      stdout = decodeUtf8Chunks(stdoutChunks);
      if (!readySeen && stdout.split(/\r?\n/).some((line) => line.trim() === 'READY')) {
        readySeen = true;
        clearAcquisitionTimer();
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => {
      spawnError = error.message;
    });
    child.on('close', (code, signal) => {
      exitInfo = 'exit code=' + code + ' signal=' + (signal || 'none');
      finish();
    });
    try {
      child.stdin.write(JSON.stringify(command) + '\n');
      child.stdin.end();
    } catch (error) {
      spawnError = error.message;
    }
  });
}

function registryKey(browser) {
  if (browser === 'chrome') return 'HKCU:\\Software\\Google\\Chrome\\NativeMessagingHosts\\' + core.NATIVE_HOST_NAME;
  if (browser === 'firefox') return 'HKCU:\\Software\\Mozilla\\NativeMessagingHosts\\' + core.NATIVE_HOST_NAME;
  throw new Error('Browser must be chrome or firefox');
}

module.exports = {
  buildManifest,
  manifestFileName,
  writeManifest,
  registryKey,
  launcherPath,
  launcherConfigPath,
  ensureLauncherInstalled,
  acquireInstallLock,
  releaseInstallLock,
  waitForHolderReady,
  runProtectedRegistration,
  pythonCommand,
  powerShellCommand,
  platform,
  isWindows,
  launcherDigest,
  launcherDigestFull,
  launcherTemplatePath,
  nativeMessagingDirectory,
  nativeMessagingManifestName,
  decodeUtf8Chunks
};
