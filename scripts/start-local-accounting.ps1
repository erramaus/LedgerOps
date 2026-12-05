$ErrorActionPreference = 'Stop'
Set-Location (Split-Path -Parent $PSScriptRoot)
$securePassword = Read-Host 'Choose the local fictional user password (at least 12 characters)' -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($securePassword)
try {
  $env:LEDGEROPS_LOCAL_USER_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  & node --import tsx scripts\local-accounting.ts
  if ($LASTEXITCODE -ne 0) { throw 'Local accounting failed to start.' }
} finally {
  Remove-Item Env:LEDGEROPS_LOCAL_USER_PASSWORD -ErrorAction SilentlyContinue
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
}
