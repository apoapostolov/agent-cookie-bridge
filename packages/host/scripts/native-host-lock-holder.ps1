param(
  [int]$TimeoutMs = 10000
)

$ErrorActionPreference = 'Stop'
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
    [Console]::In.ReadToEnd() | Out-Null
  } finally {
    if ($acquired) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
  }
} catch {
  Write-Output ('ERROR ' + $_.Exception.Message)
  exit 1
}
