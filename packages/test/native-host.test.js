const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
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
  assert.equal(registration.registryKey('chrome'), 'HKCU:\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.agent_cookie_bridge');
  assert.equal(registration.registryKey('firefox'), 'HKCU:\\Software\\Mozilla\\NativeMessagingHosts\\com.agent_cookie_bridge');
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
    assert.match(script, /native-host-v1-/);
    assert.match(script, /native-host-launch\.cfg/);
    assert.match(script, /HKCU:\\Software\\Mozilla\\NativeMessagingHosts\\/);
    assert.doesNotMatch(script, /native-host\.cmd/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('the Node registration CLI defaults Firefox to the versioned launcher EXE', () => {
  const installDir = path.join(os.homedir(), 'AppData', 'Local', 'AgentCookieBridge');
  const expected = registration.launcherPath(installDir);
  const cli = path.resolve(__dirname, '..', 'host', 'bin', 'register-native-host.js');
  const output = JSON.parse(execFileSync(process.execPath, [cli, '--browser', 'firefox', '--dry-run'], { encoding: 'utf8' }));

  assert.match(expected, /native-host-v1-[0-9a-f]{12}\.exe$/);
  assert.equal(output.manifest.path, expected);
  assert.equal(output.registryKey, registration.registryKey('firefox'));
  assert.deepEqual(output.registryKeys, {
    chrome: registration.registryKey('chrome'),
    firefox: registration.registryKey('firefox')
  });
});

test('the prebuilt launcher resolves node and host script from its sidecar', () => {
  if (process.platform !== 'win32') return;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-launch-'));
  const source = path.resolve(__dirname, '..', 'host', 'bin', 'native-host-v1.exe');
  const installed = path.join(temp, 'native-host-v1-test.exe');
  const stub = path.join(temp, 'stub.js');
  const output = path.join(temp, 'args.txt');
  try {
    fs.copyFileSync(source, installed);
    fs.writeFileSync(stub, "const fs=require('node:fs'); fs.writeFileSync(process.argv[2], process.argv.slice(3).join('|'));\n");
    fs.writeFileSync(path.join(temp, 'native-host-launch.cfg'), ['node=' + process.execPath, 'hostScript=' + stub, ''].join('\r\n'));
    const result = spawnSync(installed, [output, 'alpha', 'beta'], { encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(output, 'utf8'), 'alpha|beta');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('the shipped launcher source and binary carry no machine paths', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '..', 'host', 'scripts', 'native-host-launch.rs'), 'utf8');
  const binary = fs.readFileSync(path.resolve(__dirname, '..', 'host', 'bin', 'native-host-v1.exe')).toString('latin1');
  for (const needle of ['C:\\', 'C:/', 'git-public', 'Program Files', 'theap']) {
    assert.equal(source.includes(needle), false, needle);
    assert.equal(binary.includes(needle), false, needle);
  }
  assert.doesNotMatch(source, /env!/);
  assert.match(source, /native-host-launch\.cfg/);
});

// True cross-session concurrency is not started on this host. Behavioral tests exercise registration;
// this test states the remaining limit with a scope-aware check of the mutex-held region.
test('registration publishes and commits runtime config inside the shared lock scope', () => {
  const script = fs.readFileSync(path.resolve(__dirname, '..', 'host', 'scripts', 'register-native-host.ps1'), 'utf8');
  const at = (text, needle, start = 0) => {
    const index = text.indexOf(needle, start);
    assert.notEqual(index, -1, 'missing registration step: ' + needle);
    return index;
  };

  const mutexName = 'Global\\AgentCookieBridge-NativeHost-Registration-';
  const globalMutex = at(script, mutexName);
  const wait = at(script, '$waitResult = $mutex.WaitOne(10000)', globalMutex);
  const abandoned = at(script, 'catch [System.Threading.AbandonedMutexException]', wait);
  const node = at(script, '$nodePath = Get-NodePath', abandoned);
  const hostScript = at(script, '$hostScript = Get-HostScriptPath', node);
  const installLock = at(script, '$installLock = Acquire-InstallLock -Path $lockPath', hostScript);
  const publish = at(script, 'Publish-Launcher -Source $launcherTemplate -Destination $exePath', installLock);
  const stage = at(script, '$stagedConfig = New-StagedFile -Path $sidecarPath -Text $configText', publish);
  const freshCommit = at(script, 'Commit-StagedFile -Path $sidecarPath -StagedPath $stagedConfig', stage);
  const manifest = at(script, 'Write-FileAtomic -Path $manifestPath -Text $manifestText', freshCommit);
  const chromeRegistry = at(script, 'New-Item -Path $chromeKey -Force | Out-Null', manifest);
  const firefoxProfile = at(script, 'Write-FileAtomic -Path (Join-Path $targetDir ($name + \'.json\')) -Text $manifestText', chromeRegistry);
  const lateCommit = at(script, 'Commit-StagedFile -Path $sidecarPath -StagedPath $stagedConfig', firefoxProfile);
  const installRelease = at(script, 'Release-InstallLock -Lock $installLock -Path $lockPath', lateCommit);
  const mutexRelease = at(script, 'if ($acquired) { $mutex.ReleaseMutex() }', installRelease);
  const scope = script.slice(globalMutex, mutexRelease);

  const falseAssignment = at(script, '$acquired = $false', globalMutex);
  assert.ok(globalMutex < falseAssignment && falseAssignment < wait);
  assert.ok(wait < abandoned && abandoned < node);
  assert.ok(installLock < publish && publish < stage && stage < freshCommit && freshCommit < manifest);
  assert.ok(manifest < chromeRegistry && chromeRegistry < firefoxProfile);
  assert.ok(firefoxProfile < lateCommit && lateCommit < installRelease && installRelease < mutexRelease);
  assert.match(script, /catch \[System\.Threading\.AbandonedMutexException\]\s*\{\s*\$acquired = \$true\s*\}/);
  assert.equal(script.split('$mutex.ReleaseMutex()').length - 1, 1);
  for (const needle of [
    '$nodePath = Get-NodePath',
    '$hostScript = Get-HostScriptPath',
    '$installLock = Acquire-InstallLock -Path $lockPath',
    'Publish-Launcher -Source $launcherTemplate -Destination $exePath',
    '$stagedConfig = New-StagedFile -Path $sidecarPath -Text $configText',
    'Commit-StagedFile -Path $sidecarPath -StagedPath $stagedConfig',
    'Write-FileAtomic -Path $manifestPath -Text $manifestText',
    'Release-InstallLock -Lock $installLock -Path $lockPath'
  ]) {
    assert.ok(scope.includes(needle), 'operation outside mutex scope: ' + needle);
  }
  assert.doesNotMatch(scope, /\$mutex\.ReleaseMutex\(\)/);
  assert.match(script, /Resolve-AbsolutePath -Path \$ProfileDir/);
  assert.match(script, /WindowsIdentity\]::GetCurrent\(\)\.User\.Value/);
  assert.match(script, /if \(-not \$Lock\) \{ return \}/);
  assert.match(script, /function Remove-StaleLock/);
  assert.match(script, /function LockOwnerIsLive/);
  assert.match(script, /function Test-ProcessExists/);
  assert.match(script, /function Move-ToTrash/);
  assert.match(script, /function Publish-CreateOnly/);
  assert.match(script, /function New-LockMetadata/);
  assert.match(script, /function Get-ProcessStartMs/);
  assert.doesNotMatch(script, /\.claim-/);
  assert.match(script, /\[System\.IO\.File\]::Replace/);
  assert.match(script, /\[System\.IO\.File\]::Move/);
  assert.match(script, /Get-LauncherHash/);
  assert.doesNotMatch(script, /rustc/);
});

function runRegistrationHarness(root, profileDir) {
  const installDir = path.join(root, 'AgentCookieBridge');
  const workDir = path.join(root, 'cwd');
  const tracePath = path.join(root, 'trace.txt');
  fs.mkdirSync(workDir, { recursive: true });
  const result = spawnSync('powershell.exe', [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    path.resolve(__dirname, 'fixtures', 'register-native-host-harness.ps1'),
    '-ScriptPath',
    path.resolve(__dirname, '..', 'host', 'scripts', 'register-native-host.ps1'),
    '-InstallDir',
    root,
    '-WorkDir',
    workDir,
    '-ProfileDir',
    profileDir,
    '-TracePath',
    tracePath
  ], { encoding: 'utf8', timeout: 30000 });
  const trace = fs.existsSync(tracePath)
    ? fs.readFileSync(tracePath, 'utf8').split(/\r?\n/).filter(Boolean)
    : [];
  return { result: result, trace: trace, installDir: installDir, workDir: workDir };
}

function writeLockFile(installDir, pid, started, owner) {
  fs.mkdirSync(installDir, { recursive: true });
  const text = 'pid=' + pid + '\nstarted=' + started + '\nowner=' + owner + '\n';
  fs.writeFileSync(path.join(installDir, '.registration.lock'), text);
  return text;
}

function currentProcessStartMs() {
  const script = '$p = Get-Process -Id ' + process.pid + ' -ErrorAction Stop; [DateTimeOffset]::new($p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()';
  return Number(execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
}

test('registration publishes a launcher and resolves a relative Firefox profile in one run', () => {
  if (process.platform !== 'win32') return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-register-'));
  try {
    const run = runRegistrationHarness(root, 'profile');
    const details = run.result.stderr + '\n' + run.trace.join('\n');
    assert.equal(run.result.status, 0, details);
    assert.ok(run.trace.includes('registry-new:HKCU:\\Software\\Mozilla\\NativeMessagingHosts\\com.agent_cookie_bridge'), details);
    assert.ok(run.trace.some((line) => line.startsWith('registry-set:HKCU:\\Software\\Mozilla\\NativeMessagingHosts\\')), details);
    assert.ok(run.trace.includes('sidecar-present-at-registry=True'), details);

    const exe = registration.launcherPath(run.installDir);
    const config = fs.readFileSync(registration.launcherConfigPath(run.installDir), 'utf8');
    assert.ok(fs.existsSync(exe));
    assert.match(config, /^node=.+\.exe\r?$/m);
    assert.match(config, /^hostScript=.+native-host\.js\r?$/m);

    const installManifest = path.join(run.installDir, 'native-host-firefox.json');
    const profileManifest = path.join(run.workDir, 'profile', 'native-messaging-hosts', 'com.agent_cookie_bridge.json');
    assert.equal(JSON.parse(fs.readFileSync(installManifest, 'utf8')).path, exe);
    assert.equal(JSON.parse(fs.readFileSync(profileManifest, 'utf8')).path, exe);
    assert.equal(fs.readdirSync(run.installDir).some((name) => name.includes('.tmp-')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a failed Firefox registration leaves the active launcher config unchanged', () => {
  if (process.platform !== 'win32') return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-register-fail-'));
  const installDir = path.join(root, 'AgentCookieBridge');
  const workDir = path.join(root, 'cwd');
  const configPath = registration.launcherConfigPath(installDir);
  const oldConfig = 'node=old.exe\r\nhostScript=old.js\r\n';
  try {
    fs.mkdirSync(installDir, { recursive: true });
    fs.mkdirSync(path.join(workDir, 'profile'), { recursive: true });
    fs.writeFileSync(configPath, oldConfig);
    fs.writeFileSync(path.join(workDir, 'profile', 'native-messaging-hosts'), 'blocker');

    const run = runRegistrationHarness(root, 'profile');
    assert.notEqual(run.result.status, 0);
    assert.equal(fs.readFileSync(configPath, 'utf8'), oldConfig);
    assert.equal(fs.readdirSync(installDir).some((name) => name.includes('.tmp-')), false);
    assert.equal(fs.existsSync(path.join(installDir, '.registration.lock')), false);
    assert.doesNotMatch(run.result.stdout, /registered launcher config/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('PowerShell registration recovers complete and partial abandoned install locks', () => {
  if (process.platform !== 'win32') return;
  for (const content of ['pid=99999999\nstarted=1\nowner=deadowner\n', 'pid=99999999\n']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-register-stale-lock-'));
    const installDir = path.join(root, 'AgentCookieBridge');
    try {
      fs.mkdirSync(installDir, { recursive: true });
      fs.writeFileSync(path.join(installDir, '.registration.lock'), content);
      const run = runRegistrationHarness(root, 'profile');
      assert.equal(run.result.status, 0, run.result.stderr + '\n' + run.trace.join('\n'));
      assert.equal(fs.existsSync(path.join(installDir, '.registration.lock')), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('a timed-out PowerShell acquisition leaves a live install lock intact', () => {
  if (process.platform !== 'win32') return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-register-live-lock-'));
  const installDir = path.join(root, 'AgentCookieBridge');
  try {
    const held = writeLockFile(installDir, process.pid, currentProcessStartMs(), 'liveowner');
    const run = runRegistrationHarness(root, 'profile');
    assert.notEqual(run.result.status, 0);
    assert.match(run.result.stderr + run.trace.join('\n'), /another native host registration is still writing the install directory/);
    assert.equal(fs.readFileSync(path.join(installDir, '.registration.lock'), 'utf8'), held);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the Node manifest writers refuse a launcher that is not published', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-cli-unpublished-'));
  const cli = path.resolve(__dirname, '..', 'host', 'bin', 'register-native-host.js');
  const installDir = path.join(root, 'install');
  const profileDir = path.join(root, 'profile');
  const cases = [
    ['--browser', 'chrome', '--extension-id', 'abcdefghijklmnop', '--write-manifest'],
    ['--browser', 'firefox', '--profile-dir', profileDir]
  ];
  try {
    for (const args of cases) {
      const result = spawnSync(process.execPath, [cli, '--install-dir', installDir].concat(args), { encoding: 'utf8' });
      assert.equal(result.status, 1, result.stderr);
      assert.equal(JSON.parse(result.stderr).error.code, 'LAUNCHER_NOT_INSTALLED');
    }
    assert.equal(fs.existsSync(path.join(installDir, 'native-host-chrome.json')), false);
    assert.equal(fs.existsSync(path.join(profileDir, 'native-messaging-hosts', 'com.agent_cookie_bridge.json')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the Node manifest writers use the shared install lock', () => {
  const cli = path.resolve(__dirname, '..', 'host', 'bin', 'register-native-host.js');
  const source = fs.readFileSync(cli, 'utf8');
  assert.equal(source.split('registration.acquireInstallLock(installDir)').length - 1, 2);
  assert.doesNotMatch(fs.readFileSync(path.resolve(__dirname, '..', 'host', 'src', 'registration.js'), 'utf8'), /\.claim-/);
  assert.equal(source.split('registration.releaseInstallLock(lock)').length - 1, 2);
  const firstLock = source.indexOf('registration.acquireInstallLock(installDir)');
  const manifestWrite = source.indexOf('registration.writeManifest(', firstLock);
  const firefoxBranch = source.indexOf("if (browser === 'firefox')", firstLock);
  const secondLock = source.indexOf('registration.acquireInstallLock(installDir)', firefoxBranch);
  const profileWrite = source.indexOf('fs.mkdirSync(targetDir', secondLock);
  assert.ok(firstLock < manifestWrite);
  assert.ok(secondLock < profileWrite);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-cli-lock-'));
  try {
    const installDir = path.join(root, 'install');
    const lock = registration.acquireInstallLock(installDir);
    const held = fs.readFileSync(path.join(installDir, '.registration.lock'), 'utf8');
    assert.throws(() => registration.acquireInstallLock(installDir, 100), (error) => error.code === 'REGISTRATION_LOCKED');
    assert.equal(fs.readFileSync(path.join(installDir, '.registration.lock'), 'utf8'), held);
    registration.releaseInstallLock(lock);
    assert.equal(fs.existsSync(path.join(installDir, '.registration.lock')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('abandoned install locks from dead PIDs are recoverable', () => {
  for (const content of ['pid=4194303\nstarted=1\nowner=deadowner\n', 'pid=4194303\n']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-cli-stale-lock-'));
    try {
      const installDir = path.join(root, 'install');
      fs.mkdirSync(installDir, { recursive: true });
      fs.writeFileSync(path.join(installDir, '.registration.lock'), content);
      const lock = registration.acquireInstallLock(installDir, 1000);
      const held = fs.readFileSync(path.join(installDir, '.registration.lock'), 'utf8');
      assert.match(held, /^pid=|^started=/m);
      assert.doesNotMatch(held, /deadowner/);
      registration.releaseInstallLock(lock);
      assert.equal(fs.existsSync(path.join(installDir, '.registration.lock')), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('two contenders recover stale and incomplete locks without overlapping holds', async () => {
  const contents = ['pid=4194303\nstarted=1\nowner=deadowner\n', 'pid=4194303\n'];
  for (const content of contents) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-cli-lock-race-'));
    try {
      const installDir = path.join(root, 'install');
      fs.mkdirSync(installDir, { recursive: true });
      fs.writeFileSync(path.join(installDir, '.registration.lock'), content);
      const helper = path.resolve(__dirname, 'fixtures', 'lock-contender.js');
      const results = [path.join(root, 'one.json'), path.join(root, 'two.json')];
      const children = results.map((result) => spawn(process.execPath, [helper, installDir, result], { stdio: ['ignore', 'pipe', 'pipe'] }));
      const exits = await Promise.all(children.map((child) => new Promise((resolve) => child.once('exit', (code) => resolve(code)))));
      assert.deepEqual(exits, [0, 0]);
      const holders = results.map((result) => JSON.parse(fs.readFileSync(result, 'utf8')));
      assert.notEqual(holders[0].owner, holders[1].owner);
      assert.ok(holders[0].acquiredAt >= holders[1].releasedAt || holders[1].acquiredAt >= holders[0].releasedAt);
      for (const holder of holders) {
        assert.match(holder.metadataAtAcquire, /^pid=\d+\nstarted=\d+\nowner=[0-9a-f]{32}\n$/);
        assert.ok(holder.releasedAt > holder.acquiredAt);
      }
      assert.equal(fs.existsSync(path.join(installDir, '.registration.lock')), false);
      assert.equal(fs.readdirSync(installDir).some((name) => name.includes('.claim-') || name.includes('.trash-') || name.includes('.tmp')), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('the Node manifest writers reject invalid launcher config paths', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-cli-bad-config-'));
  const cli = path.resolve(__dirname, '..', 'host', 'bin', 'register-native-host.js');
  const installDir = path.join(root, 'install');
  const configs = [
    ['node=node.exe', 'hostScript=' + nativeHost],
    ['node=' + path.join(root, 'missing-node.exe'), 'hostScript=' + nativeHost],
    ['node=' + process.execPath, 'hostScript=native-host.js']
  ];
  try {
    fs.mkdirSync(installDir, { recursive: true });
    const exe = registration.launcherPath(installDir);
    fs.copyFileSync(path.resolve(__dirname, '..', 'host', 'bin', 'native-host-v1.exe'), exe);
    for (const lines of configs) {
      fs.writeFileSync(registration.launcherConfigPath(installDir), lines.concat('').join('\r\n'));
      const result = spawnSync(process.execPath, [cli, '--install-dir', installDir, '--browser', 'chrome', '--extension-id', 'abcdefghijklmnop', '--write-manifest'], { encoding: 'utf8' });
      assert.equal(result.status, 1, result.stderr);
      assert.equal(JSON.parse(result.stderr).error.code, 'LAUNCHER_NOT_INSTALLED');
    }
    assert.equal(fs.existsSync(path.join(installDir, 'native-host-chrome.json')), false);
    assert.equal(fs.existsSync(path.join(installDir, '.registration.lock')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the Node manifest writers publish manifests only for an installed launcher', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-cli-installed-'));
  const cli = path.resolve(__dirname, '..', 'host', 'bin', 'register-native-host.js');
  const installDir = path.join(root, 'install');
  const profileDir = path.join(root, 'profile');
  try {
    fs.mkdirSync(installDir, { recursive: true });
    const exe = registration.launcherPath(installDir);
    fs.copyFileSync(path.resolve(__dirname, '..', 'host', 'bin', 'native-host-v1.exe'), exe);
    fs.writeFileSync(registration.launcherConfigPath(installDir), ['node=' + process.execPath, 'hostScript=' + nativeHost, ''].join('\r\n'));

    const chrome = spawnSync(process.execPath, [cli, '--install-dir', installDir, '--browser', 'chrome', '--extension-id', 'abcdefghijklmnop', '--write-manifest'], { encoding: 'utf8' });
    assert.equal(chrome.status, 0, chrome.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(installDir, 'native-host-chrome.json'), 'utf8')).path, exe);

    const firefox = spawnSync(process.execPath, [cli, '--install-dir', installDir, '--browser', 'firefox', '--profile-dir', profileDir], { encoding: 'utf8' });
    assert.equal(firefox.status, 0, firefox.stderr);
    const profileManifest = path.join(profileDir, 'native-messaging-hosts', 'com.agent_cookie_bridge.json');
    assert.equal(JSON.parse(fs.readFileSync(profileManifest, 'utf8')).path, exe);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
