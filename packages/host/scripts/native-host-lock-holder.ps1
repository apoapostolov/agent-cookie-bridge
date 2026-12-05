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

function Write-FileAtomic {
  param(
    [string]$Path,
    [string]$Text
  )
  if (Test-Path -LiteralPath $Path -PathType Container) { throw ('target path is a directory: ' + $Path) }
  $staged = New-StagedFile -Path $Path -Text $Text
  try {
    if (Test-Path -LiteralPath $Path) {
      [System.IO.File]::Replace($staged, $Path, $Path + '.backup-' + [Guid]::NewGuid().ToString('N'))
    } else {
      [System.IO.File]::Move($staged, $Path)
    }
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

function Write-ManifestPair {
  param(
    [string[]]$Paths,
    [string]$Text
  )
  $stages = @()
  $backups = @()
  $committed = @()
  try {
    foreach ($path in $Paths) {
      if (Test-Path -LiteralPath $path -PathType Container) { throw ('manifest path is a directory: ' + $path) }
      $stages += New-StagedFile -Path $path -Text $Text
    }
    $between = 0
    if ([int]::TryParse([string]$env:ACB_TEST_DELAY_BEFORE_COMMITS_MS, [ref]$between) -and $between -gt 0) {
      if ($env:ACB_TEST_PID_FILE_BEFORE_COMMITS) { Write-FileAtomic -Path $env:ACB_TEST_PID_FILE_BEFORE_COMMITS -Text ([string]$PID) }
      Start-Sleep -Milliseconds $between
    }

    Write-Trace -Event 'start'
    for ($index = 0; $index -lt $Paths.Count; $index += 1) {
      $path = $Paths[$index]
      $backup = $null
      if (Test-Path -LiteralPath $path) {
        $backup = $path + '.backup-' + [Guid]::NewGuid().ToString('N')
        [System.IO.File]::Replace($stages[$index], $path, $backup)
      } else {
        [System.IO.File]::Move($stages[$index], $path)
      }
      $backups += $backup
      $committed += $path
      if ($index -eq 0 -and $env:ACB_TEST_FAIL_PROFILE_COMMIT -eq '1') {
        throw 'profile manifest commit failed'
      }
    }
    $delay = 0
    if ([int]::TryParse([string]$env:ACB_TEST_WRITE_DELAY_MS, [ref]$delay) -and $delay -gt 0) {
      Start-Sleep -Milliseconds $delay
    }
    Write-Trace -Event 'end'
  } catch {
    for ($index = $committed.Count - 1; $index -ge 0; $index -= 1) {
      $path = $committed[$index]
      if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force }
      if ($backups[$index] -and (Test-Path -LiteralPath $backups[$index])) {
        [System.IO.File]::Move($backups[$index], $path)
      }
    }
    if ($committed.Count -gt 0) { Write-ProfileTrace -Event 'rollback' }
    throw
  } finally {
    foreach ($stage in $stages) { if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Force } }
    foreach ($backup in $backups) { if ($backup -and (Test-Path -LiteralPath $backup)) { Remove-Item -LiteralPath $backup -Force } }
  }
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
  if (-not (Test-Path -LiteralPath $sidecar) -and ($nodePath -or $hostScript)) {
    if (-not $nodePath -or -not (Test-Path -LiteralPath $nodePath -PathType Leaf)) {
      Fail-Command -Code 'LAUNCHER_NOT_INSTALLED' -Message ('Node is not an existing file: ' + $nodePath)
    }
    if (-not $hostScript -or -not (Test-Path -LiteralPath $hostScript -PathType Leaf)) {
      Fail-Command -Code 'LAUNCHER_NOT_INSTALLED' -Message ('Host script is not an existing file: ' + $hostScript)
    }
    Write-FileAtomic -Path $sidecar -Text ('node=' + $nodePath + [Environment]::NewLine + 'hostScript=' + $hostScript + [Environment]::NewLine)
  }
  if (-not (Test-Path -LiteralPath $sidecar -PathType Leaf)) {
    Fail-Command -Code 'LAUNCHER_NOT_INSTALLED' -Message ('Launcher config is not published: ' + $sidecar)
  }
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
    Fail-Command -Code 'LAUNCHER_NOT_INSTALLED' -Message ('Configured host script is not an existing absolute file: ' + $configScript)
  }
  return $sidecar
}

function Invoke-RegistrationCommand {
  param(
    [object]$Command
  )
  try {
    $hostPath = Prepare-Launcher -Command $Command
    Prepare-Sidecar -HostPath $hostPath -Command $Command | Out-Null

    $delay = 0
    if ([int]::TryParse([string]$env:ACB_TEST_DELAY_MS, [ref]$delay) -and $delay -gt 0) {
      if ($env:ACB_TEST_PID_FILE) { Write-FileAtomic -Path $env:ACB_TEST_PID_FILE -Text ([string]$PID) }
      Start-Sleep -Milliseconds $delay
    }

    $operation = [string]$Command.operation
    if ($operation -ne 'install-manifest' -and $operation -ne 'register') {
      Fail-Command -Code 'LOCK_HOLDER_FAILED' -Message ('unsupported registration operation: ' + $operation)
    }
    $browser = [string]$Command.browser
    $installDir = [string]$Command.installDir
    $manifestName = if ($browser -eq 'chrome') { 'native-host-chrome.json' } else { 'native-host-firefox.json' }
    $installManifest = Join-Path $installDir $manifestName
    $manifestText = $Command.manifest | ConvertTo-Json -Depth 6
    $data = @{ manifestPath = $installManifest }

    if ($operation -eq 'register' -and $browser -eq 'firefox') {
      $profileDir = [string]$Command.profileDir
      if ([string]::IsNullOrWhiteSpace($profileDir)) {
        Fail-Command -Code 'WRITE_FAILED' -Message 'Firefox registration needs a profile directory'
      }
      if (-not (IsPathFullyQualified -Path $profileDir)) {
        Fail-Command -Code 'WRITE_FAILED' -Message ('Firefox profile directory must be absolute: ' + $profileDir)
      }
      $profileManifest = Join-Path (Join-Path $profileDir 'native-messaging-hosts') 'com.agent_cookie_bridge.json'
      $profileTrace = [string]$env:ACB_TEST_PROFILE_TRACE_FILE
      if ($profileTrace) {
        Write-ProfileTrace -Event 'start'
        $profileDelay = 0
        if ([int]::TryParse([string]$env:ACB_TEST_PROFILE_DELAY_MS, [ref]$profileDelay) -and $profileDelay -gt 0) {
          Start-Sleep -Milliseconds $profileDelay
        }
      }
      try {
        Write-ManifestPair -Paths @($installManifest, $profileManifest) -Text $manifestText
      } finally {
        if ($profileTrace) { Write-ProfileTrace -Event 'end' }
      }
      $data['installManifestPath'] = $installManifest
      $data['manifestPath'] = $profileManifest
    } else {
      Write-ManifestPair -Paths @($installManifest) -Text $manifestText
    }
    return @{ ok = $true; data = $data }
  } catch {
    $code = [string]$_.Exception.Data['code']
    if (-not $code) { $code = 'WRITE_FAILED' }
    return @{ ok = $false; error = @{ code = $code; message = $_.Exception.Message } }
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
