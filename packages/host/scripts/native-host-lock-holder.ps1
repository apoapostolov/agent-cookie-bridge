param(
  [int]$TimeoutMs = 10000,
  [switch]$CommandMode
)

$ErrorActionPreference = 'Stop'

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

function Write-FileAtomic {
  param(
    [string]$Path,
    [string]$Text
  )
  $directory = Split-Path -Parent $Path
  if ($directory -and -not (Test-Path -LiteralPath $directory)) {
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
  }
  $temp = $Path + '.tmp-' + [Guid]::NewGuid().ToString('N')
  $backup = $Path + '.bak-' + [Guid]::NewGuid().ToString('N')
  try {
    [System.IO.File]::WriteAllText($temp, $Text, (New-Object System.Text.UTF8Encoding($false)))
    if (Test-Path -LiteralPath $Path) {
      [System.IO.File]::Replace($temp, $Path, $backup)
      if (Test-Path -LiteralPath $backup) { Remove-Item -LiteralPath $backup -Force }
    } else {
      [System.IO.File]::Move($temp, $Path)
    }
  } finally {
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Force }
    if (Test-Path -LiteralPath $backup) { Remove-Item -LiteralPath $backup -Force }
  }
}

function Fail-Command {
  param(
    [string]$Code,
    [string]$Message
  )
  $error = [System.Exception]::new($Message)
  $error.Data['code'] = $Code
  throw $error
}

function Invoke-RegistrationCommand {
  param(
    [object]$Command
  )
  try {
    $hostPath = [string]$Command.hostPath
    if (-not [System.IO.Path]::IsPathRooted($hostPath)) {
      Fail-Command -Code 'LAUNCHER_NOT_INSTALLED' -Message ('Launcher path must be absolute: ' + $hostPath)
    }
    if (-not (Test-Path -LiteralPath $hostPath)) {
      Fail-Command -Code 'LAUNCHER_NOT_INSTALLED' -Message ('Launcher is not published: ' + $hostPath)
    }
    $actual = Get-LauncherHash -Path $hostPath
    if ($actual -ne [string]$Command.expectedLauncherDigest) {
      Fail-Command -Code 'LAUNCHER_NOT_INSTALLED' -Message ('Launcher hash mismatch: ' + $hostPath)
    }

    $sidecar = Join-Path (Split-Path -Parent $hostPath) 'native-host-launch.cfg'
    if (-not (Test-Path -LiteralPath $sidecar)) {
      Fail-Command -Code 'LAUNCHER_NOT_INSTALLED' -Message ('Launcher config is not published: ' + $sidecar)
    }
    $nodePath = ''
    $hostScript = ''
    foreach ($line in [System.IO.File]::ReadAllLines($sidecar)) {
      if ($line.StartsWith('node=')) { $nodePath = $line.Substring('node='.Length) }
      if ($line.StartsWith('hostScript=')) { $hostScript = $line.Substring('hostScript='.Length) }
    }
    if (-not [System.IO.Path]::IsPathRooted($nodePath) -or -not (Test-Path -LiteralPath $nodePath)) {
      Fail-Command -Code 'LAUNCHER_NOT_INSTALLED' -Message ('Configured node path is not an existing absolute file: ' + $nodePath)
    }
    if (-not [System.IO.Path]::IsPathRooted($hostScript) -or -not (Test-Path -LiteralPath $hostScript)) {
      Fail-Command -Code 'LAUNCHER_NOT_INSTALLED' -Message ('Configured host script is not an existing absolute file: ' + $hostScript)
    }

    $delay = 0
    if ([int]::TryParse([string]$env:ACB_TEST_DELAY_MS, [ref]$delay) -and $delay -gt 0) {
      if ($env:ACB_TEST_PID_FILE) { [System.IO.File]::WriteAllText($env:ACB_TEST_PID_FILE, [string]$PID) }
      Start-Sleep -Milliseconds $delay
    }

    $browser = [string]$Command.browser
    $installDir = [string]$Command.installDir
    $manifestName = if ($browser -eq 'chrome') { 'native-host-chrome.json' } else { 'native-host-firefox.json' }
    $installManifest = Join-Path $installDir $manifestName
    $manifestText = $Command.manifest | ConvertTo-Json -Depth 6
    Write-FileAtomic -Path $installManifest -Text $manifestText

    $betweenWritesDelay = 0
    if ([int]::TryParse([string]$env:ACB_TEST_DELAY_BETWEEN_WRITES_MS, [ref]$betweenWritesDelay) -and $betweenWritesDelay -gt 0) {
      if ($env:ACB_TEST_PID_FILE_BETWEEN_WRITES) { [System.IO.File]::WriteAllText($env:ACB_TEST_PID_FILE_BETWEEN_WRITES, [string]$PID) }
      Start-Sleep -Milliseconds $betweenWritesDelay
    }

    $data = @{ manifestPath = $installManifest }
    if ($browser -eq 'firefox') {
      $profileDir = [string]$Command.profileDir
      if ([string]::IsNullOrWhiteSpace($profileDir)) {
        Fail-Command -Code 'WRITE_FAILED' -Message 'Firefox registration needs a profile directory'
      }
      $profileManifest = Join-Path (Join-Path $profileDir 'native-messaging-hosts') 'com.agent_cookie_bridge.json'
      Write-FileAtomic -Path $profileManifest -Text $manifestText
      $data['installManifestPath'] = $installManifest
      $data['manifestPath'] = $profileManifest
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

    $line = [Console]::In.ReadLine()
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
