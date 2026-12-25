param(
  [ValidateSet('Business', 'Bookkeeper')]
  [string]$Workspace
)

$ErrorActionPreference = 'Stop'
Set-Location (Split-Path -Parent $PSScriptRoot)
if (-not $Workspace) {
  Write-Host 'Choose a local workspace:'
  Write-Host '1. Business Workspace'
  Write-Host '2. Bookkeeper Workspace'
  $selection = Read-Host 'Enter 1 or 2'
  switch ($selection) {
    '1' { $Workspace = 'Business' }
    '2' { $Workspace = 'Bookkeeper' }
    default { throw 'Choose 1 for Business or 2 for Bookkeeper.' }
  }
}

$env:LEDGEROPS_LOCAL_WORKSPACE = $Workspace.ToLowerInvariant()
$bstr = [IntPtr]::Zero
try {
  $businessSettings = Join-Path $env:LOCALAPPDATA 'LedgerOps\accounting-dev\settings.json'
  if ($Workspace -eq 'Business' -and -not (Test-Path -LiteralPath $businessSettings)) {
    $password = Read-Host 'Choose a password for the NEW local fictional user (at least 12 characters)' -AsSecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($password)
    $env:LEDGEROPS_INITIAL_USER_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  }
  & node --import tsx scripts\local-accounting.ts
  if ($LASTEXITCODE -ne 0) { throw 'Local accounting failed to start.' }
} finally {
  Remove-Item Env:LEDGEROPS_LOCAL_WORKSPACE,Env:LEDGEROPS_INITIAL_USER_PASSWORD -ErrorAction SilentlyContinue
  if ($bstr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}
