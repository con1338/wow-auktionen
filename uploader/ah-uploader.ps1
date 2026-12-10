# Uploader für die Auktionshaus-Seite. Läuft mit Windows PowerShell 5.1 (in Windows enthalten) und PowerShell 7.
#
# Er schaut alle paar Sekunden, ob WoW eine SavedVariables-Datei von conUI neu geschrieben hat
# (WTF\Account\*\SavedVariables\EldoUI.lua, nach /reload, Ausloggen oder Beenden). Dann liest er daraus
# EldoUIAuctionExport (der letzte Vollscan jedes Auktionshauses als JSON-Text) und schickt jeden Scan,
# den er noch nicht geschickt hat, an die Seite: POST <url>/api/upload mit dem Token aus config.json.
#
# Geschickt wird nur dieser JSON-Text, wie conUI ihn schrieb: Haus, Zeit und die Gegenstände. Kein
# Kontoname, kein Ordnername, kein Charaktername.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File ah-uploader.ps1          # läuft, bis er beendet wird
#   powershell -NoProfile -ExecutionPolicy Bypass -File ah-uploader.ps1 -Einmal  # einmal prüfen und schicken
#
# config.json (neben diesem Skript, nie im Repo; einrichten.ps1 legt sie an):
#   { "url": "https://wow-auktionen.<name>.workers.dev", "token": "...", "wow": "D:\\games\\world of warcraft\\_forever_" }
param(
  [switch]$Einmal,
  [string]$Konfig = (Join-Path $PSScriptRoot "config.json"),
  # Welche Scans schon geschickt sind, und das Protokoll (für die Tests umlenkbar).
  [string]$Zustand = (Join-Path $PSScriptRoot "state.json"),
  [string]$Protokoll = (Join-Path $PSScriptRoot "uploader.log"),
  [int]$Takt = 3
)

$ErrorActionPreference = "Stop"

function Write-Protokoll([string]$text) {
  # Fehlermeldungen von .NET enthalten den ganzen Pfad; der Kontoordner kommt nicht ins Protokoll.
  $text = $text -replace '(?i)(\\Account\\)[^\\*]+', '$1<Konto>'
  $line = "{0:yyyy-MM-dd HH:mm:ss}  {1}" -f (Get-Date), $text
  Write-Host $line
  try {
    if ((Test-Path $Protokoll) -and (Get-Item $Protokoll).Length -gt 200KB) {
      $keep = Get-Content $Protokoll -Encoding UTF8 | Select-Object -Last 200
      Set-Content $Protokoll $keep -Encoding UTF8
    }
    Add-Content $Protokoll $line -Encoding UTF8
  } catch { }
}

# Ein Lua-String, wie WoW ihn in SavedVariables schreibt, als Text: \" \\ \n \r \t und \ddd.
function ConvertFrom-LuaString([string]$raw) {
  return [regex]::Replace($raw, '\\(\d{1,3}|.)', {
    param($m)
    $e = $m.Groups[1].Value
    switch -CaseSensitive ($e) {
      'n' { return "`n" }
      'r' { return "`r" }
      't' { return "`t" }
      'a' { return [string][char]7 }
      'b' { return [string][char]8 }
      'f' { return [string][char]12 }
      'v' { return [string][char]11 }
      default {
        if ($e -match '^\d+$') { return [string][char][int]$e }
        return $e
      }
    }
  })
}

# Die Scans aus dem Text einer EldoUI.lua: eine Liste von @{ Haus; Zeit; Json }. Leer, wenn es keinen
# Block EldoUIAuctionExport gibt oder er (noch) nicht vollständig ist.
function Get-ScanExporte([string]$text) {
  $result = New-Object System.Collections.ArrayList
  $start = [regex]::Match($text, '(?m)^EldoUIAuctionExport = \{\r?$')
  if (-not $start.Success) { return ,$result }
  $from = $start.Index + $start.Length
  $end = [regex]::Match($text.Substring($from), '(?m)^\}\r?$')
  if (-not $end.Success) { return ,$result }
  $block = $text.Substring($from, $end.Index)
  foreach ($line in $block -split "`n") {
    $line = $line.TrimEnd("`r", " ", "`t")
    $m = [regex]::Match($line, '^\s*\["((?:[^"\\]|\\.)*)"\] = "')
    if (-not $m.Success) { continue }
    $rest = $line.Substring($m.Length)
    if ($rest.EndsWith('",')) { $rest = $rest.Substring(0, $rest.Length - 2) }
    elseif ($rest.EndsWith('"')) { $rest = $rest.Substring(0, $rest.Length - 1) }
    else { continue }
    $json = ConvertFrom-LuaString $rest
    $head = [regex]::Match($json, '^\{"v":(\d+),"house":"((?:[^"\\]|\\.)*)","kind":"(\w+)","at":(\d+),')
    if (-not $head.Success) { continue }
    [void]$result.Add(@{ Haus = $head.Groups[2].Value; Art = $head.Groups[3].Value; Zeit = [long]$head.Groups[4].Value; Json = $json })
  }
  return ,$result
}

function Read-Datei([string]$path) {
  # Delete erlaubt WoW, die Datei umzubenennen (EldoUI.lua.bak), während der Uploader liest.
  $fs = [System.IO.File]::Open($path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]'ReadWrite, Delete')
  try {
    $reader = New-Object System.IO.StreamReader($fs, (New-Object System.Text.UTF8Encoding($false)))
    return $reader.ReadToEnd()
  } finally {
    $fs.Dispose()
  }
}

function Read-Zustand {
  if (Test-Path $Zustand) {
    try { return @((Get-Content $Zustand -Raw -Encoding UTF8 | ConvertFrom-Json).sent) } catch { }
  }
  return @()
}

function Save-Zustand([string[]]$sent) {
  $keep = @($sent | Select-Object -Last 500)
  Set-Content $Zustand (@{ sent = $keep } | ConvertTo-Json) -Encoding UTF8
}

function Send-Scan($config, $scan) {
  $url = $config.url.TrimEnd("/") + "/api/upload"
  $body = [System.Text.Encoding]::UTF8.GetBytes($scan.Json)
  $headers = @{ Authorization = "Bearer " + $config.token }
  return Invoke-RestMethod -Uri $url -Method Post -Headers $headers -ContentType "application/json; charset=utf-8" `
    -Body $body -UserAgent "wow-auktionen-uploader/1" -TimeoutSec 120 -UseBasicParsing
}

function Get-Fehlertext($err) {
  $text = $err.Exception.Message
  if ($err.ErrorDetails -and $err.ErrorDetails.Message) {
    try { $text += " - " + ($err.ErrorDetails.Message | ConvertFrom-Json).error } catch { $text += " - " + $err.ErrorDetails.Message }
  }
  return $text
}

# Liest eine Datei und schickt ihre neuen Scans. Gibt $true zurück, wenn nichts offen bleibt.
function Invoke-Datei($config, [string]$path, [ref]$sent) {
  try {
    $text = Read-Datei $path
  } catch {
    Write-Protokoll ("Kann {0} nicht lesen: {1}" -f (Split-Path $path -Leaf), $_.Exception.Message)
    return $false
  }
  $scans = Get-ScanExporte $text
  $ok = $true
  foreach ($scan in $scans) {
    $id = "{0}|{1}" -f $scan.Haus, $scan.Zeit
    if ($sent.Value -contains $id) { continue }
    try {
      $answer = Send-Scan $config $scan
      $when = [DateTimeOffset]::FromUnixTimeSeconds($scan.Zeit).LocalDateTime
      if ($answer.duplicate) {
        Write-Protokoll ("{0} vom {1:dd.MM. HH:mm}: war schon da." -f $scan.Art, $when)
      } else {
        Write-Protokoll ("{0} vom {1:dd.MM. HH:mm}: {2} Gegenstände geschickt ({3} Tageszeilen geschrieben)." -f $scan.Art, $when, $answer.items, $answer.written.days)
      }
      $sent.Value = @($sent.Value) + $id
      Save-Zustand $sent.Value
    } catch {
      $code = 0
      if ($_.Exception.Response) { try { $code = [int]$_.Exception.Response.StatusCode } catch { } }
      if ($code -eq 400 -or $code -eq 413) {
        # Die Seite lehnt diesen Scan ab; ein neuer Versuch ändert daran nichts. Einmal melden, dann erledigt.
        Write-Protokoll ("{0}: Scan abgelehnt, wird nicht erneut geschickt: {1}" -f $scan.Art, (Get-Fehlertext $_))
        $sent.Value = @($sent.Value) + $id
        Save-Zustand $sent.Value
      } else {
        Write-Protokoll ("{0}: Senden fehlgeschlagen, neuer Versuch in 60 s: {1}" -f $scan.Art, (Get-Fehlertext $_))
        $ok = $false
      }
    }
  }
  return $ok
}

function Read-Konfig {
  if (-not (Test-Path $Konfig)) { throw "Keine Konfiguration: $Konfig fehlt. Erst einrichten.ps1 ausführen." }
  $config = Get-Content $Konfig -Raw -Encoding UTF8 | ConvertFrom-Json
  if (-not $config.url -or $config.url -notmatch '^https?://') { throw "config.json: url fehlt (https://...)." }
  if (-not $config.token -or $config.token.Length -lt 20) { throw "config.json: token fehlt oder ist kürzer als 20 Zeichen." }
  if (-not $config.wow -or -not (Test-Path $config.wow)) { throw ("config.json: WoW-Ordner nicht gefunden: {0}" -f $config.wow) }
  return $config
}

function Get-Dateien($config) {
  return @(Get-ChildItem -Path (Join-Path $config.wow "WTF\Account\*\SavedVariables\EldoUI.lua") -ErrorAction SilentlyContinue)
}

# Wird das Skript nur geladen (. .\ah-uploader.ps1 in den Tests), läuft nichts weiter.
if ($MyInvocation.InvocationName -eq '.') { return }

if ($PSVersionTable.PSVersion.Major -lt 6) {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
}

$config = Read-Konfig
$sent = Read-Zustand

if ($Einmal) {
  $all = $true
  foreach ($file in Get-Dateien $config) {
    if (-not (Invoke-Datei $config $file.FullName ([ref]$sent))) { $all = $false }
  }
  if ($all) { exit 0 } else { exit 1 }
}

# Nur ein Uploader auf einmal (Aufgabenplanung und von Hand gestartet).
$mutex = New-Object System.Threading.Mutex($false, "Local\wow-auktionen-uploader")
if (-not $mutex.WaitOne(0)) {
  Write-Host "Der Uploader läuft schon."
  exit 0
}

Write-Protokoll ("Uploader gestartet; schaut alle {0} s nach {1}." -f $Takt, (Join-Path $config.wow "WTF\Account\*\SavedVariables\EldoUI.lua"))
# Pro Datei: Stand (Zeit und Größe), seit wann er gleich ist, und ob er erledigt ist.
$files = @{}
while ($true) {
  foreach ($file in Get-Dateien $config) {
    $file.Refresh()
    $mark = "{0}|{1}" -f $file.LastWriteTimeUtc.Ticks, $file.Length
    $entry = $files[$file.FullName]
    if (-not $entry -or $entry.Mark -ne $mark) {
      $files[$file.FullName] = @{ Mark = $mark; Since = Get-Date; Done = $false; Retry = [DateTime]::MinValue }
      continue
    }
    # Erst lesen, wenn WoW seit 2 s nichts mehr geändert hat; nach einem Fehler in 60 s wieder.
    if (-not $entry.Done -and ((Get-Date) - $entry.Since).TotalSeconds -ge 2 -and (Get-Date) -ge $entry.Retry) {
      try {
        $config = Read-Konfig
      } catch {
        Write-Protokoll $_.Exception.Message
      }
      if (Invoke-Datei $config $file.FullName ([ref]$sent)) {
        $entry.Done = $true
      } else {
        $entry.Retry = (Get-Date).AddSeconds(60)
      }
    }
  }
  Start-Sleep -Seconds $Takt
}
