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
# Außerdem holt er etwa alle 10 Minuten die Marktdaten fürs Addon (GET <url>/api/addon-data, mit ETag, meist
# nur ein kurzes „unverändert“) und schreibt sie nach <wow>\Interface\AddOns\EldoUI_MarketData\Data.lua. conUI
# liest sie beim Login bzw. nach /reload. Geht auch mit einem Lese-Token (Freunde): dann nur die Marktdaten.
#
# config.json (neben diesem Skript, nie im Repo; einrichten.ps1 legt sie an):
#   { "url": "https://auktionen.<deine-domain>", "token": "...", "wow": "D:\\games\\world of warcraft\\_forever_",
#     "marktdaten": true }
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
      if ($code -eq 403) {
        # Ein Lese-Token darf nichts hochladen (Freunde). Nicht jede Minute neu versuchen.
        Write-Protokoll ("{0}: Der Token ist ein Lesezugang und darf keine Scans hochladen; nur die Marktdaten werden geholt." -f $scan.Art)
        $sent.Value = @($sent.Value) + $id
        Save-Zustand $sent.Value
      } elseif ($code -eq 400 -or $code -eq 413) {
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

# ---------------------------------------------------------------------------
# Marktdaten fürs Addon (EldoUI_MarketData\Data.lua)
# ---------------------------------------------------------------------------
# Format 1 nach dem Vertrag von conUI (docs/wiki/auction-market-data.md im conUI-Repo): erste Zeile
# „-- EldoUI_MarketData 1 <etag>“, letzte Zeile „-- end“. Der Platzhalter, den conUI mitliefert, hat als erste Zeile
# „-- EldoUI_MarketData 1 placeholder“ und keine Häuser; liegt er da, wird die Datei neu geschrieben.
$MarktKopfMuster = '^-- EldoUI_MarketData 1 (\S+)\r?$'
$MarktPlatzhalter = 'placeholder'
$MarktMinZeichen = 100
$MarktTakt = 10   # Minuten zwischen zwei Abfragen (mit ETag; ändert sich nichts, kommt nur „unverändert“)

function Test-MarktdatenAn($config) {
  # Ohne Angabe an; aus mit "marktdaten": false.
  return -not ($config.PSObject.Properties.Name -contains "marktdaten" -and $config.marktdaten -eq $false)
}

function Get-MarktOrdner($config) { return Join-Path $config.wow "Interface\AddOns\EldoUI_MarketData" }

# Der ETag aus der ersten Zeile eines Data.lua-Textes; $null, wenn die Zeile nicht passt oder es der Platzhalter ist.
function Get-MarktEtag([string]$text) {
  $first = ($text -split "`n", 2)[0]
  $m = [regex]::Match($first, $MarktKopfMuster)
  if (-not $m.Success -or $m.Groups[1].Value -eq $MarktPlatzhalter) { return $null }
  return $m.Groups[1].Value
}

# Prüft eine heruntergeladene Data.lua. Gibt den Grund zurück, warum sie nicht taugt, sonst $null.
function Test-Marktdaten([string]$text) {
  if ($text.Length -lt $MarktMinZeichen) { return ("zu kurz ({0} Zeichen)" -f $text.Length) }
  if (-not (Get-MarktEtag $text)) { return "unbekannte erste Zeile" }
  if ($text -notmatch '(?m)^\tversion = 1,\r?$') { return "unbekannte Version" }
  if (-not ($text.EndsWith("`n-- end`n") -or $text.EndsWith("`n-- end"))) { return "unvollständig (letzte Zeile ist nicht -- end)" }
  return $null
}

# Der ETag der Data.lua auf der Platte, wenn sie von uns ist. Fehlt sie oder liegt der Platzhalter von conUI da
# (nach einem conUI-Update): $null, dann wird sie ohne If-None-Match neu geholt.
function Get-MarktdateiEtag([string]$path) {
  if (-not (Test-Path $path)) { return $null }
  try {
    $fs = [System.IO.File]::Open($path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]'ReadWrite, Delete')
    try {
      $buf = New-Object byte[] 256
      $n = $fs.Read($buf, 0, $buf.Length)
    } finally { $fs.Dispose() }
    return Get-MarktEtag ([System.Text.Encoding]::UTF8.GetString($buf, 0, $n))
  } catch { return $null }
}

# Schreibt erst eine Datei daneben und ersetzt dann: Ein Abbruch hinterlässt nie eine halbe Data.lua.
function Write-DateiAtomar([string]$path, [byte[]]$bytes) {
  $tmp = $path + ".neu"
  [System.IO.File]::WriteAllBytes($tmp, $bytes)
  if (Test-Path $path) { [System.IO.File]::Replace($tmp, $path, $null) } else { [System.IO.File]::Move($tmp, $path) }
}

# GET /api/addon-data mit If-None-Match. Gibt @{ Status; Etag; Bytes } zurück (Status 304 ohne Bytes).
function Get-Marktdaten($config, [string]$etag) {
  $req = [System.Net.HttpWebRequest]::Create($config.url.TrimEnd("/") + "/api/addon-data")
  $req.Headers["Authorization"] = "Bearer " + $config.token
  if ($etag) { $req.Headers["If-None-Match"] = $etag }
  $req.UserAgent = "wow-auktionen-uploader/1"
  $req.Timeout = 120000
  $req.ReadWriteTimeout = 120000
  $req.AutomaticDecompression = [System.Net.DecompressionMethods]::GZip -bor [System.Net.DecompressionMethods]::Deflate
  try {
    $res = $req.GetResponse()
  } catch {
    $ex = $_.Exception
    while ($ex.InnerException -and -not ($ex -is [System.Net.WebException])) { $ex = $ex.InnerException }
    if ($ex -is [System.Net.WebException] -and $ex.Response -and [int]$ex.Response.StatusCode -eq 304) {
      $ex.Response.Dispose()
      return @{ Status = 304 }
    }
    if ($ex -is [System.Net.WebException] -and $ex.Response) { throw ("HTTP {0}" -f [int]$ex.Response.StatusCode) }
    throw $ex.Message
  }
  try {
    $ms = New-Object System.IO.MemoryStream
    $res.GetResponseStream().CopyTo($ms)
    return @{ Status = [int]$res.StatusCode; Etag = $res.Headers["ETag"]; Bytes = $ms.ToArray() }
  } finally { $res.Dispose() }
}

$script:MarktOrdnerGemeldet = $false
$script:MarktLetzterFehler = ""

# Holt die Marktdaten und schreibt Data.lua, wenn sie neu sind oder die Datei nicht (mehr) von uns ist.
# Gibt $true zurück, wenn es geklappt hat (auch „unverändert“ oder „Ordner fehlt“).
function Update-Marktdaten($config, [ref]$sent) {
  $dir = Get-MarktOrdner $config
  if (-not (Test-Path $dir)) {
    if (-not $script:MarktOrdnerGemeldet) {
      Write-Protokoll "Marktdaten: Der Ordner Interface\AddOns\EldoUI_MarketData fehlt (er kommt mit conUI). Data.lua wird geschrieben, sobald er da ist."
      $script:MarktOrdnerGemeldet = $true
    }
    return $true
  }
  $script:MarktOrdnerGemeldet = $false
  $file = Join-Path $dir "Data.lua"
  # Der ETag steht in der ersten Zeile der Datei. Platzhalter oder keine Datei: ohne If-None-Match holen.
  $etag = Get-MarktdateiEtag $file
  try {
    $r = Get-Marktdaten $config $(if ($etag) { '"' + $etag + '"' } else { $null })
  } catch {
    $msg = "Marktdaten: Abruf fehlgeschlagen ({0}); Data.lua bleibt, neuer Versuch später." -f $_
    if ($msg -ne $script:MarktLetzterFehler) { Write-Protokoll $msg; $script:MarktLetzterFehler = $msg }
    return $false
  }
  $script:MarktLetzterFehler = ""
  if ($r.Status -eq 304) { return $true }
  $text = (New-Object System.Text.UTF8Encoding($false)).GetString($r.Bytes)
  $why = Test-Marktdaten $text
  if ($why) {
    Write-Protokoll ("Marktdaten: Antwort verworfen ({0}); Data.lua bleibt, wie sie ist." -f $why)
    return $false
  }
  try {
    Write-DateiAtomar $file $r.Bytes
  } catch {
    Write-Protokoll ("Marktdaten: Kann Data.lua nicht schreiben: {0}" -f $_.Exception.Message)
    return $false
  }
  Write-Protokoll ("Marktdaten: Data.lua geschrieben ({0:N0} KB). In WoW mit /reload laden." -f ($r.Bytes.Length / 1KB))
  return $true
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
  if ((Test-MarktdatenAn $config) -and -not (Update-Marktdaten $config ([ref]$sent))) { $all = $false }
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
$nextMarkt = Get-Date
$nextMarktBlick = Get-Date
$marktSperre = Get-Date
while ($true) {
  # Marktdaten: alle $MarktTakt Minuten (mit ETag), und jede Minute ein Blick, ob conUI die Datei ersetzt hat.
  # Nach einem Fehler 5 Minuten Pause, auch für den Blick (kein Protokoll-Spam).
  if (Test-MarktdatenAn $config) {
    $jetzt = Get-Date
    $fremd = $false
    if ($jetzt -ge $nextMarktBlick -and $jetzt -ge $marktSperre) {
      $nextMarktBlick = $jetzt.AddMinutes(1)
      $dir = Get-MarktOrdner $config
      $fremd = (Test-Path $dir) -and -not (Get-MarktdateiEtag (Join-Path $dir "Data.lua"))
    }
    if ($jetzt -ge $nextMarkt -or $fremd) {
      if (Update-Marktdaten $config ([ref]$sent)) {
        $nextMarkt = $jetzt.AddMinutes($MarktTakt)
      } else {
        $nextMarkt = $jetzt.AddMinutes(5)
        $marktSperre = $nextMarkt
      }
    }
  }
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
