param(
  [int]$TimeoutMs = 10000,
  [switch]$CommandMode
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

function IsPathFullyQualified {
  param(
    [string]$Path
  )
  if ([string]::IsNullOrWhiteSpace($Path)) { return $false }
  if ($Path -match '^[A-Za-z]:[\\/]') { return $true }
  if ($Path.StartsWith('\\')) { return $true }
  return $false
}

function Get-LauncherHash {
  param(
    [string]$Path
  )
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $stream = [System.IO.File]::OpenRead($Path)
  try {
    $digest = $sha.ComputeHash($stream)
  } finally {
    $stream.Dispose()
    $sha.Dispose()
  }
  return [System.BitConverter]::ToString($digest).Replace('-', '').ToLowerInvariant()
}

function Write-Result {
  param(
    [object]$Payload
  )
  $json = $Payload | ConvertTo-Json -Depth 8 -Compress
  Write-Output ('RESULT ' + $json)
}

function Write-Failure {
  param(
    [string]$Code,
    [string]$Message
  )
  Write-Result @{ ok = $false; error = @{ code = $Code; message = $Message } }
}

function Fail-Command {
  param(
    [string]$Code,
    [string]$Message
  )
  $failure = [System.Exception]::new($Message)
  $failure.Data['code'] = $Code
  throw $failure
}

function Get-PrivateStateDir {
  $configured = [string]$env:ACB_TEST_PRIVATE_STATE_DIR
  if ($configured) {
    $directory = $configured
  } else {
    $userRoot = [string]$env:USERPROFILE
    if (-not $userRoot) { $userRoot = [string]$env:HOME }
    $directory = Join-Path $userRoot '.local\state\agent-cookie-bridge'
  }
  if (Test-Path -LiteralPath $directory) {
    $item = Get-Item -LiteralPath $directory -Force
    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
      Fail-Command -Code 'REGISTRATION_LOCKED' -Message ('private state directory is a link: ' + $directory)
    }
    if (-not $item.PSIsContainer) {
      Fail-Command -Code 'REGISTRATION_LOCKED' -Message ('private state directory is not a directory: ' + $directory)
    }
  } else {
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
  }
  return (Resolve-Path -LiteralPath $directory).Path
}

function Get-IdentityDigest {
  param(
    [string]$Identity
  )
  $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($sid + '|' + $Identity)
  $digest = [System.Security.Cryptography.SHA256]::Create().ComputeHash($bytes)
  return ([System.BitConverter]::ToString($digest).Replace('-', '').ToLowerInvariant()).Substring(0, 16)
}

function Get-BrowserIdentity {
  param(
    [object]$Command
  )
  $directory = [string]$Command.browserManifestDir
  $name = [string]$Command.browserManifestName
  if (-not $name) { $name = 'com.agent_cookie_bridge.json' }
  if ($directory) {
    return 'manifest|' + [System.IO.Path]::GetFullPath((Join-Path $directory $name))
  }
  return 'browser|' + [string]$Command.browser
}

function Get-TransactionPath {
  param(
    [object]$Command
  )
  $locks = Join-Path (Get-PrivateStateDir) 'locks'
  if (-not (Test-Path -LiteralPath $locks)) { New-Item -ItemType Directory -Path $locks -Force | Out-Null }
  return Join-Path $locks ('tx-' + (Get-IdentityDigest -Identity (Get-BrowserIdentity -Command $Command)) + '.json')
}

function Get-SharedLockPath {
  param(
    [object]$Command
  )
  $locks = Join-Path (Get-PrivateStateDir) 'locks'
  if (-not (Test-Path -LiteralPath $locks)) { New-Item -ItemType Directory -Path $locks -Force | Out-Null }
  return Join-Path $locks ('shared-' + (Get-IdentityDigest -Identity (Get-BrowserIdentity -Command $Command)) + '.lock')
}

function Get-ProfileLockPath {
  param(
    [string]$ProfileDir
  )
  $locks = Join-Path (Get-PrivateStateDir) 'locks'
  if (-not (Test-Path -LiteralPath $locks)) { New-Item -ItemType Directory -Path $locks -Force | Out-Null }
  $absolute = [System.IO.Path]::GetFullPath($ProfileDir)
  return Join-Path $locks ('profile-' + (Get-IdentityDigest -Identity ('profile|' + $absolute)) + '.lock')
}

function Test-PrivatePrincipal {
  param(
    [string]$Path
  )
  $override = [string]$env:ACB_TEST_EXPECTED_LOCK_PRINCIPAL
  if ($override) { return $override }
  return [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
}

function Open-PrivateLock {
  param(
    [string]$Path,
    [int]$TimeoutMs
  )
  if (Test-Path -LiteralPath $Path) {
    $item = Get-Item -LiteralPath $Path -Force
    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
      Fail-Command -Code 'REGISTRATION_LOCKED' -Message ('lock path is a link: ' + $Path)
    }
    $principal = $item.GetAccessControl().Owner
    if ($principal -ne (Test-PrivatePrincipal -Path $Path)) {
      Fail-Command -Code 'REGISTRATION_LOCKED' -Message ('lock file principal does not match the current user: ' + $Path)
    }
  }
  $deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
  while ($true) {
    try {
      return [System.IO.File]::Open($Path, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
    } catch [System.IO.IOException] {
      if ([DateTime]::UtcNow -ge $deadline) { return $null }
      Start-Sleep -Milliseconds 50
    }
  }
}

function New-StagedFile {
  param(
    [string]$Path,
    [string]$Text
  )
  $directory = Split-Path -Parent $Path
  if ($directory -and -not (Test-Path -LiteralPath $directory)) {
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
  }
  $temp = $Path + '.stage-' + [Guid]::NewGuid().ToString('N')
  [System.IO.File]::WriteAllText($temp, $Text, (New-Object System.Text.UTF8Encoding($false)))
  return $temp
}

function Read-TextOrNull {
  param(
    [string]$Path
  )
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
  return [System.IO.File]::ReadAllText($Path)
}

function Write-FileAtomic {
  param(
    [string]$Path,
    [string]$Text
  )
  if (Test-Path -LiteralPath $Path -PathType Container) { throw ('target path is a directory: ' + $Path) }
  $staged = New-StagedFile -Path $Path -Text $Text
  $backup = $null
  try {
    if (Test-Path -LiteralPath $Path) {
      $backup = $Path + '.backup-' + [Guid]::NewGuid().ToString('N')
      [System.IO.File]::Replace($staged, $Path, $backup)
      Remove-Item -LiteralPath $backup -Force
      $backup = $null
    } else {
      [System.IO.File]::Move($staged, $Path)
    }
  } catch {
    if ($backup -and (Test-Path -LiteralPath $backup)) {
      [System.IO.File]::Move($backup, $Path)
    }
    throw
  } finally {
    if (Test-Path -LiteralPath $staged) { Remove-Item -LiteralPath $staged -Force }
  }
}

function Write-Trace {
  param(
    [string]$Event
  )
  if ($env:ACB_TEST_TRACE_FILE) {
    Add-Content -LiteralPath $env:ACB_TEST_TRACE_FILE -Value ($Event + ' ' + $PID + ' ' + [DateTime]::UtcNow.Ticks)
  }
}

function Write-ProfileTrace {
  param(
    [string]$Event
  )
  $trace = [string]$env:ACB_TEST_PROFILE_TRACE_FILE
  if ($trace) {
    Add-Content -LiteralPath $trace -Value ($Event + ' ' + $PID + ' ' + [DateTime]::UtcNow.Ticks)
  }
}

function Sleep-FromEnv {
  param(
    [string]$Name,
    [string]$PidFileEnv
  )
  $delay = 0
  if ([int]::TryParse([string](Get-Item -Path ('Env:' + $Name) -ErrorAction SilentlyContinue).Value, [ref]$delay) -and $delay -gt 0) {
    if ($PidFileEnv) {
      $pidFile = [string](Get-Item -Path ('Env:' + $PidFileEnv) -ErrorAction SilentlyContinue).Value
      if ($pidFile) { Write-FileAtomic -Path $env:ACB_TEST_PID_FILE -Text ([string]$PID) }
    }
    Start-Sleep -Milliseconds $delay
  }
}

function Recover-Transaction {
  param(
    [string]$Path
  )
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return }
  try {
    $record = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
  } catch {
    Fail-Command -Code 'WRITE_FAILED' -Message ('unreadable registration transaction: ' + $_.Exception.Message)
  }
  $entries = @($record.entries)
  $originals = @($record.originals)
  if ($entries.Count -ne $originals.Count) {
    Fail-Command -Code 'WRITE_FAILED' -Message ('incomplete registration transaction: ' + $Path)
  }
  if ($entries.Count -eq 0) {
    Remove-Item -LiteralPath $Path -Force
    return
  }
  $complete = $true
  foreach ($entry in $entries) {
    if ((Read-TextOrNull -Path ([string]$entry.path)) -ne [string]$entry.text) { $complete = $false; break }
  }
  if ($complete) {
    Remove-Item -LiteralPath $Path -Force
    return
  }
  for ($index = $entries.Count - 1; $index -ge 0; $index -= 1) {
    $target = [string]$entries[$index].path
    $original = $originals[$index]
    if ($null -eq $original) {
      if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Force }
    } else {
      Write-FileAtomic -Path $target -Text ([string]$original)
    }
  }
  foreach ($stage in @($record.stages)) { if ($stage -and (Test-Path -LiteralPath $stage)) { Remove-Item -LiteralPath $stage -Force } }
  foreach ($backup in @($record.backups)) { if ($backup -and (Test-Path -LiteralPath $backup)) { Remove-Item -LiteralPath $backup -Force } }
  Remove-Item -LiteralPath $Path -Force
}

function Write-ManifestPair {
  param(
    [string[]]$Paths,
    [string]$Text,
    [object]$Sidecar,
    [string]$Transaction,
    [string]$FailurePath
  )
  $entries = @()
  if ($Sidecar) { $entries += $Sidecar }
  foreach ($path in $Paths) { $entries += @{ path = $path; text = $Text } }
  $stages = @()
  $backups = @()
  $originals = @()
  $committed = @()
  $between = 0
  $failingStage = [string]$env:ACB_TEST_FAIL_STAGE_BASENAME
  try {
    $before = 0
    if ([int]::TryParse([string]$env:ACB_TEST_DELAY_BEFORE_COMMITS_MS, [ref]$before) -and $before -gt 0) {
      if ($env:ACB_TEST_PID_FILE_BEFORE_COMMITS) { Write-FileAtomic -Path $env:ACB_TEST_PID_FILE_BEFORE_COMMITS -Text ([string]$PID) }
      Start-Sleep -Milliseconds $before
    }
    foreach ($entry in $entries) {
      $target = [string]$entry.path
      if ($failingStage -and ([System.IO.Path]::GetFileName($target) -eq $failingStage)) {
        Fail-Command -Code 'WRITE_FAILED' -Message ('staging failed for ' + $target)
      }
      if (Test-Path -LiteralPath $target -PathType Container) { Fail-Command -Code 'WRITE_FAILED' -Message ('manifest path is a directory: ' + $target) }
      $stages += New-StagedFile -Path $target -Text ([string]$entry.text)
      $originals += @(Read-TextOrNull -Path $target)
    }
    if ($Transaction) {
      $record = @{
        entries = @($entries | ForEach-Object { @{ path = [string]$_.path; text = [string]$_.text } })
        originals = @($originals)
        stages = @($stages)
        backups = @($backups)
      }
      Write-FileAtomic -Path $Transaction -Text ($record | ConvertTo-Json -Depth 6 -Compress)
    }
    Sleep-FromEnv -Name 'ACB_TEST_PROFILE_DELAY_MS'
    Write-Trace -Event 'start'
    for ($index = 0; $index -lt $entries.Count; $index += 1) {
      $target = [string]$entries[$index].path
      $backup = $null
      if (Test-Path -LiteralPath $target) {
        $backup = $target + '.backup-' + [Guid]::NewGuid().ToString('N')
        [System.IO.File]::Replace($stages[$index], $target, $backup)
        Remove-Item -LiteralPath $backup -Force
        $backup = $null
      } else {
        [System.IO.File]::Move($stages[$index], $target)
      }
      $backups += $backup
      $committed += $index
      $firstManifest = if ($Sidecar) { 1 } else { 0 }
      if ($index -eq $firstManifest -and $entries.Count -gt ($index + 1) -and [int]::TryParse([string]$env:ACB_TEST_DELAY_BETWEEN_COMMITS_MS, [ref]$between) -and $between -gt 0) {
        if ($env:ACB_TEST_PID_FILE_BETWEEN_COMMITS) { Write-FileAtomic -Path $env:ACB_TEST_PID_FILE_BETWEEN_COMMITS -Text ([string]$PID) }
        Start-Sleep -Milliseconds $between
      }
      if ($FailurePath -and $target -eq $FailurePath -and $env:ACB_TEST_FAIL_PROFILE_COMMIT -eq '1') {
        throw 'profile manifest commit failed'
      }
    }
    Sleep-FromEnv -Name 'ACB_TEST_WRITE_DELAY_MS'
    Write-Trace -Event 'end'
  } catch {
    for ($index = $committed.Count - 1; $index -ge 0; $index -= 1) {
      $position = [int]$committed[$index]
      $target = [string]$entries[$position].path
      $original = $originals[$position]
      if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Force }
      if ($null -ne $original) { Write-FileAtomic -Path $target -Text ([string]$original) }
    }
    if ($committed.Count -gt 0) { Write-ProfileTrace -Event 'rollback' }
    throw
  } finally {
    foreach ($stage in $stages) { if ($stage -and (Test-Path -LiteralPath $stage)) { Remove-Item -LiteralPath $stage -Force } }
    foreach ($backup in $backups) { if ($backup -and (Test-Path -LiteralPath $backup)) { Remove-Item -LiteralPath $backup -Force } }
    if ($Transaction -and (Test-Path -LiteralPath $Transaction)) { Remove-Item -LiteralPath $Transaction -Force }
  }
}

function Prepare-Launcher {
  param(
    [object]$Command
  )
  $hostPath = [string]$Command.hostPath
  if (-not (IsPathFullyQualified -Path $hostPath)) {
    Fail-Command -Code 'LAUNCHER_NOT_INSTALLED' -Message ('Launcher path must be absolute: ' + $hostPath)
  }
  $expected = [string]$Command.expectedLauncherDigest
  $template = [string]$Command.launcherTemplate
  if ($template -and -not (Test-Path -LiteralPath $hostPath)) {
    $directory = Split-Path -Parent $hostPath
    if (-not (Test-Path -LiteralPath $directory)) { New-Item -ItemType Directory -Path $directory -Force | Out-Null }
    $staged = $hostPath + '.stage-' + [Guid]::NewGuid().ToString('N')
    Copy-Item -LiteralPath $template -Destination $staged -Force
    [System.IO.File]::Move($staged, $hostPath)
  }
  if (-not (Test-Path -LiteralPath $hostPath -PathType Leaf)) {
    Fail-Command -Code 'LAUNCHER_NOT_INSTALLED' -Message ('Launcher is not published: ' + $hostPath)
  }
  if ((Get-LauncherHash -Path $hostPath) -ne $expected) {
    Fail-Command -Code 'LAUNCHER_NOT_INSTALLED' -Message ('Launcher hash mismatch: ' + $hostPath)
  }
  return $hostPath
}

function Prepare-Sidecar {
  param(
    [string]$HostPath,
    [object]$Command
  )
  $sidecar = Join-Path (Split-Path -Parent $HostPath) 'native-host-launch.cfg'
  $nodePath = [string]$Command.nodePath
  $hostScript = [string]$Command.hostScriptPath
  $desired = $null
  if ($nodePath -and $hostScript) {
    if (-not (IsPathFullyQualified -Path $nodePath) -or -not (Test-Path -LiteralPath $nodePath -PathType Leaf)) {
      Fail-Command -Code 'LAUNCHER_NOT_INSTALLED' -Message ('Node is not an existing file: ' + $nodePath)
    }
    if (-not (IsPathFullyQualified -Path $hostScript) -or -not (Test-Path -LiteralPath $hostScript -PathType Leaf)) {
      Fail-Command -Code 'LAUNCHER_NOT_INSTALLED' -Message ('Host script is not an existing file: ' + $hostScript)
    }
    $desired = 'node=' + $nodePath + [Environment]::NewLine + 'hostScript=' + $hostScript + [Environment]::NewLine
  }
  if (-not (Test-Path -LiteralPath $sidecar -PathType Leaf)) {
    if (-not $desired) {
      Fail-Command -Code 'LAUNCHER_NOT_INSTALLED' -Message ('Launcher config is not published: ' + $sidecar)
    }
    return @{ path = $sidecar; text = $desired }
  }
  if (-not $desired) {
    $configNode = ''
    $configScript = ''
    foreach ($line in [System.IO.File]::ReadAllLines($sidecar)) {
      if ($line.StartsWith('node=')) { $configNode = $line.Substring('node='.Length) }
      if ($line.StartsWith('hostScript=')) { $configScript = $line.Substring('hostScript='.Length) }
    }
    if (-not (IsPathFullyQualified -Path $configNode) -or -not (Test-Path -LiteralPath $configNode -PathType Leaf)) {
      Fail-Command -Code 'LAUNCHER_NOT_INSTALLED' -Message ('Configured node path is not an existing absolute file: ' + $configNode)
    }
    if (-not (IsPathFullyQualified -Path $configScript) -or -not (Test-Path -LiteralPath $configScript -PathType Leaf)) {
      Fail-Command -Code 'LAUNCHER_NOT_INSTALLED' -Message ('Configured host script path is not an existing absolute file: ' + $configScript)
    }
    return $null
  }
  return @{ path = $sidecar; text = $desired }
}

function Invoke-RegistrationCommand {
  param(
    [object]$Command
  )
  $lockStreams = @()
  try {
    $operation = [string]$Command.operation
    if ($operation -ne 'install-manifest' -and $operation -ne 'register') {
      Fail-Command -Code 'LOCK_HOLDER_FAILED' -Message ('unsupported registration operation: ' + $operation)
    }
    $browser = [string]$Command.browser
    $installDir = [string]$Command.installDir
    $manifestName = if ($browser -eq 'chrome') { 'native-host-chrome.json' } else { 'native-host-firefox.json' }
    $installManifest = Join-Path $installDir $manifestName
    $manifestText = $Command.manifest | ConvertTo-Json -Depth 6
    $paths = @($installManifest)
    $data = @{ manifestPath = $installManifest }
    $profileManifest = ''
    $browserManifest = ''
    $browserDir = [string]$Command.browserManifestDir
    if ($browserDir) {
      $browserName = [string]$Command.browserManifestName
      if (-not $browserName) { $browserName = 'com.agent_cookie_bridge.json' }
      $browserManifest = Join-Path $browserDir $browserName
    }

    $sharedLock = Open-PrivateLock -Path (Get-SharedLockPath -Command $Command) -TimeoutMs $TimeoutMs
    if ($null -eq $sharedLock) {
      Fail-Command -Code 'REGISTRATION_LOCKED' -Message 'another registration is still writing this browser'
    }
    $lockStreams += $sharedLock

    if ($operation -eq 'register' -and $browser -eq 'firefox') {
      $profileDir = [string]$Command.profileDir
      if ([string]::IsNullOrWhiteSpace($profileDir)) {
        Fail-Command -Code 'WRITE_FAILED' -Message 'Firefox registration needs a profile directory'
      }
      if (-not (IsPathFullyQualified -Path $profileDir)) {
        Fail-Command -Code 'WRITE_FAILED' -Message ('Firefox profile directory must be absolute: ' + $profileDir)
      }
      $profileLock = Open-PrivateLock -Path (Get-ProfileLockPath -ProfileDir $profileDir) -TimeoutMs $TimeoutMs
      if ($null -eq $profileLock) {
        Fail-Command -Code 'REGISTRATION_LOCKED' -Message 'another Firefox registration is still writing this profile'
      }
      $lockStreams += $profileLock
      $profileManifest = Join-Path (Join-Path $profileDir 'native-messaging-hosts') 'com.agent_cookie_bridge.json'
      $paths += $profileManifest
      $data['installManifestPath'] = $installManifest
      $data['manifestPath'] = $profileManifest
    }
    if ($operation -eq 'register' -and $browserManifest) {
      $paths += $browserManifest
      $data['browserManifestPath'] = $browserManifest
    }

    $transaction = Get-TransactionPath -Command $Command
    Recover-Transaction -Path $transaction
    $hostPath = Prepare-Launcher -Command $Command
    $sidecar = Prepare-Sidecar -HostPath $hostPath -Command $Command

    Sleep-FromEnv -Name 'ACB_TEST_DELAY_MS' -PidFileEnv 'ACB_TEST_PID_FILE'
    if ($profileManifest) {
      $profileTrace = [string]$env:ACB_TEST_PROFILE_TRACE_FILE
      if ($profileTrace) { Write-ProfileTrace -Event 'start' }
      try {
        Write-ManifestPair -Paths $paths -Text $manifestText -Sidecar $sidecar -Transaction $transaction -FailurePath $profileManifest
      } finally {
        if ($profileTrace) { Write-ProfileTrace -Event 'end' }
      }
    } else {
      Write-ManifestPair -Paths $paths -Text $manifestText -Sidecar $sidecar -Transaction $transaction -FailurePath ''
    }
    return @{ ok = $true; data = $data }
  } catch {
    $code = [string]$_.Exception.Data['code']
    if (-not $code) { $code = 'WRITE_FAILED' }
    return @{ ok = $false; error = @{ code = $code; message = $_.Exception.Message } }
  } finally {
    foreach ($stream in $lockStreams) { if ($stream) { $stream.Dispose() } }
  }
}

$acquired = $false
try {
  $userSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $mutexName = 'Global\AgentCookieBridge-NativeHost-Registration-' + $userSid
  $mutex = New-Object System.Threading.Mutex($false, $mutexName)
  try {
    try {
      $waitResult = $mutex.WaitOne($TimeoutMs)
      if (-not $waitResult) {
        Write-Output 'TIMEOUT'
        exit 2
      }
      $acquired = $true
    } catch [System.Threading.AbandonedMutexException] {
      $acquired = $true
    }

    [Console]::Out.WriteLine('READY')
    [Console]::Out.Flush()
    if (-not $CommandMode) {
      [Console]::In.ReadToEnd() | Out-Null
      exit 0
    }

    $commandReader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), (New-Object System.Text.UTF8Encoding($false)))
    $line = $commandReader.ReadLine()
    if (-not $line) {
      Write-Failure -Code 'LOCK_HOLDER_FAILED' -Message 'no registration command was received'
      exit 1
    }
    try {
      $command = $line | ConvertFrom-Json
    } catch {
      Write-Failure -Code 'LOCK_HOLDER_FAILED' -Message ('invalid registration command: ' + $_.Exception.Message)
      exit 1
    }
    $result = Invoke-RegistrationCommand -Command $command
    Write-Result $result
    exit 0
  } finally {
    if ($acquired) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
  }
} catch {
  Write-Failure -Code 'LOCK_HOLDER_FAILED' -Message $_.Exception.Message
  exit 1
}
