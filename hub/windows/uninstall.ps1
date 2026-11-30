<#
.SYNOPSIS
  Removes the Innventure EPOS site hub from this PC.
.DESCRIPTION
  Stops it, removes the start-up task and program files, and deletes its device secret.
  Also revoke it at Home Office: npm run admin -- device:revoke <id>
#>
$ErrorActionPreference = 'Stop'
$TaskName = 'Innventure Hub'
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { throw 'Please run this from PowerShell opened with "Run as administrator".' }
if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}
Remove-Item -Recurse -Force (Join-Path $env:ProgramFiles 'Innventure Hub') -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force (Join-Path $env:ProgramData 'Innventure Hub') -ErrorAction SilentlyContinue
Write-Host 'Removed. Remember to revoke this hub at Home Office.' -ForegroundColor Green
