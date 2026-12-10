# Richtet den Uploader ein. Läuft mit Windows PowerShell 5.1 und PowerShell 7.
# Sind Skripte gesperrt, so aufrufen (erlaubt sie nur für diesen Aufruf):
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\uploader\einrichten.ps1 -Url ...
#
#   .\einrichten.ps1 -Url https://wow-auktionen.<name>.workers.dev
#       legt config.json an (mit einem neuen, zufälligen Token) oder setzt darin die Adresse,
#       und kopiert den Token in die Zwischenablage: Den trägst du bei Cloudflare als Secret AH_TOKEN ein.
#   .\einrichten.ps1 -Autostart
#       Aufgabe „WoW Auktionen Uploader“ in der Aufgabenplanung: startet den Uploader bei jeder Anmeldung
#       unsichtbar im Hintergrund, und startet ihn gleich jetzt.
#   .\einrichten.ps1 -Entfernen
#       nimmt die Aufgabe wieder heraus (config.json bleibt).
param(
  [string]$Url,
  [string]$Wow = "D:\games\world of warcraft\_forever_",
  [switch]$Autostart,
  [switch]$Entfernen,
  [switch]$NeuerToken
)

$ErrorActionPreference = "Stop"
$Konfig = Join-Path $PSScriptRoot "config.json"
$Skript = Join-Path $PSScriptRoot "ah-uploader.ps1"
$Aufgabe = "WoW Auktionen Uploader"

function New-Token {
  $bytes = New-Object byte[] 30
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  $rng.GetBytes($bytes)
  $rng.Dispose()
  return [Convert]::ToBase64String($bytes).TrimEnd("=").Replace("+", "-").Replace("/", "_")
}

# Beendet die Aufgabe und jeden noch laufenden Uploader dieses Ordners. Sonst hielte eine alte Fassung den
# Mutex, und die neu eingerichtete Aufgabe endete gleich wieder mit „läuft schon“.
function Stop-Uploader {
  if (Get-ScheduledTask -TaskName $Aufgabe -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $Aufgabe -ErrorAction SilentlyContinue }
  Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe' OR Name = 'pwsh.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine.Contains($Skript) } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

if ($Entfernen) {
  if (Get-ScheduledTask -TaskName $Aufgabe -ErrorAction SilentlyContinue) {
    Stop-Uploader
    Unregister-ScheduledTask -TaskName $Aufgabe -Confirm:$false
    Write-Host "Aufgabe '$Aufgabe' entfernt."
  } else {
    Write-Host "Keine Aufgabe '$Aufgabe' vorhanden."
  }
  return
}

# config.json anlegen oder ergänzen.
$config = [ordered]@{ url = ""; token = ""; wow = $Wow }
if (Test-Path $Konfig) {
  $old = Get-Content $Konfig -Raw -Encoding UTF8 | ConvertFrom-Json
  foreach ($key in "url", "token", "wow") { if ($old.$key) { $config[$key] = $old.$key } }
}
$changed = $false
if ($Url) { $config.url = $Url.TrimEnd("/"); $changed = $true }
if ($PSBoundParameters.ContainsKey("Wow")) { $config.wow = $Wow; $changed = $true }
if (-not $config.token -or $NeuerToken) { $config.token = New-Token; $changed = $true; $newToken = $true }
if ($changed -or -not (Test-Path $Konfig)) {
  Set-Content $Konfig ($config | ConvertTo-Json) -Encoding UTF8
  Write-Host "config.json gespeichert: $Konfig"
}
if (-not (Test-Path $config.wow)) { Write-Warning "WoW-Ordner nicht gefunden: $($config.wow) (mit -Wow angeben)." }
if (-not $config.url) { Write-Warning "Noch keine Adresse: .\einrichten.ps1 -Url https://wow-auktionen.<name>.workers.dev" }
if ($newToken) {
  try { Set-Clipboard -Value $config.token; $clip = " (in der Zwischenablage)" } catch { $clip = "" }
  Write-Host ""
  Write-Host "Neuer Token$clip. Trage ihn bei Cloudflare als Secret AH_TOKEN des Workers ein:"
  Write-Host "  $($config.token)"
  Write-Host "Mit demselben Token meldest du dich auf der Seite an."
}

if ($Autostart) {
  $ps = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
  $arguments = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$Skript`""
  # powershell.exe allein blitzt bei jeder Anmeldung kurz als Fenster auf, auch mit -WindowStyle Hidden.
  # conhost --headless startet es ganz ohne Fenster (Windows 10 ab 1809); ältere Windows wie bisher.
  $conhost = Join-Path $env:SystemRoot "System32\conhost.exe"
  if ((Test-Path $conhost) -and [Environment]::OSVersion.Version.Build -ge 17763) {
    $action = New-ScheduledTaskAction -Execute $conhost -Argument "--headless `"$ps`" $arguments" -WorkingDirectory $PSScriptRoot
  } else {
    $action = New-ScheduledTaskAction -Execute $ps -Argument $arguments -WorkingDirectory $PSScriptRoot
  }
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User ("{0}\{1}" -f $env:USERDOMAIN, $env:USERNAME)
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1)
  $principal = New-ScheduledTaskPrincipal -UserId ("{0}\{1}" -f $env:USERDOMAIN, $env:USERNAME) -LogonType Interactive -RunLevel Limited
  Stop-Uploader
  Register-ScheduledTask -TaskName $Aufgabe -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
    -Description "Schickt neue conUI-Vollscans aus den WoW-SavedVariables an die Auktionshaus-Seite." -Force | Out-Null
  Start-ScheduledTask -TaskName $Aufgabe
  Write-Host "Aufgabe '$Aufgabe' eingerichtet und gestartet. Protokoll: $(Join-Path $PSScriptRoot 'uploader.log')"
}
