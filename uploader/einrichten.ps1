# Richtet den Uploader ein. Läuft mit Windows PowerShell 5.1 und PowerShell 7.
# Sind Skripte gesperrt, so aufrufen (erlaubt sie nur für diesen Aufruf):
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\uploader\einrichten.ps1 -Url ...
#
#   .\einrichten.ps1 -Url https://auktionen.example.org
#       legt config.json an (mit einem neuen, zufälligen Token) oder setzt darin die Adresse,
#       und kopiert den Token in die Zwischenablage: Den trägst du auf dem Server als AH_TOKEN ein
#       (/etc/wow-auktionen.env).
#   .\einrichten.ps1 -Autostart
#       Aufgabe „WoW Auktionen Uploader“ in der Aufgabenplanung: startet den Uploader bei jeder Anmeldung
#       unsichtbar im Hintergrund, und startet ihn gleich jetzt.
#   .\einrichten.ps1 -Entfernen
#       nimmt die Aufgabe wieder heraus (config.json bleibt).
#   .\einrichten.ps1 -Url https://auktionen.<domain> -Token <lese-token>
#       für Freunde: mit dem Lese-Token, den sie bekommen haben (statt einen neuen zu erzeugen). Dann holt der
#       Uploader nur die Marktdaten fürs Addon.
#   .\einrichten.ps1 -Marktdaten aus      (oder an)
#       Marktdaten fürs Addon (EldoUI_MarketData\Data.lua) holen oder nicht; ohne Angabe an.
param(
  [string]$Url,
  [string]$Wow = "D:\games\world of warcraft\_forever_",
  [switch]$Autostart,
  [switch]$Entfernen,
  [switch]$NeuerToken,
  [string]$Token,
  [ValidateSet("an", "aus")]
  [string]$Marktdaten
)

$ErrorActionPreference = "Stop"
$Konfig = Join-Path $PSScriptRoot "config.json"
$Skript = Join-Path $PSScriptRoot "ah-uploader.ps1"
$Aufgabe = "WoW Auktionen Uploader"
$Selbst = Join-Path $PSScriptRoot "einrichten.ps1"
$Protokolldatei = Join-Path $PSScriptRoot "uploader.log"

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

# Nur der Benutzername ohne Domäne/Computer, klein (die Aufgabenplanung speichert „PC\name“ oder nur „name“).
function Get-KurzName([string]$user) {
  if (-not $user) { return "" }
  return ($user -split '\\')[-1].Trim().ToLowerInvariant()
}

# Ob eine bestehende Aufgabe in allem Wichtigen dem Soll entspricht: genau eine Aktion mit demselben Programm,
# denselben Argumenten und demselben Arbeitsordner (alles ohne Rücksicht auf Groß-/Kleinschreibung: die Schreibweise
# der Pfade hängt am cd beim Einrichten), derselbe Benutzer mit RunLevel Limited, genau ein Trigger bei der
# Anmeldung dieses Benutzers. Die Beschreibung und die Einstellungen zählen nicht.
# $soll: @{ Execute; Arguments; WorkingDirectory; User }
function Test-AufgabeGleich($task, $soll) {
  if (-not $task) { return $false }
  $actions = @($task.Actions)
  if ($actions.Count -ne 1) { return $false }
  $a = $actions[0]
  if (-not [string]::Equals([string]$a.Execute, [string]$soll.Execute, [System.StringComparison]::OrdinalIgnoreCase)) { return $false }
  if (-not [string]::Equals([string]$a.Arguments, [string]$soll.Arguments, [System.StringComparison]::OrdinalIgnoreCase)) { return $false }
  $dirIst = ([string]$a.WorkingDirectory).TrimEnd('\', '/')
  $dirSoll = ([string]$soll.WorkingDirectory).TrimEnd('\', '/')
  if (-not [string]::Equals($dirIst, $dirSoll, [System.StringComparison]::OrdinalIgnoreCase)) { return $false }
  $user = Get-KurzName $soll.User
  if (-not $task.Principal -or (Get-KurzName $task.Principal.UserId) -ne $user) { return $false }
  if ([string]$task.Principal.RunLevel -ne "Limited") { return $false }
  $triggers = @($task.Triggers)
  if ($triggers.Count -ne 1) { return $false }
  $t = $triggers[0]
  if (-not $t.CimClass -or $t.CimClass.CimClassName -ne "MSFT_TaskLogonTrigger") { return $false }
  if ((Get-KurzName $t.UserId) -ne $user) { return $false }
  return $true
}

# Ob ein Fehler „Zugriff verweigert“ ist (HRESULT 0x80070005, PermissionDenied).
function Test-ZugriffVerweigert($err) {
  if (-not $err) { return $false }
  if ($err.CategoryInfo -and [string]$err.CategoryInfo.Category -eq "PermissionDenied") { return $true }
  if ([string]$err.FullyQualifiedErrorId -match '0x80070005') { return $true }
  $ex = $err.Exception
  while ($ex) {
    if ($ex.HResult -eq -2147024891) { return $true }   # 0x80070005
    if ($ex -is [System.UnauthorizedAccessException]) { return $true }
    $ex = $ex.InnerException
  }
  return $false
}

# Startet den Uploader direkt (ohne Aufgabenplanung), mit Programm, Argumenten und Ordner einer Aufgabenaktion:
# conhost --headless, also ohne Fenster, als derselbe Benutzer. Läuft bis zur Abmeldung; der Mutex im Uploader
# verhindert eine zweite Instanz. Gibt $true zurück, wenn der Start geklappt hat.
function Start-UploaderDirekt($aktion) {
  if (-not $aktion -or -not $aktion.Execute) { return $false }
  try {
    $p = @{ FilePath = [string]$aktion.Execute; WindowStyle = "Hidden" }
    if ($aktion.Arguments) { $p.ArgumentList = [string]$aktion.Arguments }
    if ($aktion.WorkingDirectory) { $p.WorkingDirectory = [string]$aktion.WorkingDirectory }
    Start-Process @p
    return $true
  } catch {
    Write-Host ("Direkter Start ging auch nicht: {0}" -f $_.Exception.Message)
    return $false
  }
}

# Wenn die Aufgabe nicht gestartet werden konnte: den Uploader direkt starten, sonst sagen, dass er nicht läuft.
# $aktion: woraus direkt gestartet wird; $aufgabe: ob es eine Aufgabe gibt, die ihn bei der nächsten Anmeldung startet.
function Start-Ersatz($aktion, [bool]$aufgabe) {
  if (Start-UploaderDirekt $aktion) {
    if ($aufgabe) { Write-Host "Uploader direkt gestartet (läuft bis zur Abmeldung; danach übernimmt die Aufgabe)." }
    else { Write-Host "Uploader direkt gestartet (läuft bis zur Abmeldung; eine Aufgabe für die nächste Anmeldung gibt es nicht)." }
    return
  }
  if ($aufgabe) { Write-Host "Der Uploader läuft gerade nicht; er startet bei der nächsten Windows-Anmeldung wieder." }
  else {
    Write-Host "Der Uploader läuft gerade nicht. Von Hand starten (läuft, bis das Fenster geschlossen wird):"
    Write-Host ("  powershell -NoProfile -ExecutionPolicy Bypass -File `"{0}`"" -f $Skript)
  }
}

# Richtet die Aufgabe ein (oder lässt sie, wenn sie schon stimmt) und startet den Uploader. Gibt den Exit-Code zurück.
# Den laufenden Uploader beendet erst der Schritt unmittelbar davor; schlägt das Einrichten oder der Start fehl, wird
# die bisherige Aufgabe wieder gestartet oder der Uploader direkt: Er bleibt nie gestoppt zurück, ohne dass es dasteht.
# $teile: @{ Soll; Action; Trigger; Settings; Principal } (Soll: Execute, Arguments, WorkingDirectory, User)
function Install-Autostart($teile) {
  $vorhanden = Get-ScheduledTask -TaskName $Aufgabe -ErrorAction SilentlyContinue
  if ($vorhanden -and (Test-AufgabeGleich $vorhanden $teile.Soll)) {
    Stop-Uploader
    try {
      Start-ScheduledTask -TaskName $Aufgabe
      Write-Host "Aufgabe '$Aufgabe' besteht schon unverändert, Uploader neu gestartet. Protokoll: $Protokolldatei"
      return 0
    } catch {
      Write-Host ("Aufgabe '{0}' besteht unverändert, ließ sich aber nicht starten: {1}" -f $Aufgabe, $_.Exception.Message)
      Start-Ersatz $teile.Soll $true
      return 1
    }
  }
  Stop-Uploader
  try {
    Register-ScheduledTask -TaskName $Aufgabe -Action $teile.Action -Trigger $teile.Trigger -Settings $teile.Settings -Principal $teile.Principal `
      -Description "Schickt neue conUI-Vollscans an die Auktionshaus-Seite und holt die Marktdaten fürs Addon." -Force | Out-Null
  } catch {
    $err = $_
    Write-Host ""
    if (Test-ZugriffVerweigert $err) {
      Write-Host "Aufgabe '$Aufgabe' lässt sich nicht ändern: Zugriff verweigert."
      Write-Host "Sie wurde wohl mit Administratorrechten angelegt. Bitte diesen Befehl einmal in einer PowerShell wiederholen,"
      Write-Host "die mit Rechtsklick › „Als Administrator ausführen“ geöffnet ist:"
      Write-Host ("  powershell -NoProfile -ExecutionPolicy Bypass -File `"{0}`" -Autostart" -f $Selbst)
      Write-Host ("Prüfe dort vorher mit whoami, dass derselbe Benutzer angemeldet ist wie hier ({0})." -f $teile.Soll.User)
    } else {
      Write-Host ("Aufgabe '{0}' ließ sich nicht einrichten: {1}" -f $Aufgabe, $err.Exception.Message)
    }
    if ($vorhanden) {
      try {
        Start-ScheduledTask -TaskName $Aufgabe
        Write-Host "Die bisherige Aufgabe ist wieder gestartet; der Uploader läuft weiter wie vorher."
        return 1
      } catch { }
      # Die bisherige Aufgabe startet nicht: ihre Aktion direkt, sonst die neue.
      $alt = @($vorhanden.Actions)
      Start-Ersatz $(if ($alt.Count -ge 1) { $alt[0] } else { $teile.Soll }) $true
    } else {
      Start-Ersatz $teile.Soll $false
    }
    return 1
  }
  try {
    Start-ScheduledTask -TaskName $Aufgabe
  } catch {
    Write-Host ("Aufgabe '{0}' eingerichtet, ließ sich aber nicht gleich starten: {1}" -f $Aufgabe, $_.Exception.Message)
    Start-Ersatz $teile.Soll $true
    return 1
  }
  Write-Host "Aufgabe '$Aufgabe' eingerichtet und gestartet. Protokoll: $Protokolldatei"
  return 0
}

# Wird das Skript nur geladen (. .\einrichten.ps1 in den Tests), läuft nichts weiter.
if ($MyInvocation.InvocationName -eq '.') { return }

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
$config = [ordered]@{ url = ""; token = ""; wow = $Wow; marktdaten = $true }
if (Test-Path $Konfig) {
  $old = Get-Content $Konfig -Raw -Encoding UTF8 | ConvertFrom-Json
  foreach ($key in "url", "token", "wow") { if ($old.$key) { $config[$key] = $old.$key } }
  if ($old.PSObject.Properties.Name -contains "marktdaten") { $config.marktdaten = [bool]$old.marktdaten }
}
$changed = $false
if ($Url) {
  # Nur https (die Marktdaten sind Lua-Code fürs Spiel); http nur für localhost. Dieselbe Regel prüft der Uploader.
  if ($Url -notmatch '^https://[^/\s]+' -and $Url -notmatch '^http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?(/|$)') {
    throw "-Url: nur https://... (http nur für localhost)."
  }
  $config.url = $Url.TrimEnd("/"); $changed = $true
}
if ($PSBoundParameters.ContainsKey("Wow")) { $config.wow = $Wow; $changed = $true }
if ($Marktdaten) { $config.marktdaten = ($Marktdaten -eq "an"); $changed = $true }
if ($Token) {
  if ($Token.Trim().Length -lt 20) { throw "-Token: mindestens 20 Zeichen." }
  $config.token = $Token.Trim(); $changed = $true
} elseif (-not $config.token -or $NeuerToken) { $config.token = New-Token; $changed = $true; $newToken = $true }
if ($changed -or -not (Test-Path $Konfig)) {
  Set-Content $Konfig ($config | ConvertTo-Json) -Encoding UTF8
  Write-Host "config.json gespeichert: $Konfig"
}
if (-not (Test-Path $config.wow)) { Write-Warning "WoW-Ordner nicht gefunden: $($config.wow) (mit -Wow angeben)." }
if (-not $config.url) { Write-Warning "Noch keine Adresse: .\einrichten.ps1 -Url https://auktionen.example.org" }
if ($newToken) {
  try { Set-Clipboard -Value $config.token; $clip = " (in der Zwischenablage)" } catch { $clip = "" }
  Write-Host ""
  Write-Host "Neuer Token$clip. Trage ihn auf dem Server als AH_TOKEN ein (/etc/wow-auktionen.env):"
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
  $soll = @{ Execute = $action.Execute; Arguments = $action.Arguments; WorkingDirectory = $PSScriptRoot; User = ("{0}\{1}" -f $env:USERDOMAIN, $env:USERNAME) }
  $code = Install-Autostart @{ Soll = $soll; Action = $action; Trigger = $trigger; Settings = $settings; Principal = $principal }
  exit $code
}
