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
$wrapperPath = Join-Path $installDir 'native-host.cmd'
$manifestFileName = if ($Browser -eq 'chrome') { 'native-host-chrome.json' } else { 'native-host-firefox.json' }
$manifestPath = Join-Path $installDir $manifestFileName
$manifest = @{
  name = $name
  description = 'Agent Cookie Bridge native messaging host'
  path = $wrapperPath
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
  Write-Output ('wrapper: ' + $wrapperPath)
  Write-Output ('manifest: ' + $manifestPath)
  Write-Output ('node: ' + $nodePath)
  Write-Output ('host script: ' + $hostScript)
  Write-Output ($manifest | ConvertTo-Json -Depth 4)
  exit 0
}

New-Item -ItemType Directory -Path $installDir -Force | Out-Null
Set-Content -Path $wrapperPath -Value ('@echo off' + [Environment]::NewLine + '"' + $nodePath + '" "' + $hostScript + '" %*')
Set-Content -Path $manifestPath -Value ($manifest | ConvertTo-Json -Depth 4) -Encoding utf8

if ($Browser -eq 'chrome') {
  $key = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\' + $name
  New-Item -Path $key -Force | Out-Null
  Set-ItemProperty -Path $key -Name '(Default)' -Value $manifestPath
  Write-Output ('registered Chrome native host: ' + $key)
} else {
  $targetDir = Join-Path $ProfileDir 'native-messaging-hosts'
  New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
  Copy-Item -Path $manifestPath -Destination (Join-Path $targetDir ($name + '.json')) -Force
  Write-Output ('registered Firefox native host: ' + (Join-Path $targetDir ($name + '.json')))
}
