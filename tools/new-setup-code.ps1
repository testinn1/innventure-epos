<#
  Makes a one-time code for creating the first back-office manager, copies it to the
  clipboard, and prints the line to paste into Railway: epos-api > Variables > Raw Editor.
  Delete the variable again once the first manager exists.
  Run:  powershell -ExecutionPolicy Bypass -File .\new-setup-code.ps1
#>
$b = [byte[]]::new(18); [System.Security.Cryptography.RNGCryptoServiceProvider]::new().GetBytes($b)
$code = -join ($b | ForEach-Object { $_.ToString('x2') })
"ADMIN_SETUP_CODE=$code" | Set-Clipboard
Write-Host "ADMIN_SETUP_CODE=$code"
Write-Host 'Copied. Paste into Railway, then use the same code on the /admin set-up page.' -ForegroundColor Green
