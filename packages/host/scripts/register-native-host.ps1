param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('chrome', 'firefox')]
  [string]$Browser,
  [string]$ExtensionId,
  [string]$ProfileDir,
  [switch]$DryRun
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

$name = 'com.agent_cookie_bridge'
$projectDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
$nodePath = (Get-Command node).Source
$hostScript = Join-Path $projectDir 'packages\host\bin\native-host.js'
$installDir = Join-Path $env:LOCALAPPDATA 'AgentCookieBridge'
$launcherSource = Join-Path $PSScriptRoot 'native-host-launch.rs'
$launcherTemplate = Join-Path $projectDir 'packages\host\bin\native-host-v1.exe'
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

if ($Browser -eq 'chrome') {
  if (-not $ExtensionId) { throw 'Chrome registration needs -ExtensionId' }
  $manifest.allowed_origins = @('chrome-extension://' + $ExtensionId + '/')
} else {
  if (-not $ProfileDir) { throw 'Firefox registration needs -ProfileDir' }
  $manifest.allowed_extensions = @('bridge@agent-cookie-bridge.local')
}
$manifestText = $manifest | ConvertTo-Json -Depth 4

function Write-FileAtomic {
  param(
    [string]$Path,
    [string]$Text
  )
  $temp = $Path + '.tmp-' + [Guid]::NewGuid().ToString('N')
  try {
    [System.IO.File]::WriteAllText($temp, $Text, (New-Object System.Text.UTF8Encoding($false)))
    if (Test-Path -LiteralPath $Path) {
      [System.IO.File]::Replace($temp, $Path, $null)
    } else {
      [System.IO.File]::Move($temp, $Path)
    }
  } finally {
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Force }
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
  Write-Output $manifestText
  exit 0
}

$mutex = New-Object System.Threading.Mutex($false, 'Local\AgentCookieBridge-NativeHost-Registration')
$acquired = $false
try {
  if (-not $mutex.WaitOne(10000)) { throw 'another native host registration is still running' }
  $acquired = $true

  New-Item -ItemType Directory -Path $installDir -Force | Out-Null
  if (Test-Path -LiteralPath $exePath) {
    $installedHash = Get-LauncherHash -Path $exePath
    if ($installedHash -ne $launcherHash) { throw ('installed launcher hash mismatch: ' + $exePath) }
  } else {
    Publish-Launcher -Source $launcherTemplate -Destination $exePath
  }

  $configText = 'node=' + $nodePath + [Environment]::NewLine + 'hostScript=' + $hostScript + [Environment]::NewLine
  Write-FileAtomic -Path $sidecarPath -Text $configText
  Write-FileAtomic -Path $manifestPath -Text $manifestText

  if ($Browser -eq 'chrome') {
    New-Item -Path $chromeKey -Force | Out-Null
    Set-ItemProperty -Path $chromeKey -Name '(Default)' -Value $manifestPath
    Write-Output ('registered Chrome native host: ' + $chromeKey)
  } else {
    New-Item -Path $firefoxKey -Force | Out-Null
    Set-ItemProperty -Path $firefoxKey -Name '(Default)' -Value $manifestPath
    Write-Output ('registered Firefox registry key: ' + $firefoxKey)
    $targetDir = Join-Path $ProfileDir 'native-messaging-hosts'
    New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
    Write-FileAtomic -Path (Join-Path $targetDir ($name + '.json')) -Text $manifestText
    Write-Output ('registered Firefox native host: ' + (Join-Path $targetDir ($name + '.json')))
  }
} finally {
  if ($acquired) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
