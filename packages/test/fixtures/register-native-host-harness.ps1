param(
  [Parameter(Mandatory = $true)]
  [string]$ScriptPath,
  [Parameter(Mandatory = $true)]
  [string]$InstallDir,
  [Parameter(Mandatory = $true)]
  [string]$WorkDir,
  [Parameter(Mandatory = $true)]
  [string]$ProfileDir,
  [Parameter(Mandatory = $true)]
  [string]$TracePath,
  [switch]$FailRegistry
)

$ErrorActionPreference = 'Stop'
$env:LOCALAPPDATA = $InstallDir
$script:trace = [System.Collections.Generic.List[string]]::new()

function Add-Trace {
  param(
    [string]$Message
  )
  $script:trace.Add($Message)
}

function New-Item {
  param(
    [string]$Path,
    [string]$ItemType,
    [switch]$Force,
    [Parameter(ValueFromRemainingArguments = $true)]
    [object[]]$Remaining
  )
  if ($Path -like 'HKCU:*') {
    $sidecar = Join-Path $env:LOCALAPPDATA 'AgentCookieBridge\native-host-launch.cfg'
    Add-Trace ('sidecar-present-at-registry=' + (Test-Path -LiteralPath $sidecar))
    Add-Trace ('registry-new:' + $Path)
    return [pscustomobject]@{ Path = $Path }
  }
  Add-Trace ('mkdir:' + $Path)
  return Microsoft.PowerShell.Management\New-Item -Path $Path -ItemType $ItemType -Force:$Force -ErrorAction Stop
}

function Set-ItemProperty {
  param(
    [string]$Path,
    [string]$Name,
    [object]$Value,
    [Parameter(ValueFromRemainingArguments = $true)]
    [object[]]$Remaining
  )
  if ($Path -like 'HKCU:*') {
    Add-Trace ('registry-set:' + $Path + '|' + $Name + '|' + $Value)
    if ($FailRegistry) { throw 'simulated registry failure' }
    return
  }
  return Microsoft.PowerShell.Management\Set-ItemProperty -Path $Path -Name $Name -Value $Value -ErrorAction Stop
}

$status = 0
$errorMessage = ''
Set-Location -LiteralPath $WorkDir
try {
  . $ScriptPath -Browser firefox -ProfileDir $ProfileDir
} catch {
  $status = 1
  $errorMessage = $_.Exception.Message
  Add-Trace ('error-stack:' + $_.ScriptStackTrace)
  Add-Trace ('error-position:' + $_.InvocationInfo.PositionMessage)
}

Add-Trace ('exit:' + $status)
if ($errorMessage) { Add-Trace ('error:' + $errorMessage) }
[System.IO.File]::WriteAllLines($TracePath, $script:trace)
exit $status
