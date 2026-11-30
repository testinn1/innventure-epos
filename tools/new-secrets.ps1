<#
  Prints four new secret keys for the EPOS server, ready to paste into Railway:
  epos-api > Variables > Raw Editor. They are made on this PC with Windows' secure random
  generator and go nowhere else. Run:  powershell -ExecutionPolicy Bypass -File .\new-secrets.ps1
  Keep PIN_PEPPER and DEVICE_TOKEN_PEPPER in the company password manager: losing them means
  re-issuing every PIN and setting up every till again.
#>
$rng = [System.Security.Cryptography.RNGCryptoServiceProvider]::new()
function New-Secret([int]$bytes, [switch]$Hex) {
  $b = [byte[]]::new($bytes); $rng.GetBytes($b)
  if ($Hex) { return -join ($b | ForEach-Object { $_.ToString('x2') }) }
  return [Convert]::ToBase64String($b)
}
$text = @"
EPOS_APP_DB_PASSWORD=$(New-Secret 24 -Hex)
SESSION_SIGNING_KEY=$(New-Secret 48)
PIN_PEPPER=$(New-Secret 48)
DEVICE_TOKEN_PEPPER=$(New-Secret 48)
"@
$text | Set-Clipboard
Write-Host $text
Write-Host 'Copied to the clipboard. Paste into Railway, then clear the clipboard.' -ForegroundColor Green
