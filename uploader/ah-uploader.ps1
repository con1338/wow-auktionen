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
# Data.lua ist Lua-Code, den das Spiel ausführt: Geschrieben wird sie nur, wenn die ganze Datei Zeile für Zeile
# dem Vertrag entspricht (Test-Marktdaten); die Adresse muss https sein (http nur für localhost).
#
# config.json (neben diesem Skript, nie im Repo; einrichten.ps1 legt sie an):
#   { "url": "https://auktionen.<deine-domain>", "token": "...", "wow": "D:\\games\\world of warcraft\\_forever_",
#     "marktdaten": true, "hinweise": true }
# "hinweise": die Hinweise der Musterauswertung (Muster nach Wochentag, Uhrzeit, Haus …) kommen mit in Data.lua
# (GET /api/addon-data?hints=1); conUI zeigt sie im Tooltip. Ohne Angabe an.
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

# Der HTTP-Status aus einem Fehler von Invoke-RestMethod; 0, wenn keine Antwort kam (Netz, Zeitlimit).
function Get-HttpStatus($err) {
  if ($err.Exception.Response) { try { return [int]$err.Exception.Response.StatusCode } catch { } }
  return 0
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
      $code = Get-HttpStatus $_
      $fehler = Get-Fehlertext $_
      if ($code -eq 403 -and $fehler -match 'Lesezugang') {
        # Der Server sagt: Lese-Token (Freunde), der darf nichts hochladen. Nicht jede Minute neu versuchen.
        Write-Protokoll ("{0}: Der Token ist ein Lesezugang und darf keine Scans hochladen; nur die Marktdaten werden geholt." -f $scan.Art)
        $sent.Value = @($sent.Value) + $id
        Save-Zustand $sent.Value
      } elseif ($code -eq 403) {
        # Ein anderes 403 (z. B. Cloudflare Access oder eine Firewall vor der Seite): der Scan bleibt offen.
        Write-Protokoll ("{0}: Die Seite verweigert den Upload (403, nicht von der App; Cloudflare Access oder Firewall?), neuer Versuch in 60 s: {1}" -f $scan.Art, $fehler)
        $ok = $false
      } elseif ($code -eq 400 -or $code -eq 413) {
        # Die Seite lehnt diesen Scan ab; ein neuer Versuch ändert daran nichts. Einmal melden, dann erledigt.
        Write-Protokoll ("{0}: Scan abgelehnt, wird nicht erneut geschickt: {1}" -f $scan.Art, $fehler)
        $sent.Value = @($sent.Value) + $id
        Save-Zustand $sent.Value
      } else {
        Write-Protokoll ("{0}: Senden fehlgeschlagen, neuer Versuch in 60 s: {1}" -f $scan.Art, $fehler)
        $ok = $false
      }
    }
  }
  return $ok
}

# Die Adresse der Seite: nur https, damit niemand unterwegs Scans mitliest oder die Marktdaten (Lua-Code fürs Spiel)
# verfälscht. http nur für localhost/127.0.0.1 (Tests, ein Server auf demselben PC).
function Test-Adresse([string]$url) {
  if (-not $url) { return $false }
  if ($url -match '^https://[^/\s]+') { return $true }
  return $url -match '^http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?(/|$)'
}

function Read-Konfig {
  if (-not (Test-Path $Konfig)) { throw "Keine Konfiguration: $Konfig fehlt. Erst einrichten.ps1 ausführen." }
  $config = Get-Content $Konfig -Raw -Encoding UTF8 | ConvertFrom-Json
  if (-not (Test-Adresse $config.url)) { throw "config.json: url fehlt oder ist nicht https://... (http nur für localhost)." }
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
# Format 1 nach dem Vertrag von conUI (docs/wiki/auction-market-data.md im conUI-Repo, „Byte-exact rules“, Commit
# f53674b): erste Zeile „-- EldoUI_MarketData 1 <etag>“, letzte Zeile „-- end“. Der Platzhalter, den conUI mitliefert,
# hat als erste Zeile „-- EldoUI_MarketData 1 placeholder“ und keine Häuser; liegt er da, wird die Datei neu geschrieben.
$MarktKopfMuster = '^-- EldoUI_MarketData 1 ([A-Za-z0-9._-]+)$'
$MarktPlatzhalter = 'placeholder'
$MarktTakt = 10          # Minuten zwischen zwei Abfragen (mit ETag; ändert sich nichts, kommt nur „unverändert“)
$MarktPauseNetz = 10     # Minuten nach einem Netzfehler (Server nicht erreichbar)
$MarktPauseFehler = 60   # Minuten nach einer Fehlerantwort (4xx/5xx) oder einer verworfenen Datei
$MarktPauseAus = 360     # Minuten, wenn der Server keine Marktdaten anbietet (404/501)
$MarktPauseSchreiben = 15
# Obergrenzen (echte Dateien: etwa 1,7 MB, 3 Häuser, je bis 7.500 Zeilen). Größer bricht schon der Download ab.
$MarktMaxBytes = 8MB
$MarktMaxHaeuser = 16
$MarktMaxZeilen = 50000

# Die ganze Datei als ein Muster, streng nach dem Vertrag. Data.lua ist Lua-Code, den das Spiel beim Login ausführt;
# was hier durchgeht, kann nur Zahlen, Hausschlüssel aus harmlosen Zeichen und lange Strings aus Ziffern und Kommas
# enthalten. Atomare Gruppen (?>…): kein Zurückverfolgen über zehntausende Zeilen, wenn etwas nicht passt.
$MarktZahl = '(?:0|[1-9][0-9]*)'
$MarktFeld = '(?:0|[1-9][0-9]*)?'
$MarktSchluessel = '[A-Za-z0-9 ._''-]+ - (?:Alliance|Horde|Neutral)'
$MarktZeile = '[1-9][0-9]*(?:,' + $MarktFeld + '){3}(?:,' + $MarktFeld + '){0,14}\n'
$MarktHaus = '\t\t\{ key = "(?<key>' + $MarktSchluessel + ')", at = (?<at>' + $MarktZahl + '), day = (?<day>' + $MarktZahl +
  '), items = (?<items>' + $MarktZahl + '), data = \[\[\n(?<data>(?>(?:' + $MarktZeile + ')*))\]\] \},\n'
# Freiwillig danach die Hinweise der Musterauswertung (nur mit ?hints=1): je Haus Zeilen id,art,a,b,urteil,gewinn.
$MarktHinweisZeile = '[1-9][0-9]*,[1-5],' + $MarktZahl + ',' + $MarktZahl + ',[1-3],' + $MarktFeld + '\n'
$MarktHinweisHaus = '\t\t\{ key = "(?<hkey>' + $MarktSchluessel + ')", run = ' + $MarktZahl + ', data = \[\[\n(?>(?:' + $MarktHinweisZeile + ')*)\]\] \},\n'
$MarktMuster = New-Object System.Text.RegularExpressions.Regex(
  ('\A-- EldoUI_MarketData 1 (?<tag>[A-Za-z0-9._-]+)\nEldoUI_MarketData = \{\n\tversion = 1,\n\tmade = ' + $MarktZahl +
   ',\n\tdays = 14,\n\thouses = \{\n(?>(?:' + $MarktHaus + ')*)\t\},\n(?:\thints = \{\n(?>(?:' + $MarktHinweisHaus + ')*)\t\},\n)?\}\n-- end\n\z'),
  [System.Text.RegularExpressions.RegexOptions]::CultureInvariant, [TimeSpan]::FromSeconds(20))
# Vorprüfungen, beide linear in der Dateigröße: ein verbotenes Zeichen; eine Zeile über 200 Zeichen (nur ab
# Zeilenanfängen gesucht, nicht ab jedem Zeichen).
$MarktZeichenMuster = New-Object System.Text.RegularExpressions.Regex('[^\t\n\x20-\x7E]',
  [System.Text.RegularExpressions.RegexOptions]::CultureInvariant, [TimeSpan]::FromSeconds(20))
$MarktLangMuster = New-Object System.Text.RegularExpressions.Regex('^[^\n]{201}',
  ([System.Text.RegularExpressions.RegexOptions]::CultureInvariant -bor [System.Text.RegularExpressions.RegexOptions]::Multiline),
  [TimeSpan]::FromSeconds(20))

function Test-MarktdatenAn($config) {
  # Ohne Angabe an; aus mit "marktdaten": false.
  return -not ($config.PSObject.Properties.Name -contains "marktdaten" -and $config.marktdaten -eq $false)
}

function Test-HinweiseAn($config) {
  # Hinweise der Musterauswertung in Data.lua: ohne Angabe an; aus mit "hinweise": false.
  return -not ($config.PSObject.Properties.Name -contains "hinweise" -and $config.hinweise -eq $false)
}

function Get-MarktOrdner($config) { return [System.IO.Path]::Combine($config.wow, "Interface", "AddOns", "EldoUI_MarketData") }

# Der ETag aus der ersten Zeile eines Data.lua-Textes; $null, wenn die Zeile nicht passt oder es der Platzhalter ist.
function Get-MarktEtag([string]$text) {
  $first = ($text -split "`n", 2)[0]
  $m = [regex]::Match($first, $MarktKopfMuster)
  if (-not $m.Success -or $m.Groups[1].Value -eq $MarktPlatzhalter) { return $null }
  return $m.Groups[1].Value
}

# Prüft eine heruntergeladene Data.lua (die Bytes) gegen den ganzen Vertrag. Gibt den Grund zurück, warum sie nicht
# taugt, sonst $null.
function Test-Marktdaten([byte[]]$bytes) {
  if (-not $bytes -or $bytes.Length -eq 0) { return "leer" }
  if ($bytes.Length -gt $MarktMaxBytes) { return ("größer als {0} MB" -f ($MarktMaxBytes / 1MB)) }
  # latin1: jedes Byte ein Zeichen, so fallen BOM, UTF-8, NUL und CR auf.
  $text = [System.Text.Encoding]::GetEncoding(28591).GetString($bytes)
  try {
    if ($MarktZeichenMuster.IsMatch($text)) { return "Zeichen außerhalb von ASCII, CR oder Steuerzeichen" }
    if ($MarktLangMuster.IsMatch($text)) { return "Zeile länger als 200 Zeichen" }
  } catch [System.Text.RegularExpressions.RegexMatchTimeoutException] {
    return "Prüfung dauert zu lange"
  }
  $first = ($text -split "`n", 2)[0]
  $head = [regex]::Match($first, $MarktKopfMuster)
  if (-not $head.Success) { return "unbekannte erste Zeile" }
  if ($head.Groups[1].Value -eq $MarktPlatzhalter) { return "Platzhalter" }
  if (-not $text.EndsWith("`n-- end`n", [System.StringComparison]::Ordinal)) { return "unvollständig (letzte Zeile ist nicht -- end)" }
  try {
    $m = $MarktMuster.Match($text)
  } catch [System.Text.RegularExpressions.RegexMatchTimeoutException] {
    return "Prüfung dauert zu lange"
  }
  if (-not $m.Success) { return "Aufbau entspricht nicht dem Vertrag (Format 1)" }
  $items = $m.Groups["items"].Captures
  $data = $m.Groups["data"].Captures
  if ($items.Count -gt $MarktMaxHaeuser) { return ("{0} Häuser, höchstens {1}" -f $items.Count, $MarktMaxHaeuser) }
  for ($i = 0; $i -lt $items.Count; $i++) {
    $n = $data[$i].Value.Split([char]10).Length - 1
    if ($n -gt $MarktMaxZeilen) { return ("{0} Zeilen bei {1}, höchstens {2}" -f $n, $m.Groups["key"].Captures[$i].Value, $MarktMaxZeilen) }
    if ([long]$items[$i].Value -ne $n) { return ("items = {0}, aber {1} Zeilen bei {2}" -f $items[$i].Value, $n, $m.Groups["key"].Captures[$i].Value) }
  }
  return $null
}

# Der ETag der Data.lua auf der Platte, wenn sie von uns ist. Fehlt sie oder liegt der Platzhalter von conUI da
# (nach einem conUI-Update): $null, dann wird sie ohne If-None-Match neu geholt.
function Get-MarktdateiEtag([string]$path) {
  if (-not [System.IO.File]::Exists($path)) { return $null }
  try {
    $fs = [System.IO.File]::Open($path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]'ReadWrite, Delete')
    try {
      $buf = New-Object byte[] 256
      $n = $fs.Read($buf, 0, $buf.Length)
    } finally { $fs.Dispose() }
    return Get-MarktEtag ([System.Text.Encoding]::UTF8.GetString($buf, 0, $n))
  } catch { return $null }
}

# Schreibt erst eine Datei daneben (Data.lua.neu, eine liegengebliebene wird überschrieben) und ersetzt dann: Ein
# Abbruch hinterlässt nie eine halbe Data.lua. Bei einem Fehler wird die .neu-Datei weggeräumt.
# [NullString]::Value statt $null: PowerShell machte aus $null für den string-Parameter "" (ArgumentException).
function Write-DateiAtomar([string]$path, [byte[]]$bytes) {
  $tmp = $path + ".neu"
  try {
    [System.IO.File]::WriteAllBytes($tmp, $bytes)
    if ([System.IO.File]::Exists($path)) { [System.IO.File]::Replace($tmp, $path, [NullString]::Value) }
    else { [System.IO.File]::Move($tmp, $path) }
  } catch {
    $err = $_
    try { if ([System.IO.File]::Exists($tmp)) { [System.IO.File]::Delete($tmp) } } catch { }
    throw $err
  }
}

# GET /api/addon-data mit If-None-Match, ohne Weiterleitungen zu folgen. Gibt @{ Status; Bytes } zurück (Bytes nur bei
# 200; ZuGross statt Bytes über $MarktMaxBytes). Wirft nur, wenn keine
# Antwort kam (Netz, Zeitlimit).
function Get-Marktdaten($config, [string]$etag) {
  $query = if (Test-HinweiseAn $config) { "?hints=1" } else { "" }
  $req = [System.Net.HttpWebRequest]::Create($config.url.TrimEnd("/") + "/api/addon-data" + $query)
  $req.Headers["Authorization"] = "Bearer " + $config.token
  if ($etag) { $req.Headers["If-None-Match"] = $etag }
  $req.UserAgent = "wow-auktionen-uploader/1"
  $req.Timeout = 120000
  $req.ReadWriteTimeout = 120000
  $req.AllowAutoRedirect = $false
  $req.AutomaticDecompression = [System.Net.DecompressionMethods]::GZip -bor [System.Net.DecompressionMethods]::Deflate
  try {
    $res = $req.GetResponse()
  } catch {
    $ex = $_.Exception
    while ($ex.InnerException -and -not ($ex -is [System.Net.WebException])) { $ex = $ex.InnerException }
    if ($ex -is [System.Net.WebException] -and $ex.Response) {
      $code = [int]$ex.Response.StatusCode
      $ex.Response.Dispose()
      return @{ Status = $code }
    }
    throw $ex.Message
  }
  try {
    $code = [int]$res.StatusCode
    if ($code -ne 200) { return @{ Status = $code } }
    # Höchstens $MarktMaxBytes lesen (nach dem Entpacken); mehr bricht ab, statt alles in den Speicher zu holen.
    if ($res.ContentLength -gt $MarktMaxBytes) { return @{ Status = $code; ZuGross = $true } }
    $stream = $res.GetResponseStream()
    $ms = New-Object System.IO.MemoryStream
    $buf = New-Object byte[] 65536
    while (($n = $stream.Read($buf, 0, $buf.Length)) -gt 0) {
      if ($ms.Length + $n -gt $MarktMaxBytes) { return @{ Status = $code; ZuGross = $true } }
      $ms.Write($buf, 0, $n)
    }
    return @{ Status = $code; Bytes = $ms.ToArray() }
  } finally { $res.Dispose() }
}

$script:MarktOrdnerGemeldet = $false
$script:MarktLetzteMeldung = ""

# Protokolliert eine Meldung zu den Marktdaten nur, wenn sie sich von der letzten unterscheidet (kein Spam).
function Write-MarktMeldung([string]$text) {
  if ($text -ne $script:MarktLetzteMeldung) { Write-Protokoll $text; $script:MarktLetzteMeldung = $text }
}

# Holt die Marktdaten und schreibt Data.lua, wenn sie neu sind oder die Datei nicht (mehr) von uns ist.
# Gibt @{ Ok; Minuten } zurück: ob es geklappt hat (auch „unverändert“ oder „Ordner fehlt“), und nach wie vielen
# Minuten der nächste Abruf kommt. Nach Fehlerantworten lange Pausen: Jeder volle Abruf kostet den Server etwas.
function Update-Marktdaten($config) {
  $dir = Get-MarktOrdner $config
  if (-not [System.IO.Directory]::Exists($dir)) {
    if (-not $script:MarktOrdnerGemeldet) {
      Write-Protokoll "Marktdaten: Der Ordner Interface\AddOns\EldoUI_MarketData fehlt (er kommt mit conUI). Data.lua wird geschrieben, sobald er da ist."
      $script:MarktOrdnerGemeldet = $true
    }
    return @{ Ok = $true; Minuten = $MarktTakt }
  }
  $script:MarktOrdnerGemeldet = $false
  $file = [System.IO.Path]::Combine($dir, "Data.lua")
  # Der ETag steht in der ersten Zeile der Datei. Platzhalter oder keine Datei: ohne If-None-Match holen.
  $etag = Get-MarktdateiEtag $file
  try {
    $r = Get-Marktdaten $config $(if ($etag) { '"' + $etag + '"' } else { $null })
  } catch {
    Write-MarktMeldung ("Marktdaten: Abruf fehlgeschlagen ({0}); Data.lua bleibt, neuer Versuch in {1} min." -f $_, $MarktPauseNetz)
    return @{ Ok = $false; Minuten = $MarktPauseNetz }
  }
  if ($r.Status -eq 304) { $script:MarktLetzteMeldung = ""; return @{ Ok = $true; Minuten = $MarktTakt } }
  if ($r.Status -eq 404 -or $r.Status -eq 501) {
    Write-MarktMeldung ("Marktdaten: auf diesem Server nicht verfügbar (HTTP {0}; Adresse in config.json prüfen); neuer Versuch in {1} Std." -f $r.Status, ($MarktPauseAus / 60))
    return @{ Ok = $false; Minuten = $MarktPauseAus }
  }
  if ($r.Status -ne 200) {
    $why = if ($r.Status -eq 401 -or $r.Status -eq 403) { "Token nicht angenommen oder Zugang gesperrt" }
      elseif ($r.Status -ge 300 -and $r.Status -lt 400) { "Weiterleitung, nicht gefolgt; Cloudflare Access ohne Bypass-Regel?" }
      else { "Fehler beim Server" }
    Write-MarktMeldung ("Marktdaten: HTTP {0} ({1}); Data.lua bleibt, neuer Versuch in {2} min." -f $r.Status, $why, $MarktPauseFehler)
    return @{ Ok = $false; Minuten = $MarktPauseFehler }
  }
  $why = if ($r.ZuGross) { "größer als {0} MB, Download abgebrochen" -f ($MarktMaxBytes / 1MB) } else { Test-Marktdaten $r.Bytes }
  if ($why) {
    Write-MarktMeldung ("Marktdaten: Antwort verworfen ({0}); Data.lua bleibt, wie sie ist; neuer Versuch in {1} min." -f $why, $MarktPauseFehler)
    return @{ Ok = $false; Minuten = $MarktPauseFehler }
  }
  try {
    Write-DateiAtomar $file $r.Bytes
  } catch {
    Write-MarktMeldung ("Marktdaten: Kann Data.lua nicht schreiben: {0}" -f $_.Exception.Message)
    return @{ Ok = $false; Minuten = $MarktPauseSchreiben }
  }
  $script:MarktLetzteMeldung = ""
  Write-Protokoll ("Marktdaten: Data.lua geschrieben ({0:N0} KB). In WoW mit /reload laden." -f ($r.Bytes.Length / 1KB))
  return @{ Ok = $true; Minuten = $MarktTakt }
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
  if ((Test-MarktdatenAn $config) -and -not (Update-Marktdaten $config).Ok) { $all = $false }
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
  # Nach einem Fehler die Pause, die Update-Marktdaten nennt (10 min bis 6 Std.), auch für den Blick.
  if (Test-MarktdatenAn $config) {
    $jetzt = Get-Date
    $fremd = $false
    if ($jetzt -ge $nextMarktBlick -and $jetzt -ge $marktSperre) {
      $nextMarktBlick = $jetzt.AddMinutes(1)
      $dir = Get-MarktOrdner $config
      $fremd = [System.IO.Directory]::Exists($dir) -and -not (Get-MarktdateiEtag ([System.IO.Path]::Combine($dir, "Data.lua")))
    }
    if ($jetzt -ge $nextMarkt -or $fremd) {
      $r = Update-Marktdaten $config
      $nextMarkt = $jetzt.AddMinutes($r.Minuten)
      if (-not $r.Ok) { $marktSperre = $nextMarkt }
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
