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
const originalHome = process.env.HOME || process.env.USERPROFILE || '';
const originalManifestPaths = originalHome ? [
  path.join(originalHome, '.config', 'google-chrome', 'NativeMessagingHosts', 'com.agent_cookie_bridge.json'),
  path.join(originalHome, '.mozilla', 'native-messaging-hosts', 'com.agent_cookie_bridge.json'),
  path.join(originalHome, 'Library', 'Application Support', 'Google', 'Chrome', 'NativeMessagingHosts', 'com.agent_cookie_bridge.json'),
  path.join(originalHome, 'Library', 'Application Support', 'Mozilla', 'NativeMessagingHosts', 'com.agent_cookie_bridge.json')
] : [];
const originalManifestSnapshot = originalManifestPaths.map((file) => ({ file: file, exists: fs.existsSync(file), text: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '' }));

function tempHomeEnv(root, overrides) {
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const env = Object.assign({}, process.env, overrides || {});
  env.HOME = home;
  if (process.platform === 'win32') env.USERPROFILE = home;
  return env;
}

function makeInstalledLauncher(installDir) {
  fs.mkdirSync(installDir, { recursive: true });
  const hostPath = registration.launcherPath(installDir);
  fs.copyFileSync(registration.launcherTemplatePath(), hostPath);
  fs.writeFileSync(registration.launcherConfigPath(installDir), ['node=' + process.execPath, 'hostScript=' + nativeHost, ''].join('\r\n'));
  return hostPath;
}

async function runPosixHolder(command, root) {
  const holder = path.resolve(__dirname, '..', 'host', 'scripts', 'native-host-lock-holder.py');
  const env = tempHomeEnv(root);
  delete env.ACB_TEST_PROFILE_TRACE_FILE;
  const result = spawnSync(registration.pythonCommand(), [holder, '--command', '--path', path.join(command.installDir, '.registration.lock'), '--timeout-ms', '10000'], {
    input: JSON.stringify(command) + '\n',
    encoding: 'utf8',
    env: env,
    timeout: 10000
  });
  const line = result.stdout.split(/\r?\n/).find((item) => item.startsWith('RESULT '));
  assert.ok(line, result.stdout + result.stderr);
  return { status: result.status, result: JSON.parse(line.slice('RESULT '.length)) };
}

async function waitForPid(file, timeoutMs) {
  await waitFor(file, timeoutMs);
  const deadline = Date.now() + timeoutMs;
  let text = '';
  while (Date.now() < deadline) {
    text = fs.readFileSync(file, 'utf8').trim();
    if (/^[1-9][0-9]*$/.test(text)) return Number(text);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Invalid holder PID marker in ' + file + ': ' + JSON.stringify(text));
}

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

function readTraceEvents(file) {
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => {
    const parts = line.split(' ');
    return { event: parts[0], time: Number(parts[2]) };
  });
}

function traceUnitsPerMs() {
  return process.platform === 'win32' ? 10000 : 1000000;
}

function assertNonOverlappingTrace(events, minDelayMs) {
  const starts = events.filter((event) => event.event === 'start').map((event) => event.time).sort((a, b) => a - b);
  const ends = events.filter((event) => event.event === 'end').map((event) => event.time).sort((a, b) => a - b);
  assert.equal(starts.length, 2, JSON.stringify(events));
  assert.equal(ends.length, 2, JSON.stringify(events));
  assert.ok(ends[0] <= starts[1], JSON.stringify(events));
  for (let index = 0; index < ends.length; index += 1) {
    assert.ok(ends[index] - starts[index] >= minDelayMs * traceUnitsPerMs(), JSON.stringify(events));
  }
}

function assertRegistryRollbackEvidence(run) {
  assert.ok(run.trace.some((line) => line.startsWith('registry-set:HKCU:\\Software\\Mozilla\\NativeMessagingHosts\\')), 'missing registry update attempt in trace: ' + run.trace.join('\n'));
  assert.ok(run.trace.some((line) => line.includes('simulated registry failure')), run.trace.join('\n'));
}

function hasStageFiles(directories) {
  return directories.some((directory) => fs.existsSync(directory) && fs.readdirSync(directory).some((name) => name.includes('.stage-')));
}

async function withPrivateStateDir(root, operation) {
  const previous = process.env.ACB_TEST_PRIVATE_STATE_DIR;
  process.env.ACB_TEST_PRIVATE_STATE_DIR = path.join(root, 'state');
  try {
    return await operation();
  } finally {
    if (previous === undefined) delete process.env.ACB_TEST_PRIVATE_STATE_DIR;
    else process.env.ACB_TEST_PRIVATE_STATE_DIR = previous;
  }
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

test('PowerShell registration uses only the named mutex for mutual exclusion', () => {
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
  const publish = at(script, 'Publish-Launcher -Source $launcherTemplate -Destination $exePath', hostScript);
  const stage = at(script, '$stagedConfig = New-StagedFile -Path $sidecarPath -Text $configText', publish);
  const commit = at(script, 'Commit-StagedFile -Path $sidecarPath -StagedPath $stagedConfig', stage);
  const manifest = at(script, 'Write-FileAtomic -Path $manifestPath -Text $manifestText', commit);
  const firefoxProfile = at(script, 'Write-FileAtomic -Path (Join-Path $targetDir ($name + \'.json\')) -Text $manifestText', manifest);
  const chromeRegistry = at(script, 'New-Item -Path $chromeKey -Force | Out-Null', firefoxProfile);
  const mutexRelease = at(script, 'if ($acquired) { $mutex.ReleaseMutex() }', chromeRegistry);
  const scope = script.slice(globalMutex, mutexRelease);

  const falseAssignment = at(script, '$acquired = $false', globalMutex);
  assert.ok(globalMutex < falseAssignment && falseAssignment < wait);
  assert.ok(wait < abandoned && abandoned < node);
  assert.ok(publish < stage && stage < commit && commit < manifest);
  assert.ok(manifest < firefoxProfile && firefoxProfile < chromeRegistry && chromeRegistry < mutexRelease);
  assert.equal(script.split('Commit-StagedFile -Path $sidecarPath -StagedPath $stagedConfig').length - 1, 1);
  assert.match(script, /catch \[System\.Threading\.AbandonedMutexException\]\s*\{\s*\$acquired = \$true\s*\}/);
  assert.equal(script.split('$mutex.ReleaseMutex()').length - 1, 1);
  for (const needle of [
    '$nodePath = Get-NodePath',
    '$hostScript = Get-HostScriptPath',
    'Publish-Launcher -Source $launcherTemplate -Destination $exePath',
    '$stagedConfig = New-StagedFile -Path $sidecarPath -Text $configText',
    'Commit-StagedFile -Path $sidecarPath -StagedPath $stagedConfig',
    'Write-FileAtomic -Path $manifestPath -Text $manifestText'
  ]) {
    assert.ok(scope.includes(needle), 'operation outside mutex scope: ' + needle);
  }
  assert.doesNotMatch(scope, /\$mutex\.ReleaseMutex\(\)/);
  assert.doesNotMatch(script, /registration\.lock|claim|trash|owner|stale|Acquire-InstallLock|Release-InstallLock|New-LockMetadata|Move-ToTrash/i);
  assert.match(script, /Resolve-AbsolutePath -Path \$ProfileDir/);
  assert.match(script, /Write-FileAtomic -Path \$manifestPath -Text \$previousManifest/);
  assert.match(script, /Write-FileAtomic -Path \$sidecarPath -Text \$previousSidecar/);
  assert.match(script, /Write-FileAtomic -Path \$profileManifestPath -Text \$previousProfileManifest/);
  assert.match(script, /WindowsIdentity\]::GetCurrent\(\)\.User\.Value/);
  assert.match(script, /\[System\.IO\.File\]::Replace/);
  assert.match(script, /\[System\.IO\.File\]::Move/);
  assert.match(script, /Remove-StagedFile -Path \$backup/);
  assert.match(script, /Get-LauncherHash/);
  assert.doesNotMatch(script, /rustc/);
});

test('the Windows holder validates and writes inside the named mutex', () => {
  const holder = fs.readFileSync(path.resolve(__dirname, '..', 'host', 'scripts', 'native-host-lock-holder.ps1'), 'utf8');
  assert.match(holder, /Global\\AgentCookieBridge-NativeHost-Registration-/);
  assert.match(holder, /catch \[System\.Threading\.AbandonedMutexException\]/);
  assert.match(holder, /CommandMode/);
  assert.match(holder, /ConvertFrom-Json/);
  assert.match(holder, /expectedLauncherDigest/);
  assert.match(holder, /native-host-launch\.cfg/);
  assert.match(holder, /IsPathFullyQualified/);
  assert.doesNotMatch(holder, /\[System\.IO\.Path\]::IsPathRooted/);
  assert.match(holder, /Write-FileAtomic/);
  assert.match(holder, /PathType Leaf/);
  assert.match(holder, /PathType Container/);
  assert.match(holder, /Write-ManifestPair/);
  assert.match(holder, /Get-SharedLockPath/);
  assert.match(holder, /Get-ProfileLockPath/);
  assert.match(holder, /Get-TransactionPath/);
  assert.match(holder, /Recover-Transaction/);
  assert.match(holder, /Open-PrivateLock/);
  assert.match(holder, /ACB_TEST_PRIVATE_STATE_DIR/);
  assert.match(holder, /ACB_TEST_EXPECTED_LOCK_PRINCIPAL/);
  assert.match(holder, /ACB_TEST_DELAY_BETWEEN_COMMITS_MS/);
  assert.match(holder, /ACB_TEST_FAIL_STAGE_BASENAME/);
  assert.match(holder, /Sleep-FromEnv -Name 'ACB_TEST_WRITE_DELAY_MS'/);
  assert.match(holder, /Sleep-FromEnv -Name 'ACB_TEST_PROFILE_DELAY_MS'/);
  assert.match(holder, /operation -eq 'register' -and \$browserManifest/);
  assert.match(holder, /Remove-Item -LiteralPath \$backup -Force/);
  assert.match(holder, /Get-LauncherHash -Path \$hostPath\) -ne \$expected/);
  assert.match(holder, /ACB_TEST_FAIL_PROFILE_COMMIT/);
  assert.match(holder, /ACB_TEST_TRACE_FILE/);
  assert.match(holder, /Write-ProfileTrace -Event 'start'/);
  assert.match(holder, /Write-ProfileTrace -Event 'rollback'/);
  assert.match(holder, /Write-ProfileTrace -Event 'end'/);
  assert.match(holder, /ACB_TEST_PROFILE_DELAY_MS/);
  assert.match(holder, /Write-Trace -Event 'start'/);
  assert.match(holder, /New-Object System\.IO\.StreamReader\(\[Console\]::OpenStandardInput\(\), \(New-Object System\.Text\.UTF8Encoding\(\$false\)\)\)/);
  assert.doesNotMatch(holder, /\[Console\]::In\.ReadLine\(\)/);
  assert.match(holder, /Write-FileAtomic -Path \$env:ACB_TEST_PID_FILE/);
  assert.match(holder, /Write-FileAtomic -Path \$env:ACB_TEST_PID_FILE_BEFORE_COMMITS/);
  assert.match(holder, /operation -ne 'install-manifest'/);
  assert.match(holder, /ACB_TEST_DELAY_BEFORE_COMMITS_MS/);
  assert.match(holder, /ACB_TEST_PID_FILE_BEFORE_COMMITS/);
  assert.match(holder, /RESULT /);
  assert.match(holder, /ReleaseMutex\(\)/);
  assert.match(holder, /WriteLine\('READY'\)/);
  assert.ok(holder.indexOf("WriteLine('READY')") < holder.indexOf('$commandReader.ReadLine()'));
  assert.doesNotMatch(holder, /registration\.lock|claim|trash|stale/i);
});

test('the POSIX holder validates and writes inside flock', () => {
  const holder = fs.readFileSync(path.resolve(__dirname, '..', 'host', 'scripts', 'native-host-lock-holder.py'), 'utf8');
  assert.match(holder, /fcntl\.flock/);
  assert.match(holder, /LOCK_EX \| fcntl\.LOCK_NB/);
  assert.match(holder, /'--command'/);
  assert.match(holder, /json\.loads/);
  assert.match(holder, /expectedLauncherDigest/);
  assert.match(holder, /native-host-launch\.cfg/);
  assert.match(holder, /os\.path\.isabs/);
  assert.match(holder, /os\.path\.isfile/);
  assert.match(holder, /full_digest\(host_path\) != expected/);
  assert.match(holder, /write_manifest_pair/);
  assert.match(holder, /shared_lock_path/);
  assert.match(holder, /profile_lock_path/);
  assert.match(holder, /transaction_path/);
  assert.match(holder, /recover_transaction/);
  assert.match(holder, /private_state_dir/);
  assert.match(holder, /O_NOFOLLOW/);
  assert.match(holder, /ACB_TEST_PRIVATE_STATE_DIR/);
  assert.match(holder, /ACB_TEST_EXPECTED_LOCK_UID/);
  assert.match(holder, /ACB_TEST_DELAY_BETWEEN_COMMITS_MS/);
  assert.match(holder, /ACB_TEST_FAIL_STAGE_BASENAME/);
  assert.match(holder, /sleep_from_env\('ACB_TEST_WRITE_DELAY_MS'\)/);
  assert.match(holder, /sleep_from_env\('ACB_TEST_PROFILE_DELAY_MS'\)/);
  assert.match(holder, /operation == 'register' and browser_manifest/);
  assert.match(holder, /ACB_TEST_FAIL_PROFILE_COMMIT/);
  assert.match(holder, /ACB_TEST_TRACE_FILE/);
  assert.match(holder, /os\.replace/);
  assert.match(holder, /ACB_TEST_DELAY_BEFORE_COMMITS_MS/);
  assert.match(holder, /ACB_TEST_PID_FILE_BEFORE_COMMITS/);
  assert.match(holder, /print\('READY'/);
  assert.ok(holder.indexOf("print('READY'") < holder.indexOf('sys.stdin.readline()'));
  assert.match(holder, /RESULT /);
  assert.match(holder, /write_pid_marker/);
  assert.match(holder, /profile_trace = os\.environ\.get\('ACB_TEST_PROFILE_TRACE_FILE'\)/);
  assert.match(holder, /write_profile_trace\('start', profile_trace\)/);
  assert.match(holder, /write_profile_trace\('rollback', os\.environ\.get\('ACB_TEST_PROFILE_TRACE_FILE'\)/);
  assert.match(holder, /write_profile_trace\('end', profile_trace\)/);
  assert.match(holder, /ACB_TEST_PROFILE_DELAY_MS/);
  assert.doesNotMatch(holder, /open\(pid_file, 'w'/);
  assert.match(holder, /operation not in/);
  assert.match(holder, /os\.path\.realpath\(profile_dir\)/);
  assert.match(holder, /os\.chmod\(stage, 0o755\)/);
  assert.match(holder, /os\.access\(host_path, os\.X_OK\)/);
  assert.match(holder, /browserManifestDir/);
  assert.match(holder, /ACB_TEST_DELAY_BEFORE_COMMITS_MS/);
  assert.doesNotMatch(holder, /owner|stale|claim|trash/i);
});

function runRegistrationHarness(root, profileDir, failRegistry) {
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
  ].concat(failRegistry ? ['-FailRegistry'] : []), { encoding: 'utf8', timeout: 30000 });
  const trace = fs.existsSync(tracePath)
    ? fs.readFileSync(tracePath, 'utf8').split(/\r?\n/).filter(Boolean)
    : [];
  return { result: result, trace: trace, installDir: installDir, workDir: workDir };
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

test('a failed Firefox registration restores the shared sidecar and browser-visible registration', () => {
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

    const manifestPath = path.join(installDir, 'native-host-firefox.json');
    const run = runRegistrationHarness(root, 'profile');
    assert.notEqual(run.result.status, 0);
    assert.equal(fs.existsSync(manifestPath), false);
    assert.equal(fs.readFileSync(configPath, 'utf8'), oldConfig);
    assert.equal(run.trace.some((line) => line.startsWith('registry-new:')), false);
    assert.equal(fs.readdirSync(installDir).some((name) => name.includes('.stage-') || name.includes('.tmp-')), false);
    assert.equal(fs.existsSync(path.join(installDir, '.registration.lock')), false);
    assert.doesNotMatch(run.result.stdout, /registered launcher config/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the protected command refuses a launcher that is not published', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-cli-unpublished-'));
  const installDir = path.join(root, 'install');
  const profileDir = path.join(root, 'profile');
  try {
    for (const browser of ['chrome', 'firefox']) {
      await assert.rejects(() => registration.runProtectedRegistration({
        mode: 'register',
      operation: 'register',
        installDir: installDir,
        browser: browser,
        extensionId: 'abcdefghijklmnop',
        hostPath: registration.launcherPath(installDir),
        profileDir: browser === 'firefox' ? profileDir : '',
        manifest: registration.buildManifest({ browser: browser, extensionId: 'abcdefghijklmnop', hostPath: registration.launcherPath(installDir) }),
        expectedLauncherDigest: registration.launcherDigestFull()
      }), (error) => error.code === 'LAUNCHER_NOT_INSTALLED');
    }
    assert.equal(fs.existsSync(path.join(installDir, 'native-host-chrome.json')), false);
    assert.equal(fs.existsSync(path.join(profileDir, 'native-messaging-hosts', 'com.agent_cookie_bridge.json')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the CLI delegates protected writes to the lock holder', async () => {
  const cli = path.resolve(__dirname, '..', 'host', 'bin', 'register-native-host.js');
  const source = fs.readFileSync(cli, 'utf8');
  const registrationSource = fs.readFileSync(path.resolve(__dirname, '..', 'host', 'src', 'registration.js'), 'utf8');
  assert.match(source, /await registration\.runProtectedRegistration\(/);
  assert.doesNotMatch(source, /acquireInstallLock|releaseInstallLock|assertInstallLockHeld|writeManifest\(|fs\.mkdirSync|fs\.writeFileSync/);
  assert.match(source, /expectedLauncherDigest: registration\.launcherDigestFull\(\)/);
  assert.match(source, /operation: operation/);
  assert.match(source, /nativeMessagingDirectory\(browser, registration\.platform\(\)\)/);
  assert.match(source, /profileDir = flags\['profile-dir'\]/);
  assert.match(source, /browserManifestDir/);
  assert.match(source, /install-manifest/);
  assert.doesNotMatch(registrationSource, /assertInstallLockHeld|claim|trash|stale|owner token|metadata|lockOwnerIsLive/i);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-cli-lock-'));
  try {
    const installDir = path.join(root, 'install');
    fs.mkdirSync(installDir, { recursive: true });
    const lockPath = path.join(installDir, '.registration.lock');
    fs.writeFileSync(lockPath, 'arbitrary stale text');
    const lock = await registration.acquireInstallLock(installDir, 2000);
    try {
      await assert.rejects(() => registration.acquireInstallLock(installDir, 100), (error) => error.code === 'REGISTRATION_LOCKED');
      assert.equal(fs.readFileSync(lockPath, 'utf8'), 'arbitrary stale text');
    } finally {
      await registration.releaseInstallLock(lock);
    }
    const next = await registration.acquireInstallLock(installDir, 2000);
    try {
      assert.equal(fs.readFileSync(lockPath, 'utf8'), 'arbitrary stale text');
    } finally {
      await registration.releaseInstallLock(next);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('holder TIMEOUT and premature exit map to distinct errors', async () => {
  const timeoutState = {};
  const timeoutChild = spawn(process.execPath, ['-e', "console.log('TIMEOUT'); process.exit(2)"], { stdio: ['ignore', 'pipe', 'pipe'] });
  await assert.rejects(() => registration.waitForHolderReady(timeoutChild, 1000, timeoutState), (error) => error.code === 'REGISTRATION_LOCKED');

  const failedState = {};
  const failedChild = spawn(process.execPath, ['-e', "console.error('permission denied'); process.exit(1)"], { stdio: ['ignore', 'pipe', 'pipe'] });
  await assert.rejects(() => registration.waitForHolderReady(failedChild, 1000, failedState), (error) => error.code === 'LOCK_HOLDER_FAILED' && error.diagnostic.includes('permission denied'));
});

test('killing the holder before its write stops registration and the lock is reusable', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-holder-kill-'));
  const cli = path.resolve(__dirname, '..', 'host', 'bin', 'register-native-host.js');
  const installDir = path.join(root, 'install');
  const pidFile = path.join(root, 'holder.pid');
  const args = ['--install-dir', installDir, '--browser', 'chrome', '--extension-id', 'abcdefghijklmnop', '--write-manifest'];
  try {
    const exe = makeInstalledLauncher(installDir);

    const child = spawn(process.execPath, [cli].concat(args), {
      encoding: 'utf8',
      env: tempHomeEnv(root, { ACB_TEST_DELAY_MS: '2000', ACB_TEST_PID_FILE: pidFile }),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const exited = new Promise((resolve) => child.once('close', (code) => resolve(code)));
    const holderPid = await waitForPid(pidFile, 5000);
    process.kill(holderPid);
    const code = await exited;
    assert.notEqual(code, 0);
    assert.equal(JSON.parse(stderr).error.code, 'LOCK_HOLDER_FAILED');
    assert.equal(stdout.trim(), '');
    assert.equal(fs.existsSync(path.join(installDir, 'native-host-chrome.json')), false);

    const retryEnv = tempHomeEnv(root);
    delete retryEnv.ACB_TEST_DELAY_MS;
    delete retryEnv.ACB_TEST_PID_FILE;
    const retry = spawnSync(process.execPath, [cli].concat(args), { encoding: 'utf8', env: retryEnv, timeout: 10000 });
    assert.equal(retry.status, 0, retry.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(installDir, 'native-host-chrome.json'), 'utf8')).path, exe);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a slow registration after acquisition is not killed by the acquisition timer', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-slow-holder-'));
  const installDir = path.join(root, 'install');
  const originalDelay = process.env.ACB_TEST_DELAY_MS;
  const originalPidFile = process.env.ACB_TEST_PID_FILE;
  try {
    const exe = makeInstalledLauncher(installDir);

    process.env.ACB_TEST_DELAY_MS = '1800';
    delete process.env.ACB_TEST_PID_FILE;
    const result = await registration.runProtectedRegistration({
      mode: 'register',
      operation: 'register',
      installDir: installDir,
      browser: 'chrome',
      extensionId: 'abcdefghijklmnop',
      hostPath: exe,
      manifest: registration.buildManifest({ browser: 'chrome', extensionId: 'abcdefghijklmnop', hostPath: exe }),
      expectedLauncherDigest: registration.launcherDigestFull()
    }, 700);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(fs.existsSync(path.join(installDir, 'native-host-chrome.json')), true);
  } finally {
    if (originalDelay === undefined) delete process.env.ACB_TEST_DELAY_MS;
    else process.env.ACB_TEST_DELAY_MS = originalDelay;
    if (originalPidFile === undefined) delete process.env.ACB_TEST_PID_FILE;
    else process.env.ACB_TEST_PID_FILE = originalPidFile;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('killing the holder before either manifest commit leaves both manifests unchanged', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-holder-before-commits-'));
  const cli = path.resolve(__dirname, '..', 'host', 'bin', 'register-native-host.js');
  const installDir = path.join(root, 'install');
  const profileDir = path.join(root, 'profile');
  const pidFile = path.join(root, 'holder.pid');
  const args = ['--install-dir', installDir, '--browser', 'firefox', '--profile-dir', profileDir];
  const profileManifest = path.join(profileDir, 'native-messaging-hosts', 'com.agent_cookie_bridge.json');
  try {
    const exe = makeInstalledLauncher(installDir);

    const child = spawn(process.execPath, [cli].concat(args), {
      encoding: 'utf8',
      env: tempHomeEnv(root, { ACB_TEST_DELAY_BEFORE_COMMITS_MS: '2000', ACB_TEST_PID_FILE_BEFORE_COMMITS: pidFile }),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const exited = new Promise((resolve) => child.once('close', (code) => resolve(code)));
    const holderPid = await waitForPid(pidFile, 5000);
    assert.equal(fs.existsSync(path.join(installDir, 'native-host-firefox.json')), false);
    assert.equal(fs.existsSync(profileManifest), false);
    process.kill(holderPid);
    const code = await exited;
    assert.notEqual(code, 0);
    assert.equal(JSON.parse(stderr).error.code, 'LOCK_HOLDER_FAILED');
    assert.equal(stdout.trim(), '');
    assert.equal(fs.existsSync(path.join(installDir, 'native-host-firefox.json')), false);
    assert.equal(fs.existsSync(profileManifest), false);

    const lock = await registration.acquireInstallLock(installDir, 10000);
    try {
      assert.ok(lock.kind === 'windows-mutex' || lock.kind === 'posix-flock');
    } finally {
      await registration.releaseInstallLock(lock);
    }

    const retryEnv = tempHomeEnv(root);
    delete retryEnv.ACB_TEST_DELAY_BEFORE_COMMITS_MS;
    delete retryEnv.ACB_TEST_PID_FILE_BEFORE_COMMITS;
    const retry = spawnSync(process.execPath, [cli].concat(args), { encoding: 'utf8', env: retryEnv, timeout: 10000 });
    assert.equal(retry.status, 0, retry.stderr);
    assert.equal(fs.existsSync(profileManifest), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an OS lock holder killed mid-hold is released for the next acquisition', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-cli-killed-holder-'));
  try {
    const installDir = path.join(root, 'install');
    const resultPath = path.join(root, 'holder.json');
    const helper = path.resolve(__dirname, 'fixtures', 'lock-contender.js');
    const child = spawn(process.execPath, [helper, installDir, resultPath, '20000'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    await waitFor(resultPath, 5000);
    const held = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    assert.equal(held.ok, true, JSON.stringify(held));
    child.kill();
    await exited;
    const lock = await registration.acquireInstallLock(installDir, 10000);
    try {
      assert.ok(lock.kind === 'windows-mutex' || lock.kind === 'posix-flock');
    } finally {
      await registration.releaseInstallLock(lock);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('two contenders cannot overlap OS lock holds', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-cli-lock-race-'));
  try {
    const installDir = path.join(root, 'install');
    fs.mkdirSync(installDir, { recursive: true });
    const staleText = 'arbitrary stale text';
    fs.writeFileSync(path.join(installDir, '.registration.lock'), staleText);
    const helper = path.resolve(__dirname, 'fixtures', 'lock-contender.js');
    const results = [path.join(root, 'one.json'), path.join(root, 'two.json')];
    const children = results.map((result) => spawn(process.execPath, [helper, installDir, result], { stdio: ['ignore', 'pipe', 'pipe'] }));
    const exits = await Promise.all(children.map((child) => new Promise((resolve) => child.once('exit', (code) => resolve(code)))));
    assert.deepEqual(exits, [0, 0]);
    const holders = results.map((result) => JSON.parse(fs.readFileSync(result, 'utf8')));
    assert.notEqual(holders[0].owner, holders[1].owner);
    assert.equal(holders[0].kind, holders[1].kind);
    assert.ok(holders[0].acquiredAt >= holders[1].releaseRequestedAt || holders[1].acquiredAt >= holders[0].releaseRequestedAt, JSON.stringify(holders));
    for (const holder of holders) {
      assert.ok(holder.kind === 'windows-mutex' || holder.kind === 'posix-flock');
      assert.ok(holder.releaseRequestedAt > holder.acquiredAt);
      assert.ok(holder.releasedAt >= holder.releaseRequestedAt);
    }
    assert.equal(fs.readFileSync(path.join(installDir, '.registration.lock'), 'utf8'), staleText);
    assert.equal(fs.readdirSync(installDir).some((name) => name.includes('.claim-') || name.includes('.trash-') || name.includes('.tmp')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the protected holder rejects invalid launcher config paths without a replacement', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-cli-bad-config-'));
  const installDir = path.join(root, 'install');
  const configs = [
    ['node=node.exe', 'hostScript=' + nativeHost],
    ['node=' + path.join(root, 'missing-node.exe'), 'hostScript=' + nativeHost],
    ['node=' + process.execPath, 'hostScript=native-host.js']
  ];
  try {
    const exe = makeInstalledLauncher(installDir);
    await withPrivateStateDir(root, async () => {
      for (const lines of configs) {
        fs.writeFileSync(registration.launcherConfigPath(installDir), lines.concat('').join('\r\n'));
        await assert.rejects(() => registration.runProtectedRegistration({
          mode: 'register',
          operation: 'register',
          installDir: installDir,
          browser: 'chrome',
          extensionId: 'abcdefghijklmnop',
          hostPath: exe,
          manifest: registration.buildManifest({ browser: 'chrome', extensionId: 'abcdefghijklmnop', hostPath: exe }),
          expectedLauncherDigest: registration.launcherDigestFull()
        }), (error) => error.code === 'LAUNCHER_NOT_INSTALLED');
      }
    });
    assert.equal(fs.existsSync(path.join(installDir, 'native-host-chrome.json')), false);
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
    const exe = makeInstalledLauncher(installDir);

    const chrome = spawnSync(process.execPath, [cli, '--install-dir', installDir, '--browser', 'chrome', '--extension-id', 'abcdefghijklmnop', '--write-manifest'], { encoding: 'utf8', env: tempHomeEnv(root) });
    assert.equal(chrome.status, 0, chrome.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(installDir, 'native-host-chrome.json'), 'utf8')).path, exe);

    const firefox = spawnSync(process.execPath, [cli, '--install-dir', installDir, '--browser', 'firefox', '--profile-dir', profileDir], { encoding: 'utf8', env: tempHomeEnv(root) });
    assert.equal(firefox.status, 0, firefox.stderr);
    const profileManifest = path.join(profileDir, 'native-messaging-hosts', 'com.agent_cookie_bridge.json');
    assert.equal(JSON.parse(fs.readFileSync(profileManifest, 'utf8')).path, exe);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the POSIX launcher is selected and executable without changing the host OS', () => {
  const installDir = path.join(os.tmpdir(), 'acb-launcher-selection');
  const windowsPath = registration.launcherPath(installDir, 'win32');
  const posixPath = registration.launcherPath(installDir, 'linux');
  assert.match(windowsPath, /native-host-v1-[0-9a-f]{12}\.exe$/);
  assert.match(posixPath, /native-host-v1-[0-9a-f]{12}\.sh$/);
  const template = registration.launcherTemplatePath('darwin');
  const indexLine = execFileSync('git', ['ls-files', '-s', template], { encoding: 'utf8' });
  assert.match(indexLine, /^100755 /);
  const script = fs.readFileSync(template, 'utf8');
  assert.match(script, /native-host-launch\.cfg/);
  assert.match(script, /exec "\$node" "\$host_script" "\$@"/);
  assert.match(script, /launcher=\$0/);
  assert.match(script, /readlink/);
  assert.match(script, /dirname -- "\$launcher"/);
  assert.equal(registration.launcherDigestFull('linux').length, 64);
  assert.notEqual(registration.launcherDigestFull('linux'), registration.launcherDigestFull('win32'));
});

test('protected registration creates a missing install directory', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-missing-install-'));
  const cli = path.resolve(__dirname, '..', 'host', 'bin', 'register-native-host.js');
  const installDir = path.join(root, 'new', 'install');
  try {
    const result = spawnSync(process.execPath, [cli, '--install-dir', installDir, '--browser', 'chrome', '--extension-id', 'abcdefghijklmnop', '--write-manifest'], { encoding: 'utf8', env: tempHomeEnv(root), timeout: 10000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(registration.launcherPath(installDir)), true);
    assert.equal(fs.existsSync(registration.launcherConfigPath(installDir)), true);
    assert.equal(fs.existsSync(path.join(installDir, 'native-host-chrome.json')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('directory-valued launcher configuration is refused', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-directory-config-'));
  const installDir = path.join(root, 'install');
  const directory = path.join(root, 'directory');
  try {
    fs.mkdirSync(directory);
    const exe = makeInstalledLauncher(installDir);
    const configs = [
      ['node=' + directory, 'hostScript=' + nativeHost],
      ['node=' + process.execPath, 'hostScript=' + directory]
    ];
    await withPrivateStateDir(root, async () => {
      for (const lines of configs) {
        fs.writeFileSync(registration.launcherConfigPath(installDir), lines.concat('').join('\r\n'));
        await assert.rejects(() => registration.runProtectedRegistration({
          mode: 'register',
          operation: 'register',
          installDir: installDir,
          browser: 'chrome',
          extensionId: 'abcdefghijklmnop',
          hostPath: exe,
          manifest: registration.buildManifest({ browser: 'chrome', extensionId: 'abcdefghijklmnop', hostPath: exe }),
          expectedLauncherDigest: registration.launcherDigestFull()
        }), (error) => error.code === 'LAUNCHER_NOT_INSTALLED');
      }
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('drive-relative launcher configuration is refused even when Test-Path resolves it', async () => {
  if (process.platform !== 'win32') return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-drive-relative-'));
  const installDir = path.join(root, 'install');
  try {
    const exe = makeInstalledLauncher(installDir);
    fs.writeFileSync(path.join(root, 'node.exe'), '');
    const drive = path.parse(root).root.slice(0, 2);
    const driveRelativeNode = drive + 'node.exe';
    assert.equal(fs.existsSync(path.resolve(root, driveRelativeNode)), true);
    fs.writeFileSync(registration.launcherConfigPath(installDir), ['node=' + driveRelativeNode, 'hostScript=' + nativeHost, ''].join('\r\n'));
    await withPrivateStateDir(root, async () => {
      await assert.rejects(() => registration.runProtectedRegistration({
        mode: 'register',
        operation: 'register',
        installDir: installDir,
        browser: 'chrome',
        extensionId: 'abcdefghijklmnop',
        hostPath: exe,
        manifest: registration.buildManifest({ browser: 'chrome', extensionId: 'abcdefghijklmnop', hostPath: exe }),
        expectedLauncherDigest: registration.launcherDigestFull()
      }), (error) => error.code === 'LAUNCHER_NOT_INSTALLED');
    });
    assert.equal(fs.existsSync(path.join(installDir, 'native-host-chrome.json')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Windows PowerShell is resolved from System32 and never by PATH', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '..', 'host', 'src', 'registration.js'), 'utf8');
  assert.doesNotMatch(source, /spawn\('powershell\.exe'/);
  assert.match(source, /System32.*WindowsPowerShell.*powershell\.exe/);
  assert.match(source, /POWERSHELL_NOT_FOUND/);
  if (process.platform !== 'win32') return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-systemroot-'));
  const fake = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const previous = process.env.SystemRoot;
  try {
    fs.mkdirSync(path.dirname(fake), { recursive: true });
    fs.writeFileSync(fake, '');
    process.env.SystemRoot = root;
    assert.equal(registration.powerShellCommand(), fake);
  } finally {
    if (previous === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a matching digest prefix with a wrong full digest is refused', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-forged-digest-'));
  const installDir = path.join(root, 'install');
  try {
    const hostPath = makeInstalledLauncher(installDir);
    const full = registration.launcherDigestFull();
    const tail = full.slice(12) === '0'.repeat(52) ? 'f'.repeat(52) : '0'.repeat(52);
    const forged = full.slice(0, 12) + tail;
    await assert.rejects(() => registration.runProtectedRegistration({
      mode: 'register',
      operation: 'register',
      installDir: installDir,
      browser: 'chrome',
      extensionId: 'abcdefghijklmnop',
      hostPath: hostPath,
      manifest: registration.buildManifest({ browser: 'chrome', extensionId: 'abcdefghijklmnop', hostPath: hostPath }),
      expectedLauncherDigest: forged
    }), (error) => error.code === 'LAUNCHER_NOT_INSTALLED');
    assert.equal(fs.existsSync(path.join(installDir, 'native-host-chrome.json')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a failed Firefox commit restores both manifests', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-firefox-rollback-'));
  const cli = path.resolve(__dirname, '..', 'host', 'bin', 'register-native-host.js');
  const installDir = path.join(root, 'install');
  const profileDir = path.join(root, 'profile');
  const installManifest = path.join(installDir, 'native-host-firefox.json');
  const profileManifest = path.join(profileDir, 'native-messaging-hosts', 'com.agent_cookie_bridge.json');
  const trace = path.join(root, 'profile-trace.txt');
  try {
    makeInstalledLauncher(installDir);
    fs.mkdirSync(path.dirname(profileManifest), { recursive: true });
    fs.writeFileSync(installManifest, 'old install');
    fs.writeFileSync(profileManifest, 'old profile');
    const result = spawnSync(process.execPath, [cli, '--install-dir', installDir, '--browser', 'firefox', '--profile-dir', profileDir], {
      encoding: 'utf8',
      env: tempHomeEnv(root, {
        ACB_TEST_FAIL_PROFILE_COMMIT: '1',
        ACB_TEST_PROFILE_TRACE_FILE: trace
      })
    });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(JSON.parse(result.stderr).error.code, 'WRITE_FAILED');
    const events = fs.readFileSync(trace, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => {
      const parts = line.split(' ');
      return { event: parts[0], time: Number(parts[2]) };
    });
    assert.deepEqual(events.map((event) => event.event), ['start', 'rollback', 'end'], JSON.stringify(events));
    assert.ok(events[0].time <= events[1].time && events[1].time <= events[2].time, JSON.stringify(events));
    assert.equal(fs.readFileSync(installManifest, 'utf8'), 'old install');
    assert.equal(fs.readFileSync(profileManifest, 'utf8'), 'old profile');
    assert.equal(fs.readdirSync(installDir).some((name) => name.includes('.stage-') || name.includes('.backup-')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Firefox registrations against one profile do not overlap writes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-profile-race-'));
  const cli = path.resolve(__dirname, '..', 'host', 'bin', 'register-native-host.js');
  const profileDir = path.join(root, 'profile');
  const trace = path.join(root, 'profile-trace.txt');
  const installs = [path.join(root, 'one'), path.join(root, 'two')];
  try {
    const env = tempHomeEnv(root, {
      ACB_TEST_PROFILE_TRACE_FILE: trace,
      ACB_TEST_PROFILE_DELAY_MS: '800',
      ACB_TEST_WRITE_DELAY_MS: '800',
      ACB_TEST_PRIVATE_STATE_DIR: path.join(root, 'state')
    });
    const children = installs.map((installDir) => spawn(process.execPath, [cli, '--install-dir', installDir, '--browser', 'firefox', '--profile-dir', profileDir], { stdio: ['ignore', 'pipe', 'pipe'], env: env }));
    const exits = await Promise.all(children.map((child) => new Promise((resolve) => child.once('exit', resolve))));
    assert.deepEqual(exits, [0, 0]);
    const events = readTraceEvents(trace);
    assertNonOverlappingTrace(events, 800);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a failed launcher config commit does not expose a registration', () => {
  if (process.platform !== 'win32') return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-config-commit-fail-'));
  const sidecar = path.join(root, 'AgentCookieBridge', 'native-host-launch.cfg');
  try {
    fs.mkdirSync(sidecar, { recursive: true });
    const run = runRegistrationHarness(root, 'profile');
    assert.notEqual(run.result.status, 0);
    assert.equal(fs.existsSync(path.join(root, 'AgentCookieBridge', 'native-host-firefox.json')), false);
    assert.equal(run.trace.some((line) => line.startsWith('registry-new:') || line.startsWith('registry-set:')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('whitespace profile directories are refused before publication', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-whitespace-profile-'));
  const cli = path.resolve(__dirname, '..', 'host', 'bin', 'register-native-host.js');
  const installDir = path.join(root, 'install');
  try {
    makeInstalledLauncher(installDir);
    const result = spawnSync(process.execPath, [cli, '--install-dir', installDir, '--browser', 'firefox', '--profile-dir', '   '], { encoding: 'utf8', env: tempHomeEnv(root) });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Firefox registration needs --profile-dir/);
    assert.equal(fs.existsSync(path.join(installDir, 'native-host-firefox.json')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('concurrent protected commands cannot overlap protected writes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-protected-race-'));
  const installDir = path.join(root, 'install');
  const trace = path.join(root, 'write-trace.txt');
  const originalTrace = process.env.ACB_TEST_TRACE_FILE;
  const originalDelay = process.env.ACB_TEST_WRITE_DELAY_MS;
  try {
    makeInstalledLauncher(installDir);
    process.env.ACB_TEST_TRACE_FILE = trace;
    process.env.ACB_TEST_WRITE_DELAY_MS = '500';
    const commands = ['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb'].map((extensionId) => ({
      mode: 'register',
      operation: 'register',
      installDir: installDir,
      browser: 'chrome',
      extensionId: extensionId,
      hostPath: registration.launcherPath(installDir),
      manifest: registration.buildManifest({ browser: 'chrome', extensionId: extensionId, hostPath: registration.launcherPath(installDir) }),
      expectedLauncherDigest: registration.launcherDigestFull()
    }));
    const results = await Promise.all(commands.map((command) => registration.runProtectedRegistration(command, 10000)));
    assert.equal(results.length, 2);
    assert.ok(results.every((result) => result.ok), JSON.stringify(results));
    const events = fs.readFileSync(trace, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => {
      const parts = line.split(' ');
      return { event: parts[0], time: Number(parts[2]) };
    });
    const starts = events.filter((event) => event.event === 'start').map((event) => event.time).sort((a, b) => a - b);
    const ends = events.filter((event) => event.event === 'end').map((event) => event.time).sort((a, b) => a - b);
    assert.equal(starts.length, 2);
    assert.equal(ends.length, 2);
    assert.ok(ends[0] <= starts[1], JSON.stringify(events));
  } finally {
    if (originalTrace === undefined) delete process.env.ACB_TEST_TRACE_FILE;
    else process.env.ACB_TEST_TRACE_FILE = originalTrace;
    if (originalDelay === undefined) delete process.env.ACB_TEST_WRITE_DELAY_MS;
    else process.env.ACB_TEST_WRITE_DELAY_MS = originalDelay;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Firefox --write-manifest writes only the install manifest', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-firefox-install-only-'));
  const cli = path.resolve(__dirname, '..', 'host', 'bin', 'register-native-host.js');
  const installDir = path.join(root, 'install');
  const profileDir = path.join(root, 'profile');
  const env = tempHomeEnv(root);
  const browserDir = registration.nativeMessagingDirectory('firefox', 'linux', env.HOME);
  const browserManifest = path.join(browserDir, registration.nativeMessagingManifestName());
  try {
    const exe = makeInstalledLauncher(installDir);
    fs.mkdirSync(browserDir, { recursive: true });
    fs.writeFileSync(browserManifest, 'browser sentinel');
    const installOnly = spawnSync(process.execPath, [cli, '--install-dir', installDir, '--browser', 'firefox', '--write-manifest'], { encoding: 'utf8', env: env });
    assert.equal(installOnly.status, 0, installOnly.stderr);
    assert.equal(JSON.parse(installOnly.stdout).data.manifestPath, path.join(installDir, 'native-host-firefox.json'));
    assert.equal(JSON.parse(installOnly.stdout).data.installManifestPath, undefined);
    assert.equal(fs.existsSync(path.join(installDir, 'native-host-firefox.json')), true);
    assert.equal(fs.existsSync(path.join(profileDir, 'native-messaging-hosts', 'com.agent_cookie_bridge.json')), false);
    assert.equal(fs.readFileSync(browserManifest, 'utf8'), 'browser sentinel');

    const register = spawnSync(process.execPath, [cli, '--install-dir', installDir, '--browser', 'firefox', '--profile-dir', profileDir], { encoding: 'utf8', env: env });
    assert.equal(register.status, 0, register.stderr);
    assert.equal(JSON.parse(register.stdout).data.manifestPath, path.join(profileDir, 'native-messaging-hosts', 'com.agent_cookie_bridge.json'));
    assert.equal(JSON.parse(register.stdout).data.installManifestPath, path.join(installDir, 'native-host-firefox.json'));
    assert.equal(fs.existsSync(path.join(profileDir, 'native-messaging-hosts', 'com.agent_cookie_bridge.json')), true);
    if (registration.platform() !== 'win32') assert.equal(JSON.parse(fs.readFileSync(browserManifest, 'utf8')).path, exe);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the Windows holder reads UTF-8 command paths', async () => {
  if (process.platform !== 'win32') return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-unicode-path-'));
  const installDir = path.join(root, '桥');
  try {
    const hostPath = registration.launcherPath(installDir);
    const result = await registration.runProtectedRegistration({
      mode: 'register',
      operation: 'install-manifest',
      installDir: installDir,
      browser: 'chrome',
      extensionId: 'abcdefghijklmnop',
      hostPath: hostPath,
      manifest: registration.buildManifest({ browser: 'chrome', extensionId: 'abcdefghijklmnop', hostPath: hostPath }),
      expectedLauncherDigest: registration.launcherDigestFull(),
      launcherTemplate: registration.launcherTemplatePath(),
      nodePath: process.execPath,
      hostScriptPath: nativeHost
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.data.manifestPath, path.join(installDir, 'native-host-chrome.json'));
    assert.equal(fs.existsSync(result.data.manifestPath), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('invalid holder PID markers are rejected before signaling', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-invalid-pid-'));
  try {
    const empty = path.join(root, 'empty.pid');
    const zero = path.join(root, 'zero.pid');
    const invalid = path.join(root, 'invalid.pid');
    fs.writeFileSync(empty, '');
    fs.writeFileSync(zero, '0');
    fs.writeFileSync(invalid, 'not-a-pid');
    await assert.rejects(() => waitForPid(empty, 100), /Invalid holder PID marker/);
    await assert.rejects(() => waitForPid(zero, 100), /Invalid holder PID marker/);
    await assert.rejects(() => waitForPid(invalid, 100), /Invalid holder PID marker/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a directory at the manifest path is refused before any replacement', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-manifest-dir-'));
  const cli = path.resolve(__dirname, '..', 'host', 'bin', 'register-native-host.js');
  const installDir = path.join(root, 'install');
  const manifestPath = path.join(installDir, 'native-host-chrome.json');
  try {
    makeInstalledLauncher(installDir);
    fs.mkdirSync(manifestPath);
    const result = spawnSync(process.execPath, [cli, '--install-dir', installDir, '--browser', 'chrome', '--extension-id', 'abcdefghijklmnop', '--write-manifest'], { encoding: 'utf8', env: tempHomeEnv(root) });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(JSON.parse(result.stderr).error.code, 'WRITE_FAILED');
    assert.equal(fs.statSync(manifestPath).isDirectory(), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('multibyte holder output is decoded once across buffers', () => {
  const text = 'C:\\Users\\桥\\manifest.json';
  const bytes = Buffer.from(text, 'utf8');
  // Split inside the three-byte UTF-8 sequence for 桥, which occupies bytes 9 through 11.
  const split = 10;
  const decoded = registration.decodeUtf8Chunks([bytes.slice(0, split), bytes.slice(split)]);
  assert.equal(decoded, text);
});

test('POSIX browser manifest directories are selectable without changing host OS', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '..', 'host', 'src', 'registration.js'), 'utf8');
  assert.match(source, /function nativeMessagingDirectory\(browser, platform = process\.platform, home\)/);
  const home = path.join(os.tmpdir(), 'acb-home-probe');
  assert.equal(registration.nativeMessagingDirectory('chrome', 'linux', home), path.join(home, '.config', 'google-chrome', 'NativeMessagingHosts'));
  assert.equal(registration.nativeMessagingDirectory('chrome', 'darwin', home), path.join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'NativeMessagingHosts'));
  assert.equal(registration.nativeMessagingDirectory('firefox', 'linux', home), path.join(home, '.mozilla', 'native-messaging-hosts'));
  assert.equal(registration.nativeMessagingDirectory('firefox', 'darwin', home), path.join(home, 'Library', 'Application Support', 'Mozilla', 'NativeMessagingHosts'));
  assert.equal(registration.nativeMessagingManifestName(), 'com.agent_cookie_bridge.json');
});

test('a failed Firefox registry update restores the prior profile manifest', () => {
  if (process.platform !== 'win32') return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-registry-fail-'));
  const installDir = path.join(root, 'AgentCookieBridge');
  const workDir = path.join(root, 'cwd');
  const profileDir = path.join(workDir, 'profile');
  const profileManifest = path.join(profileDir, 'native-messaging-hosts', 'com.agent_cookie_bridge.json');
  const oldProfile = 'old profile manifest';
  const oldInstall = 'old install manifest';
  try {
    fs.mkdirSync(installDir, { recursive: true });
    fs.mkdirSync(path.dirname(profileManifest), { recursive: true });
    fs.writeFileSync(path.join(installDir, 'native-host-firefox.json'), oldInstall);
    fs.writeFileSync(profileManifest, oldProfile);
    const run = runRegistrationHarness(root, 'profile', true);
    assert.notEqual(run.result.status, 0);
    assertRegistryRollbackEvidence(run);
    assert.equal(fs.readFileSync(path.join(installDir, 'native-host-firefox.json'), 'utf8'), oldInstall);
    assert.equal(fs.readFileSync(profileManifest, 'utf8'), oldProfile);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('POSIX holder writes manifests without a profile trace configured', async () => {
  if (process.platform === 'win32') return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-no-profile-trace-'));
  const installDir = path.join(root, 'install');
  const browserDir = path.join(root, 'browser');
  const browserManifest = path.join(browserDir, 'com.agent_cookie_bridge.json');
  try {
    fs.mkdirSync(installDir, { recursive: true });
    fs.mkdirSync(browserDir, { recursive: true });
    const hostPath = registration.launcherPath(installDir, 'linux');
    fs.copyFileSync(registration.launcherTemplatePath('linux'), hostPath);
    fs.writeFileSync(registration.launcherConfigPath(installDir), ['node=' + process.execPath, 'hostScript=' + nativeHost, ''].join('\r\n'));
    const cases = [
      { operation: 'register', browser: 'chrome' },
      { operation: 'install-manifest', browser: 'firefox' }
    ];
    for (const item of cases) {
      fs.writeFileSync(browserManifest, 'browser sentinel');
      const command = {
        mode: 'register',
        operation: item.operation,
        installDir: installDir,
        browser: item.browser,
        extensionId: 'abcdefghijklmnop',
        hostPath: hostPath,
        manifest: registration.buildManifest({ browser: item.browser, extensionId: 'abcdefghijklmnop', hostPath: hostPath }),
        expectedLauncherDigest: registration.launcherDigestFull('linux'),
        launcherTemplate: registration.launcherTemplatePath('linux'),
        nodePath: process.execPath,
        hostScriptPath: nativeHost,
        browserManifestDir: browserDir,
        browserManifestName: registration.nativeMessagingManifestName()
      };
      const output = await runPosixHolder(command, root);
      assert.equal(output.status, 0, JSON.stringify(output));
      assert.equal(output.result.ok, true, JSON.stringify(output));
      const manifestName = item.browser === 'chrome' ? 'native-host-chrome.json' : 'native-host-firefox.json';
      assert.equal(fs.existsSync(path.join(installDir, manifestName)), true);
      if (item.operation === 'register') {
        assert.equal(output.result.data.browserManifestPath, browserManifest);
        assert.equal(JSON.parse(fs.readFileSync(browserManifest, 'utf8')).path, hostPath);
      } else {
        assert.equal(output.result.data.browserManifestPath, undefined);
        assert.equal(fs.readFileSync(browserManifest, 'utf8'), 'browser sentinel');
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a copied POSIX launcher reads its own sidecar from a different working directory', () => {
  if (spawnSync('sh', ['-c', 'true']).status !== 0) return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-launcher-cwd-'));
  const installDir = path.join(root, 'install');
  const workDir = path.join(root, 'cwd');
  const launcher = path.join(installDir, 'native-host-v1-test.sh');
  const realScript = path.join(root, 'real.js');
  const craftedScript = path.join(root, 'crafted.js');
  const output = path.join(root, 'output.txt');
  try {
    fs.mkdirSync(installDir);
    fs.mkdirSync(workDir);
    fs.writeFileSync(realScript, "require('node:fs').writeFileSync(process.argv[2], 'install')\n");
    fs.writeFileSync(craftedScript, "require('node:fs').writeFileSync(process.argv[2], 'crafted')\n");
    fs.copyFileSync(registration.launcherTemplatePath('linux'), launcher);
    fs.chmodSync(launcher, 0o755);
    fs.writeFileSync(path.join(installDir, 'native-host-launch.cfg'), ['node=' + process.execPath, 'hostScript=' + realScript, ''].join('\n'));
    fs.writeFileSync(path.join(workDir, 'native-host-launch.cfg'), ['node=' + process.execPath, 'hostScript=' + craftedScript, ''].join('\n'));
    const run = spawnSync('sh', [launcher, output], { cwd: workDir, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(fs.readFileSync(output, 'utf8'), 'install');

    const link = path.join(workDir, 'linked-launcher.sh');
    try {
      fs.symlinkSync(launcher, link, 'file');
      fs.writeFileSync(output, '');
      const linked = spawnSync('sh', [link, output], { cwd: workDir, encoding: 'utf8' });
      assert.equal(linked.status, 0, linked.stderr);
      assert.equal(fs.readFileSync(output, 'utf8'), 'install');
    } catch (error) {
      if (!['EPERM', 'EACCES'].includes(error.code)) throw error;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('killing the holder between manifest commits is recovered before the next registration', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-midcommit-'));
  const cli = path.resolve(__dirname, '..', 'host', 'bin', 'register-native-host.js');
  const installDir = path.join(root, 'install');
  const profileDir = path.join(root, 'profile');
  const stateDir = path.join(root, 'state');
  const profileManifest = path.join(profileDir, 'native-messaging-hosts', 'com.agent_cookie_bridge.json');
  const installManifest = path.join(installDir, 'native-host-firefox.json');
  const pidFile = path.join(root, 'between.pid');
  const args = ['--install-dir', installDir, '--browser', 'firefox', '--profile-dir', profileDir];
  try {
    const exe = makeInstalledLauncher(installDir);
    fs.mkdirSync(path.dirname(profileManifest), { recursive: true });
    fs.writeFileSync(installManifest, 'old install');
    fs.writeFileSync(profileManifest, 'old profile');
    const env = tempHomeEnv(root, {
      ACB_TEST_PRIVATE_STATE_DIR: stateDir,
      ACB_TEST_DELAY_BETWEEN_COMMITS_MS: '2500',
      ACB_TEST_PID_FILE_BETWEEN_COMMITS: pidFile
    });
    const child = spawn(process.execPath, [cli].concat(args), { env: env, stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = new Promise((resolve) => child.once('close', resolve));
    const holderPid = await waitForPid(pidFile, 5000);
    assert.equal(JSON.parse(fs.readFileSync(installManifest, 'utf8')).path, exe);
    assert.equal(fs.readFileSync(profileManifest, 'utf8'), 'old profile');
    process.kill(holderPid);
    const code = await exited;
    assert.notEqual(code, 0);
    const locks = path.join(stateDir, 'locks');
    assert.ok(fs.readdirSync(locks).some((name) => name.startsWith('tx-') && name.endsWith('.json')));

    const retry = spawnSync(process.execPath, [cli].concat(args), {
      encoding: 'utf8',
      env: tempHomeEnv(root, { ACB_TEST_PRIVATE_STATE_DIR: stateDir }),
      timeout: 10000
    });
    assert.equal(retry.status, 0, retry.stderr);
    assert.equal(JSON.parse(fs.readFileSync(installManifest, 'utf8')).path, exe);
    assert.equal(JSON.parse(fs.readFileSync(profileManifest, 'utf8')).path, exe);
    assert.equal(fs.readdirSync(locks).some((name) => name.startsWith('tx-')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('two installs sharing one browser manifest serialize their writes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-browser-lock-'));
  const installDirs = [path.join(root, 'one'), path.join(root, 'two')];
  const profileDir = path.join(root, 'profile');
  const home = path.join(root, 'home');
  const browserDir = registration.nativeMessagingDirectory('firefox', 'linux', home);
  const browserManifest = path.join(browserDir, registration.nativeMessagingManifestName());
  const trace = path.join(root, 'write-trace.txt');
  const previousState = process.env.ACB_TEST_PRIVATE_STATE_DIR;
  const previousTrace = process.env.ACB_TEST_PROFILE_TRACE_FILE;
  const previousDelay = process.env.ACB_TEST_PROFILE_DELAY_MS;
  try {
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(browserDir, { recursive: true });
    const exes = installDirs.map((installDir) => makeInstalledLauncher(installDir));
    process.env.ACB_TEST_PRIVATE_STATE_DIR = path.join(root, 'state');
    process.env.ACB_TEST_PROFILE_TRACE_FILE = trace;
    process.env.ACB_TEST_PROFILE_DELAY_MS = '700';
    const commands = installDirs.map((installDir, index) => ({
      mode: 'register',
      operation: 'register',
      installDir: installDir,
      browser: 'firefox',
      hostPath: exes[index],
      profileDir: profileDir,
      manifest: registration.buildManifest({ browser: 'firefox', hostPath: exes[index] }),
      expectedLauncherDigest: registration.launcherDigestFull(),
      launcherTemplate: registration.launcherTemplatePath(),
      nodePath: process.execPath,
      hostScriptPath: nativeHost,
      browserManifestDir: browserDir,
      browserManifestName: registration.nativeMessagingManifestName()
    }));
    const results = await Promise.all(commands.map((command) => registration.runProtectedRegistration(command, 10000)));
    assert.ok(results.every((result) => result.ok), JSON.stringify(results));
    assertNonOverlappingTrace(readTraceEvents(trace), 700);
    const final = JSON.parse(fs.readFileSync(browserManifest, 'utf8'));
    assert.ok(exes.includes(final.path), JSON.stringify(final));
    assert.deepEqual(final.allowed_extensions, ['bridge@agent-cookie-bridge.local']);
  } finally {
    if (previousState === undefined) delete process.env.ACB_TEST_PRIVATE_STATE_DIR;
    else process.env.ACB_TEST_PRIVATE_STATE_DIR = previousState;
    if (previousTrace === undefined) delete process.env.ACB_TEST_PROFILE_TRACE_FILE;
    else process.env.ACB_TEST_PROFILE_TRACE_FILE = previousTrace;
    if (previousDelay === undefined) delete process.env.ACB_TEST_PROFILE_DELAY_MS;
    else process.env.ACB_TEST_PROFILE_DELAY_MS = previousDelay;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('install-manifest-only requests leave POSIX browser manifests unchanged', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-posix-install-only-'));
  const installDir = path.join(root, 'install');
  const home = path.join(root, 'home');
  const browserDirs = [
    path.join(home, '.config', 'google-chrome', 'NativeMessagingHosts'),
    path.join(home, '.mozilla', 'native-messaging-hosts'),
    path.join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'NativeMessagingHosts'),
    path.join(home, 'Library', 'Application Support', 'Mozilla', 'NativeMessagingHosts')
  ];
  try {
    fs.mkdirSync(home, { recursive: true });
    const exe = makeInstalledLauncher(installDir);
    await withPrivateStateDir(root, async () => {
      for (const browserDir of browserDirs) {
        for (const browser of ['chrome', 'firefox']) {
          fs.mkdirSync(browserDir, { recursive: true });
          const browserManifest = path.join(browserDir, 'com.agent_cookie_bridge.json');
          fs.writeFileSync(browserManifest, 'browser sentinel');
          const result = await registration.runProtectedRegistration({
            mode: 'register',
            operation: 'install-manifest',
            installDir: installDir,
            browser: browser,
            extensionId: 'abcdefghijklmnop',
            hostPath: exe,
            manifest: registration.buildManifest({ browser: browser, extensionId: 'abcdefghijklmnop', hostPath: exe }),
            expectedLauncherDigest: registration.launcherDigestFull(),
            launcherTemplate: registration.launcherTemplatePath(),
            nodePath: process.execPath,
            hostScriptPath: nativeHost,
            browserManifestDir: browserDir,
            browserManifestName: registration.nativeMessagingManifestName()
          });
          assert.equal(result.ok, true, JSON.stringify(result));
          assert.equal(result.data.browserManifestPath, undefined);
          assert.equal(fs.readFileSync(browserManifest, 'utf8'), 'browser sentinel');
        }
      }
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('unsafe profile lock paths are refused while a private lock still works', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-profile-lock-'));
  const cli = path.resolve(__dirname, '..', 'host', 'bin', 'register-native-host.js');
  const installDir = path.join(root, 'install');
  const profileDir = path.join(root, 'profile');
  const stateDir = path.join(root, 'state');
  const args = ['--install-dir', installDir, '--browser', 'firefox', '--profile-dir', profileDir];
  const env = tempHomeEnv(root, { ACB_TEST_PRIVATE_STATE_DIR: stateDir });
  try {
    makeInstalledLauncher(installDir);
    const first = spawnSync(process.execPath, [cli].concat(args), { encoding: 'utf8', env: env, timeout: 10000 });
    assert.equal(first.status, 0, first.stderr);
    const locks = path.join(stateDir, 'locks');
    const lockFile = fs.readdirSync(locks).find((name) => name.startsWith('profile-') && name.endsWith('.lock'));
    assert.ok(lockFile, fs.readdirSync(locks).join(','));
    const lockPath = path.join(locks, lockFile);
    let symlinkTested = false;
    fs.unlinkSync(lockPath);
    const target = path.join(root, 'lock-target');
    fs.writeFileSync(target, 'target');
    try {
      fs.symlinkSync(target, lockPath, 'file');
      symlinkTested = true;
      const linked = spawnSync(process.execPath, [cli].concat(args), { encoding: 'utf8', env: env, timeout: 10000 });
      assert.equal(linked.status, 1);
      assert.equal(JSON.parse(linked.stderr).error.code, 'REGISTRATION_LOCKED');
      fs.unlinkSync(lockPath);
    } catch (error) {
      if (!['EPERM', 'EACCES'].includes(error.code)) throw error;
      if (!fs.existsSync(lockPath)) fs.writeFileSync(lockPath, 'private lock');
    }
    fs.writeFileSync(lockPath, 'private lock');
    const uid = process.getuid ? process.getuid() : 0;
    const foreignEnv = tempHomeEnv(root, {
      ACB_TEST_PRIVATE_STATE_DIR: stateDir,
      ACB_TEST_EXPECTED_LOCK_UID: String(uid + 1),
      ACB_TEST_EXPECTED_LOCK_PRINCIPAL: 'unexpected\\principal'
    });
    const foreign = spawnSync(process.execPath, [cli].concat(args), { encoding: 'utf8', env: foreignEnv, timeout: 10000 });
    assert.equal(foreign.status, 1);
    assert.equal(JSON.parse(foreign.stderr).error.code, 'REGISTRATION_LOCKED');
    const retry = spawnSync(process.execPath, [cli].concat(args), { encoding: 'utf8', env: env, timeout: 10000 });
    assert.equal(retry.status, 0, retry.stderr);
    if (!symlinkTested) assert.ok(fs.lstatSync(lockPath).isFile());
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an upgrade replaces stale sidecar paths under the registration lock', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-sidecar-upgrade-'));
  const cli = path.resolve(__dirname, '..', 'host', 'bin', 'register-native-host.js');
  const installDir = path.join(root, 'install');
  try {
    const exe = makeInstalledLauncher(installDir);
    fs.writeFileSync(registration.launcherConfigPath(installDir), ['node=' + path.join(root, 'missing-node.exe'), 'hostScript=' + path.join(root, 'missing-host.js'), ''].join('\r\n'));
    const result = spawnSync(process.execPath, [cli, '--install-dir', installDir, '--browser', 'chrome', '--extension-id', 'abcdefghijklmnop', '--write-manifest'], {
      encoding: 'utf8',
      env: tempHomeEnv(root, { ACB_TEST_PRIVATE_STATE_DIR: path.join(root, 'state') })
    });
    assert.equal(result.status, 0, result.stderr);
    const config = fs.readFileSync(registration.launcherConfigPath(installDir), 'utf8');
    assert.match(config, /^node=/m);
    assert.ok(config.includes(process.execPath), config);
    assert.ok(config.includes(nativeHost), config);
    assert.equal(JSON.parse(fs.readFileSync(path.join(installDir, 'native-host-chrome.json'), 'utf8')).path, exe);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a later registration failure restores the updated sidecar', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-sidecar-rollback-'));
  const cli = path.resolve(__dirname, '..', 'host', 'bin', 'register-native-host.js');
  const installDir = path.join(root, 'install');
  const profileDir = path.join(root, 'profile');
  const profileManifest = path.join(profileDir, 'native-messaging-hosts', 'com.agent_cookie_bridge.json');
  const installManifest = path.join(installDir, 'native-host-firefox.json');
  const oldScript = path.join(root, 'old-host.js');
  try {
    makeInstalledLauncher(installDir);
    fs.mkdirSync(path.dirname(profileManifest), { recursive: true });
    fs.writeFileSync(oldScript, '');
    const oldConfig = ['node=' + process.execPath, 'hostScript=' + oldScript, ''].join('\r\n');
    fs.writeFileSync(registration.launcherConfigPath(installDir), oldConfig);
    fs.writeFileSync(installManifest, 'old install');
    fs.writeFileSync(profileManifest, 'old profile');
    const result = spawnSync(process.execPath, [cli, '--install-dir', installDir, '--browser', 'firefox', '--profile-dir', profileDir], {
      encoding: 'utf8',
      env: tempHomeEnv(root, {
        ACB_TEST_PRIVATE_STATE_DIR: path.join(root, 'state'),
        ACB_TEST_FAIL_PROFILE_COMMIT: '1'
      })
    });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(JSON.parse(result.stderr).error.code, 'WRITE_FAILED');
    assert.equal(fs.readFileSync(registration.launcherConfigPath(installDir), 'utf8'), oldConfig);
    assert.equal(fs.readFileSync(installManifest, 'utf8'), 'old install');
    assert.equal(fs.readFileSync(profileManifest, 'utf8'), 'old profile');
    assert.equal(hasStageFiles([installDir, path.dirname(profileManifest)]), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a failed later stage leaves no stage files in the install or profile directory', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-stage-failure-'));
  const cli = path.resolve(__dirname, '..', 'host', 'bin', 'register-native-host.js');
  const installDir = path.join(root, 'install');
  const profileDir = path.join(root, 'profile');
  const profileHosts = path.join(profileDir, 'native-messaging-hosts');
  try {
    makeInstalledLauncher(installDir);
    fs.mkdirSync(profileHosts, { recursive: true });
    fs.writeFileSync(path.join(installDir, 'native-host-firefox.json'), 'old install');
    fs.writeFileSync(path.join(profileHosts, 'com.agent_cookie_bridge.json'), 'old profile');
    const result = spawnSync(process.execPath, [cli, '--install-dir', installDir, '--browser', 'firefox', '--profile-dir', profileDir], {
      encoding: 'utf8',
      env: tempHomeEnv(root, {
        ACB_TEST_PRIVATE_STATE_DIR: path.join(root, 'state'),
        ACB_TEST_FAIL_STAGE_BASENAME: 'com.agent_cookie_bridge.json'
      })
    });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(JSON.parse(result.stderr).error.code, 'WRITE_FAILED');
    assert.equal(hasStageFiles([installDir, profileHosts]), false);
    assert.equal(fs.readFileSync(path.join(profileHosts, 'com.agent_cookie_bridge.json'), 'utf8'), 'old profile');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Windows registrations remove replacement backups after success', () => {
  if (process.platform !== 'win32') return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-backup-cleanup-'));
  try {
    const run = runRegistrationHarness(root, 'profile');
    assert.equal(run.result.status, 0, run.result.stderr + run.trace.join('\n'));
    const directories = [run.installDir, path.join(run.workDir, 'profile', 'native-messaging-hosts')];
    for (const directory of directories) {
      assert.equal(fs.readdirSync(directory).some((name) => name.includes('.backup-') || name.includes('.stage-') || name.includes('.tmp-')), false, directory);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an earlier failure does not satisfy the registry rollback assertion', () => {
  if (process.platform !== 'win32') return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-registry-earlier-fail-'));
  const workDir = path.join(root, 'cwd');
  try {
    fs.mkdirSync(path.join(root, 'AgentCookieBridge', 'native-host-launch.cfg'), { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    const run = runRegistrationHarness(root, 'profile', true);
    assert.notEqual(run.result.status, 0);
    assert.throws(() => assertRegistryRollbackEvidence(run), /registry update attempt/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('registration CLI tests did not write manifests under the original HOME', () => {
  for (const snapshot of originalManifestSnapshot) {
    const exists = fs.existsSync(snapshot.file);
    assert.equal(exists, snapshot.exists, snapshot.file);
    if (exists) assert.equal(fs.readFileSync(snapshot.file, 'utf8'), snapshot.text, snapshot.file);
  }
});
