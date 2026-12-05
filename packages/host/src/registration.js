const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const core = require('@agent-cookie-bridge/core');

const LAUNCHER_NAME = 'native-host-v1.exe';
const SIDECAR_NAME = 'native-host-launch.cfg';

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

function launcherDigest() {
  const template = path.join(__dirname, '..', 'bin', LAUNCHER_NAME);
  return crypto.createHash('sha256').update(fs.readFileSync(template)).digest('hex').slice(0, 12);
}

function launcherPath(installDir) {
  return path.join(installDir, 'native-host-v1-' + launcherDigest() + '.exe');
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
  if (!path.isAbsolute(value) || !fs.existsSync(value)) {
    throw installationError(label + ' must be an absolute existing path: ' + value + ' in ' + configPath);
  }
}

function ensureLauncherInstalled(hostPath) {
  if (!path.isAbsolute(hostPath)) throw installationError('Launcher path must be absolute: ' + hostPath);
  if (!fs.existsSync(hostPath)) throw installationError('Launcher is not published: ' + hostPath);

  const actual = crypto.createHash('sha256').update(fs.readFileSync(hostPath)).digest('hex').slice(0, 12);
  if (actual !== launcherDigest()) throw installationError('Launcher hash mismatch: ' + hostPath);

  const configPath = launcherConfigPath(path.dirname(hostPath));
  if (!fs.existsSync(configPath)) throw installationError('Launcher config is not published: ' + configPath);
  const config = readLauncherConfig(configPath);
  validateConfiguredPath(config.node, 'node', configPath);
  validateConfiguredPath(config.hostScript, 'hostScript', configPath);
  return { hostPath: hostPath, configPath: configPath, config: config };
}

function processStartMs(pid) {
  try {
    if (process.platform === 'win32') {
      const script = '$p = Get-Process -Id ' + pid + ' -ErrorAction Stop; [DateTimeOffset]::new($p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()';
      const output = execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const value = Number(output.trim());
      return Number.isFinite(value) ? value : null;
    }
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
    const ticksSinceBoot = Number(fields[19]);
    const btime = Number(fs.readFileSync('/proc/stat', 'utf8').split('\n').find((line) => line.startsWith('btime ')).split(/\s+/)[1]);
    const clockTicks = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim());
    if (![ticksSinceBoot, btime, clockTicks].every(Number.isFinite)) return null;
    return Math.round((btime + ticksSinceBoot / clockTicks) * 1000);
  } catch {
    return null;
  }
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function readLockInfo(lockPath) {
  let lines;
  try {
    lines = fs.readFileSync(lockPath, 'utf8').split(/\r?\n/);
  } catch {
    return null;
  }
  const values = {};
  for (const line of lines) {
    const separator = line.indexOf('=');
    if (separator > 0) values[line.slice(0, separator)] = line.slice(separator + 1);
  }
  const pid = Number(values.pid);
  const started = Number(values.started);
  if (!Number.isInteger(pid) || !Number.isInteger(started) || !values.owner) return null;
  return { pid: pid, started: started, owner: values.owner };
}

function lockOwnerIsLive(info) {
  if (!info) return true;
  if (!processExists(info.pid)) return false;
  const started = processStartMs(info.pid);
  if (started === null) return true;
  return started === info.started;
}

function removeStaleLock(lockPath) {
  const info = readLockInfo(lockPath);
  if (!info || lockOwnerIsLive(info)) return false;
  const current = readLockInfo(lockPath);
  if (!current || current.owner !== info.owner || current.pid !== info.pid || current.started !== info.started) return false;
  try {
    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

function acquireInstallLock(installDir, timeoutMs = 10000) {
  fs.mkdirSync(installDir, { recursive: true });
  const lockPath = path.join(installDir, '.registration.lock');
  const owner = crypto.randomBytes(16).toString('hex');
  const started = processStartMs(process.pid);
  if (started === null) {
    const error = new Error('cannot determine the registration process start time');
    error.code = 'REGISTRATION_LOCK_UNKNOWN';
    throw error;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(fd, 'pid=' + process.pid + '\nstarted=' + started + '\nowner=' + owner + '\n');
      } catch (error) {
        fs.closeSync(fd);
        fs.rmSync(lockPath, { force: true });
        throw error;
      }
      return { fd: fd, path: lockPath, owner: owner };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      removeStaleLock(lockPath);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  const error = new Error('another native host registration is still writing the install directory');
  error.code = 'REGISTRATION_LOCKED';
  throw error;
}

function releaseInstallLock(lock) {
  if (!lock) return;
  try {
    fs.closeSync(lock.fd);
  } finally {
    const current = readLockInfo(lock.path);
    if (current && current.owner === lock.owner) fs.rmSync(lock.path, { force: true });
  }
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
  releaseInstallLock
};
