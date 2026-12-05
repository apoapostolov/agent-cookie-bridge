param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('chrome', 'firefox')]
  [string]$Browser,
  [string]$ExtensionId,
  [string]$ProfileDir,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

function Resolve-AbsolutePath {
  param(
    [string]$Path
  )
  if ([string]::IsNullOrWhiteSpace($Path)) { throw 'A filesystem path is required' }
  $providerPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path)
  return [System.IO.Path]::GetFullPath($providerPath)
}

function Get-NodePath {
  return Resolve-AbsolutePath -Path (Get-Command node -ErrorAction Stop).Source
}

function Get-HostScriptPath {
  return Resolve-AbsolutePath -Path (Join-Path $projectDir 'packages\host\bin\native-host.js')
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
  return [System.BitConverter]::ToString($digest).Replace('-', '').Substring(0, 12).ToLowerInvariant()
}

$name = 'com.agent_cookie_bridge'
$projectDir = Resolve-AbsolutePath -Path (Join-Path $PSScriptRoot '..\..\..')
$installDir = Resolve-AbsolutePath -Path (Join-Path $env:LOCALAPPDATA 'AgentCookieBridge')
$launcherSource = Resolve-AbsolutePath -Path (Join-Path $PSScriptRoot 'native-host-launch.rs')
$launcherTemplate = Resolve-AbsolutePath -Path (Join-Path $projectDir 'packages\host\bin\native-host-v1.exe')
$launcherHash = (Get-LauncherHash -Path $launcherTemplate)
$launcherName = 'native-host-v1-' + $launcherHash + '.exe'
$exePath = Join-Path $installDir $launcherName
$sidecarPath = Join-Path $installDir 'native-host-launch.cfg'
$lockPath = Join-Path $installDir '.registration.lock'
$chromeManifestPath = Join-Path $installDir 'native-host-chrome.json'
$firefoxManifestPath = Join-Path $installDir 'native-host-firefox.json'
$chromeKey = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\' + $name
$firefoxKey = 'HKCU:\Software\Mozilla\NativeMessagingHosts\' + $name
$manifestFileName = if ($Browser -eq 'chrome') { 'native-host-chrome.json' } else { 'native-host-firefox.json' }
$manifestPath = Join-Path $installDir $manifestFileName
$manifest = @{
  name = $name
  description = 'Agent Cookie Bridge native messaging host'
  path = $exePath
  type = 'stdio'
}

$resolvedProfileDir = $null
if ($Browser -eq 'chrome') {
  if (-not $ExtensionId) { throw 'Chrome registration needs -ExtensionId' }
  $manifest.allowed_origins = @('chrome-extension://' + $ExtensionId + '/')
} else {
  if (-not $ProfileDir) { throw 'Firefox registration needs -ProfileDir' }
  $resolvedProfileDir = Resolve-AbsolutePath -Path $ProfileDir
  $manifest.allowed_extensions = @('bridge@agent-cookie-bridge.local')
}
$manifestText = $manifest | ConvertTo-Json -Depth 4

function New-StagedFile {
  param(
    [string]$Path,
    [string]$Text
  )
  $directory = Split-Path -Parent $Path
  if ($directory -and -not (Test-Path -LiteralPath $directory)) {
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
  }
  $temp = Join-Path $directory ('.' + [System.IO.Path]::GetFileName($Path) + '.tmp-' + [Guid]::NewGuid().ToString('N'))
  [System.IO.File]::WriteAllText($temp, $Text, (New-Object System.Text.UTF8Encoding($false)))
  return $temp
}

function Commit-StagedFile {
  param(
    [string]$Path,
    [string]$StagedPath
  )
  if (Test-Path -LiteralPath $Path) {
    [System.IO.File]::Replace($StagedPath, $Path, $null)
  } else {
    [System.IO.File]::Move($StagedPath, $Path)
  }
}

function Remove-StagedFile {
  param(
    [string]$Path
  )
  if ($Path -and (Test-Path -LiteralPath $Path)) { Remove-Item -LiteralPath $Path -Force }
}

function Write-FileAtomic {
  param(
    [string]$Path,
    [string]$Text
  )
  $staged = New-StagedFile -Path $Path -Text $Text
  try {
    Commit-StagedFile -Path $Path -StagedPath $staged
  } finally {
    Remove-StagedFile -Path $staged
  }
}

function Publish-Launcher {
  param(
    [string]$Source,
    [string]$Destination
  )
  if (Test-Path -LiteralPath $Destination) { return }
  $temp = $Destination + '.tmp-' + [Guid]::NewGuid().ToString('N')
  try {
    Copy-Item -LiteralPath $Source -Destination $temp -Force
    [System.IO.File]::Move($temp, $Destination)
  } catch [System.IO.IOException] {
    if (-not (Test-Path -LiteralPath $Destination)) { throw }
  } finally {
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Force }
  }
}

function Get-ProcessStartMs {
  param(
    [int]$ProcessId
  )
  try {
    $process = Get-Process -Id $ProcessId -ErrorAction Stop
    return [DateTimeOffset]::new($process.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()
  } catch {
    return $null
  }
}

function Get-LockInfo {
  param(
    [string]$Path
  )
  if (-not (Test-Path -LiteralPath $Path)) { return $null }
  try {
    $lines = [System.IO.File]::ReadAllLines($Path)
  } catch {
    return $null
  }
  $values = @{}
  foreach ($line in $lines) {
    $separator = $line.IndexOf('=')
    if ($separator -gt 0) { $values[$line.Substring(0, $separator)] = $line.Substring($separator + 1) }
  }
  [int]$lockPid = 0
  [long]$started = 0
  if (-not $values.ContainsKey('pid') -or -not $values.ContainsKey('started') -or -not $values.ContainsKey('owner')) { return $null }
  if (-not [int]::TryParse($values['pid'], [ref]$lockPid)) { return $null }
  if (-not [long]::TryParse($values['started'], [ref]$started)) { return $null }
  return [pscustomobject]@{ Pid = $lockPid; Started = $started; Owner = $values['owner'] }
}

function Test-LiveLockOwner {
  param(
    [object]$Info
  )
  $actual = Get-ProcessStartMs -ProcessId $Info.Pid
  if ($null -eq $actual) { return $false }
  return $actual -eq $Info.Started
}

function Remove-StaleLock {
  param(
    [string]$Path
  )
  $info = Get-LockInfo -Path $Path
  if (-not $info -or (Test-LiveLockOwner -Info $info)) { return $false }
  $current = Get-LockInfo -Path $Path
  if (-not $current -or $current.Owner -ne $info.Owner -or $current.Pid -ne $info.Pid -or $current.Started -ne $info.Started) { return $false }
  try {
    Remove-Item -LiteralPath $Path -Force
    return $true
  } catch {
    return $false
  }
}

function Acquire-InstallLock {
  param(
    [string]$Path,
    [int]$TimeoutMs = 10000
  )
  $deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
  while ([DateTime]::UtcNow -lt $deadline) {
    try {
      $stream = [System.IO.FileStream]::new($Path, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
      $owner = [Guid]::NewGuid().ToString('N')
      $started = Get-ProcessStartMs -ProcessId $PID
      if ($null -eq $started) {
        $stream.Dispose()
        Remove-Item -LiteralPath $Path -Force
        throw 'cannot determine the registration process start time'
      }
      $text = 'pid=' + $PID + [Environment]::NewLine + 'started=' + $started + [Environment]::NewLine + 'owner=' + $owner + [Environment]::NewLine
      $bytes = [System.Text.Encoding]::UTF8.GetBytes($text)
      $stream.Write($bytes, 0, $bytes.Length)
      $stream.Flush()
      return [pscustomobject]@{ Stream = $stream; Owner = $owner }
    } catch [System.IO.IOException] {
      Remove-StaleLock -Path $Path | Out-Null
      Start-Sleep -Milliseconds 50
    }
  }
  throw 'another native host registration is still writing the install directory'
}

function Release-InstallLock {
  param(
    [object]$Lock,
    [string]$Path
  )
  if (-not $Lock) { return }
  if ($Lock.Stream) { $Lock.Stream.Dispose() }
  $info = Get-LockInfo -Path $Path
  if ($info -and $info.Owner -eq $Lock.Owner) { Remove-Item -LiteralPath $Path -Force }
}

if ($DryRun) {
  $nodePath = Get-NodePath
  $hostScript = Get-HostScriptPath
  Write-Output ('native host exe: ' + $exePath)
  Write-Output ('launcher source: ' + $launcherSource)
  Write-Output ('launcher binary: ' + $launcherTemplate)
  Write-Output ('launcher config: ' + $sidecarPath)
  Write-Output ('chrome manifest: ' + $chromeManifestPath)
  Write-Output ('firefox manifest: ' + $firefoxManifestPath)
  Write-Output ('chrome registry: ' + $chromeKey)
  Write-Output ('firefox registry: ' + $firefoxKey)
  Write-Output ('node: ' + $nodePath)
  Write-Output ('host script: ' + $hostScript)
  if ($resolvedProfileDir) { Write-Output ('profile dir: ' + $resolvedProfileDir) }
  Write-Output $manifestText
  exit 0
}

$userSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$mutexName = 'Global\AgentCookieBridge-NativeHost-Registration-' + $userSid
$mutex = New-Object System.Threading.Mutex($false, $mutexName)
$acquired = $false
try {
  try {
    $waitResult = $mutex.WaitOne(10000)
    if (-not $waitResult) { throw 'another native host registration is still running' }
    $acquired = $true
  } catch [System.Threading.AbandonedMutexException] {
    $acquired = $true
  }

  $nodePath = Get-NodePath
  $hostScript = Get-HostScriptPath
  $configText = 'node=' + $nodePath + [Environment]::NewLine + 'hostScript=' + $hostScript + [Environment]::NewLine
  $hadSidecar = Test-Path -LiteralPath $sidecarPath
  $stagedConfig = $null
  $configCommitted = $false
  $installLock = $null
  try {
    New-Item -ItemType Directory -Path $installDir -Force | Out-Null
    $installLock = Acquire-InstallLock -Path $lockPath
    if (Test-Path -LiteralPath $exePath) {
      $installedHash = Get-LauncherHash -Path $exePath
      if ($installedHash -ne $launcherHash) { throw ('installed launcher hash mismatch: ' + $exePath) }
    } else {
      Publish-Launcher -Source $launcherTemplate -Destination $exePath
    }

    $stagedConfig = New-StagedFile -Path $sidecarPath -Text $configText
    if (-not $hadSidecar) {
      Commit-StagedFile -Path $sidecarPath -StagedPath $stagedConfig
      $configCommitted = $true
    }
    Write-FileAtomic -Path $manifestPath -Text $manifestText

    if ($Browser -eq 'chrome') {
      New-Item -Path $chromeKey -Force | Out-Null
      Set-ItemProperty -Path $chromeKey -Name '(Default)' -Value $manifestPath
      Write-Output ('registered Chrome native host: ' + $chromeKey)
    } else {
      New-Item -Path $firefoxKey -Force | Out-Null
      Set-ItemProperty -Path $firefoxKey -Name '(Default)' -Value $manifestPath
      Write-Output ('registered Firefox registry key: ' + $firefoxKey)
      $targetDir = Join-Path $resolvedProfileDir 'native-messaging-hosts'
      New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
      Write-FileAtomic -Path (Join-Path $targetDir ($name + '.json')) -Text $manifestText
      Write-Output ('registered Firefox native host: ' + (Join-Path $targetDir ($name + '.json')))
    }

    if (-not $configCommitted) {
      Commit-StagedFile -Path $sidecarPath -StagedPath $stagedConfig
      $configCommitted = $true
    }
    Write-Output ('registered launcher config: ' + $sidecarPath)
  } finally {
    Release-InstallLock -Lock $installLock -Path $lockPath
    Remove-StagedFile -Path $stagedConfig
  }
} finally {
  if ($acquired) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
