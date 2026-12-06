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
    $backup = $Path + '.backup-' + [Guid]::NewGuid().ToString('N')
    try {
      [System.IO.File]::Replace($StagedPath, $Path, $backup)
    } catch {
      if (Test-Path -LiteralPath $backup) { [System.IO.File]::Move($backup, $Path) }
      throw
    }
    return $backup
  }
  [System.IO.File]::Move($StagedPath, $Path)
  return $null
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
  if (Test-Path -LiteralPath $Path -PathType Container) { throw ('target path is a directory: ' + $Path) }
  $staged = New-StagedFile -Path $Path -Text $Text
  try {
    $backup = Commit-StagedFile -Path $Path -StagedPath $staged
    if ($backup) { Remove-StagedFile -Path $backup }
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
  $stagedConfig = $null
  try {
    New-Item -ItemType Directory -Path $installDir -Force | Out-Null
    if (Test-Path -LiteralPath $exePath) {
      $installedHash = Get-LauncherHash -Path $exePath
      if ($installedHash -ne $launcherHash) { throw ('installed launcher hash mismatch: ' + $exePath) }
    } else {
      Publish-Launcher -Source $launcherTemplate -Destination $exePath
    }

    $hadSidecar = Test-Path -LiteralPath $sidecarPath -PathType Leaf
    $previousSidecar = $null
    if ($hadSidecar) { $previousSidecar = [System.IO.File]::ReadAllText($sidecarPath) }
    $configCommitted = $false
    $stagedConfig = New-StagedFile -Path $sidecarPath -Text $configText
    $configBackup = Commit-StagedFile -Path $sidecarPath -StagedPath $stagedConfig
    if ($configBackup) { Remove-StagedFile -Path $configBackup }
    $configCommitted = $true

    $hadManifest = Test-Path -LiteralPath $manifestPath
    $previousManifest = $null
    if ($hadManifest) { $previousManifest = [System.IO.File]::ReadAllText($manifestPath) }
    $profileManifestPath = $null
    $hadProfileManifest = $false
    $previousProfileManifest = $null
    if ($Browser -eq 'firefox') {
      $profileManifestPath = Join-Path (Join-Path $resolvedProfileDir 'native-messaging-hosts') ($name + '.json')
      $hadProfileManifest = Test-Path -LiteralPath $profileManifestPath -PathType Leaf
      if ($hadProfileManifest) { $previousProfileManifest = [System.IO.File]::ReadAllText($profileManifestPath) }
    }
    try {
      Write-FileAtomic -Path $manifestPath -Text $manifestText
      if ($Browser -eq 'firefox') {
        $targetDir = Join-Path $resolvedProfileDir 'native-messaging-hosts'
        New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
        Write-FileAtomic -Path (Join-Path $targetDir ($name + '.json')) -Text $manifestText
        Write-Output ('registered Firefox native host: ' + (Join-Path $targetDir ($name + '.json')))
      }
      if ($Browser -eq 'chrome') {
        New-Item -Path $chromeKey -Force | Out-Null
        Set-ItemProperty -Path $chromeKey -Name '(Default)' -Value $manifestPath
        Write-Output ('registered Chrome native host: ' + $chromeKey)
      } else {
        New-Item -Path $firefoxKey -Force | Out-Null
        Set-ItemProperty -Path $firefoxKey -Name '(Default)' -Value $manifestPath
        Write-Output ('registered Firefox registry key: ' + $firefoxKey)
      }
    } catch {
      if ($hadManifest) {
        Write-FileAtomic -Path $manifestPath -Text $previousManifest
      } elseif (Test-Path -LiteralPath $manifestPath -PathType Leaf) {
        Remove-Item -LiteralPath $manifestPath -Force
      }
      if ($profileManifestPath) {
        if ($hadProfileManifest) {
          Write-FileAtomic -Path $profileManifestPath -Text $previousProfileManifest
        } elseif (Test-Path -LiteralPath $profileManifestPath -PathType Leaf) {
          Remove-Item -LiteralPath $profileManifestPath -Force
        }
      }
      throw
    }

    Write-Output ('registered launcher config: ' + $sidecarPath)
  } catch {
    if ($configCommitted) {
      if ($hadSidecar) {
        Write-FileAtomic -Path $sidecarPath -Text $previousSidecar
      } elseif (Test-Path -LiteralPath $sidecarPath -PathType Leaf) {
        Remove-Item -LiteralPath $sidecarPath -Force
      }
    }
    throw
  } finally {
    Remove-StagedFile -Path $stagedConfig
  }
} finally {
  if ($acquired) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
