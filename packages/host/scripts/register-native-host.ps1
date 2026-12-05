param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('chrome', 'firefox')]
  [string]$Browser,
  [string]$ExtensionId,
  [string]$ProfileDir,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$name = 'com.agent_cookie_bridge'
$projectDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
$nodePath = (Get-Command node).Source
$hostScript = Join-Path $projectDir 'packages\host\bin\native-host.js'
$installDir = Join-Path $env:LOCALAPPDATA 'AgentCookieBridge'
$exePath = Join-Path $installDir 'native-host.exe'
$sourcePath = Join-Path $PSScriptRoot 'native-host-launch.rs'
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

if ($DryRun) {
  Write-Output ('native host exe: ' + $exePath)
  Write-Output ('launcher source: ' + $sourcePath)
  Write-Output ('chrome manifest: ' + $chromeManifestPath)
  Write-Output ('firefox manifest: ' + $firefoxManifestPath)
  Write-Output ('chrome registry: ' + $chromeKey)
  Write-Output ('firefox registry: ' + $firefoxKey)
  Write-Output ('node: ' + $nodePath)
  Write-Output ('host script: ' + $hostScript)
  Write-Output ($manifest | ConvertTo-Json -Depth 4)
  exit 0
}

New-Item -ItemType Directory -Path $installDir -Force | Out-Null
if (-not (Test-Path $exePath) -or (Get-Item $exePath).LastWriteTimeUtc -lt (Get-Item $sourcePath).LastWriteTimeUtc) {
  $env:ACB_NODE_PATH = $nodePath
  $env:ACB_HOST_SCRIPT = $hostScript
  try {
    & rustc --edition 2021 -o $exePath $sourcePath
    if ($LASTEXITCODE -ne 0) { throw ('rustc failed with exit code ' + $LASTEXITCODE) }
  } finally {
    Remove-Item Env:ACB_NODE_PATH -ErrorAction SilentlyContinue
    Remove-Item Env:ACB_HOST_SCRIPT -ErrorAction SilentlyContinue
  }
}
Set-Content -Path $manifestPath -Value ($manifest | ConvertTo-Json -Depth 4) -Encoding utf8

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
  Copy-Item -Path $manifestPath -Destination (Join-Path $targetDir ($name + '.json')) -Force
  Write-Output ('registered Firefox native host: ' + (Join-Path $targetDir ($name + '.json')))
}
