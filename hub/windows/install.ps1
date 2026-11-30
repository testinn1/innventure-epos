<#
.SYNOPSIS
  Installs the Innventure EPOS site hub on this till PC.

.DESCRIPTION
  Copies the hub to Program Files, enrols it with the one-time code from Home Office, and
  sets Windows to start it when the PC starts (before anyone logs in), under the
  low-privilege Local Service account, restarting it every minute if it stops.

  Run from an administrator PowerShell, in the folder you unzipped:
    powershell -ExecutionPolicy Bypass -File .\install.ps1

.PARAMETER ServerUrl
  The EPOS server address, e.g. https://epos.innventure.co.uk

.PARAMETER Code
  The 8-character code from `npm run admin -- hub:create <SITE> <name>`. Valid 15 minutes, once.
#>
[CmdletBinding()]
param(
  [string]$ServerUrl,
  [string]$Code
)
$ErrorActionPreference = 'Stop'

$TaskName   = 'Innventure Hub'
$InstallDir = Join-Path $env:ProgramFiles 'Innventure Hub'
$DataDir    = Join-Path $env:ProgramData 'Innventure Hub'
$Source     = $PSScriptRoot

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { throw 'Please run this from PowerShell opened with "Run as administrator".' }

# Check the files have not been altered since they were packaged.
$sums = Get-Content (Join-Path $Source 'SHA256SUMS.txt')
foreach ($line in $sums) {
  $hash, $name = $line -split '\s+', 2
  $actual = (Get-FileHash -Algorithm SHA256 (Join-Path $Source $name)).Hash.ToLower()
  if ($actual -ne $hash) { throw "File $name does not match the package. Download it again." }
}
$sig = Get-AuthenticodeSignature (Join-Path $Source 'node.exe')
if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'OpenJS Foundation') {
  throw 'node.exe is not signed by the OpenJS Foundation. Download the package again.'
}

if (-not $ServerUrl) { $ServerUrl = Read-Host 'EPOS server address (https://...)' }
$ServerUrl = $ServerUrl.TrimEnd('/')
if ($ServerUrl -notmatch '^https://') { throw 'The server address must start with https://' }
if (-not $Code) { $Code = Read-Host 'Hub code from Home Office' }
$Code = $Code.Trim().ToUpper()
if ($Code -notmatch '^[A-Z2-9]{8}$') { throw 'That code should be 8 letters and numbers.' }

# Stop any earlier version before replacing its files.
if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}

# Program files: only administrators can change them.
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
foreach ($f in 'node.exe', 'hub.mjs', 'cli.mjs') { Copy-Item (Join-Path $Source $f) $InstallDir -Force }

# Data folder: the device secret lives here. Only the hub's account, SYSTEM and
# administrators can read it; inherited permissions (e.g. "Users") are removed.
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
& icacls.exe $DataDir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-19:(OI)(CI)M' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not secure the data folder.' }
@{ url = $ServerUrl } | ConvertTo-Json | Set-Content -Encoding UTF8 (Join-Path $DataDir 'config.json')

$node = Join-Path $InstallDir 'node.exe'
$cli  = Join-Path $InstallDir 'cli.mjs'
if (Test-Path (Join-Path $DataDir 'device-token')) {
  Write-Host 'Already enrolled; keeping the existing hub identity.'
} else {
  & $node $cli enrol $Code --dir $DataDir
  if ($LASTEXITCODE -ne 0) { throw 'Enrolment failed. Check the code has not expired and the server address is right.' }
}

# Start with the PC, as Local Service, restart every minute if it stops, never time out.
$action    = New-ScheduledTaskAction -Execute $node -Argument "`"$cli`" --dir `"$DataDir`" --log" -WorkingDirectory $InstallDir
$trigger   = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\LOCAL SERVICE' -LogonType ServiceAccount -RunLevel Limited
$settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
               -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) `
               -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
  -Description 'Sends Innventure EPOS kitchen and bar tickets to the printers on this network.' | Out-Null
Start-ScheduledTask -TaskName $TaskName

Start-Sleep -Seconds 5
$logFile = Join-Path $DataDir 'hub.log'
if ((Test-Path $logFile) -and (Select-String -Path $logFile -Pattern 'Hub running' -Quiet)) {
  Write-Host "Installed and running. Log: $logFile" -ForegroundColor Green
} else {
  Write-Warning "Installed, but the hub has not reported in yet. Check $logFile in a minute."
}
