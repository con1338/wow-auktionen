# Tests für den Uploader (ah-uploader.ps1), ohne Netz. Läuft mit Windows PowerShell 5.1 und mit pwsh (auch Linux).
#   powershell -NoProfile -ExecutionPolicy Bypass -File tests\uploader.test.ps1
#   pwsh -NoProfile -File tests/uploader.test.ps1
# Prüft: Lua-Strings wie WoW sie schreibt (\" \\ \n \ddd, Umlaute roh), LF und CRLF, der Block steht
# zwischen anderen Variablen, mehrere Häuser, kein Block, ein abgeschnittener Block; das Protokoll ohne Kontoordner;
# die Adresse (nur https); die Prüfung der Data.lua (Beispiel und Renderer-Datei angenommen, jede Datei in
# tests/fixtures/marketdata-bad abgelehnt) und ihre Obergrenzen; atomares Schreiben; Update-Marktdaten mit nachgebautem
# Abruf (auch 302 und zu groß); 403 beim Upload (nur die Meldung des Servers heißt Lesezugang); einrichten.ps1 -Autostart
# (Vergleich mit der bestehenden Aufgabe, Zugriff verweigert, der Uploader bleibt nie gestoppt zurück).
$ErrorActionPreference = "Stop"
. ([System.IO.Path]::Combine($PSScriptRoot, "..", "uploader", "ah-uploader.ps1"))

$script:passed = 0
$script:failed = 0
function Check([string]$name, [bool]$ok, $detail) {
  if ($ok) { $script:passed++ } else { $script:failed++; Write-Host "FAIL $name $(if ($null -ne $detail) { ': ' + $detail })" }
}

$bs = [char]92  # Backslash
$q = [char]34   # Anführungszeichen
function Lua([string]$text) {
  # So schreibt WoW einen String: Backslash und Anführungszeichen mit Backslash, Zeilenumbruch als \n.
  return $q + $text.Replace("$bs", "$bs$bs").Replace("$q", "$bs$q").Replace("`n", "$bs" + "n") + $q
}

Check "lua: plain" ((ConvertFrom-LuaString "abc") -eq "abc")
Check "lua: quote" ((ConvertFrom-LuaString ("a" + $bs + $q + "b")) -eq ("a" + $q + "b"))
Check "lua: backslash" ((ConvertFrom-LuaString ("a" + $bs + $bs + "u0009")) -eq ("a" + $bs + "u0009"))
Check "lua: newline" ((ConvertFrom-LuaString ("a" + $bs + "nb")) -eq "a`nb")
Check "lua: decimal" ((ConvertFrom-LuaString ("a" + $bs + "065")) -eq "aA")

$nameOdd = 'Odd "Name"' + $bs + "u0009X"   # so steht ein Name mit Tab im JSON (conUI escaped ihn als \u0009)
$jsonN = '{"v":1,"house":"Region-PvE - Neutral","kind":"Neutral","at":1796842371,"listings":3,"items":[[2589,"Leinenstoff",1,40,30,3],[3820,"Würgetang",1,75,1,1],[9999,"' +
  $nameOdd.Replace("$q", "$bs$q") + '",3,4800,2,2]]}'
$jsonH = '{"v":1,"house":"Region-PvE - Horde","kind":"Horde","at":1796890108,"listings":1,"items":[[2589,"Leinenstoff",1,55,2,1]]}'

$file = @(
  "EldoUIDB = {",
  '["auction"] = {',
  '["prices"] = {',
  "},",
  "},",
  "}",
  "EldoUIErrorsDB = {",
  ('["body"] = ' + (Lua "/run print(""Hallo"")`n") + ","),
  "}",
  "EldoUIAuctionExport = {",
  ('["Region-PvE - Neutral"] = ' + (Lua $jsonN) + ","),
  ('["Region-PvE - Horde"] = ' + (Lua $jsonH) + ","),
  "}",
  ""
)

foreach ($eol in "`n", "`r`n") {
  $label = if ($eol -eq "`n") { "LF" } else { "CRLF" }
  $text = $file -join $eol
  $scans = Get-ScanExporte $text
  Check "${label}: two houses" ($scans.Count -eq 2) $scans.Count
  $n = $scans | Where-Object { $_.Art -eq "Neutral" }
  Check "${label}: neutral header" ($n.Haus -eq "Region-PvE - Neutral" -and $n.Zeit -eq 1796842371) "$($n.Haus) $($n.Zeit)"
  Check "${label}: the JSON comes back exactly" ($n.Json -eq $jsonN) $n.Json
  $parsed = $n.Json | ConvertFrom-Json
  Check "${label}: umlauts" ($parsed.items[1][1] -eq "Würgetang") $parsed.items[1][1]
  Check "${label}: quotes and tab in a name" ($parsed.items[2][1] -eq ('Odd "Name"' + "`tX")) $parsed.items[2][1]
  $h = $scans | Where-Object { $_.Art -eq "Horde" }
  Check "${label}: horde" ($h.Json -eq $jsonH)
}

Check "no block: nothing" ((Get-ScanExporte (($file[0..8]) -join "`n")).Count -eq 0)
Check "cut off: nothing" ((Get-ScanExporte (($file[0..10]) -join "`n")).Count -eq 0)
Check "export = nil: nothing" ((Get-ScanExporte "EldoUIDB = {`n}`n").Count -eq 0)

# Das Protokoll nennt den Kontoordner nicht, auch wenn eine .NET-Meldung den ganzen Pfad enthält.
$Protokoll = Join-Path ([IO.Path]::GetTempPath()) ("ah-uploader-test-{0}.log" -f [guid]::NewGuid())
try {
  Write-Protokoll 'Kann EldoUI.lua nicht lesen: Zugriff auf "D:\wow\WTF\Account\GEHEIM123\SavedVariables\EldoUI.lua" verweigert.' 6>$null
  Write-Protokoll 'Uploader gestartet; schaut nach D:\wow\WTF\Account\*\SavedVariables\EldoUI.lua.' 6>$null
  $logText = Get-Content $Protokoll -Raw -Encoding UTF8
  Check "log: no account folder" ($logText -notmatch "GEHEIM123") $logText
  Check "log: the path stays readable" ($logText -match 'Account\\<Konto>\\SavedVariables' -and $logText -match 'Account\\\*\\SavedVariables') $logText
} finally {
  Remove-Item $Protokoll -ErrorAction SilentlyContinue
}

# ---------------------------------------------------------------------------
# Adresse: nur https, http nur für localhost
# ---------------------------------------------------------------------------
foreach ($u in "https://auktionen.example.org", "https://x.test/", "http://127.0.0.1:8787", "http://localhost", "http://localhost:8787/") {
  Check "address ok: $u" (Test-Adresse $u)
}
foreach ($u in "", "http://auktionen.example.org", "http://localhost.evil.org", "http://127.0.0.1.evil.org", "ftp://x", "https://", "auktionen.example.org") {
  Check "address refused: $u" (-not (Test-Adresse $u))
}

# ---------------------------------------------------------------------------
# Data.lua prüfen
# ---------------------------------------------------------------------------
$fixtures = [System.IO.Path]::Combine($PSScriptRoot, "fixtures")
foreach ($name in "marketdata-example.lua", "marketdata-render.lua", "marketdata-sample.lua", "marketdata-hints.lua") {
  $why = Test-Marktdaten ([System.IO.File]::ReadAllBytes([System.IO.Path]::Combine($fixtures, $name)))
  Check "market data accepted: $name" ($null -eq $why) $why
}
$badDir = [System.IO.Path]::Combine($fixtures, "marketdata-bad")
$bad = @(Get-ChildItem -LiteralPath $badDir -Filter "*.lua")
Check "market data: the bad files are there" ($bad.Count -ge 25) $bad.Count
foreach ($f in $bad) {
  $why = Test-Marktdaten ([System.IO.File]::ReadAllBytes($f.FullName))
  Check "market data refused: $($f.Name)" ($null -ne $why)
}
Check "market data refused: empty" ($null -ne (Test-Marktdaten ([byte[]]@())))
Check "hints: on without a setting" (Test-HinweiseAn ([pscustomobject]@{ url = "https://x.test" }))
Check "hints: off with false" (-not (Test-HinweiseAn ([pscustomobject]@{ hinweise = $false })))
Check "etag: from the head" ((Get-MarktEtag "-- EldoUI_MarketData 1 md1-14-7`nx") -eq "md1-14-7")
Check "etag: not the placeholder" ($null -eq (Get-MarktEtag "-- EldoUI_MarketData 1 placeholder`nx"))

# ---------------------------------------------------------------------------
# Obergrenzen: Größe, Häuser, Zeilen je Haus, Zeilenlänge
# ---------------------------------------------------------------------------
# Eine gültige Data.lua aus Häusern @( @{ Key; Lines } ).
function New-Marktdatei($houses) {
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append("-- EldoUI_MarketData 1 grenze`nEldoUI_MarketData = {`n`tversion = 1,`n`tmade = 1,`n`tdays = 14,`n`thouses = {`n")
  foreach ($h in $houses) {
    [void]$sb.Append(("`t`t{{ key = ""{0}"", at = 86400, day = 1, items = {1}, data = [[`n" -f $h.Key, $h.Lines.Count))
    foreach ($l in $h.Lines) { [void]$sb.Append($l).Append("`n") }
    [void]$sb.Append("]] },`n")
  }
  [void]$sb.Append("`t},`n}`n-- end`n")
  return (New-Object System.Text.ASCIIEncoding).GetBytes($sb.ToString())
}
$kinds = "Alliance", "Horde", "Neutral"
$houses16 = @(0..15 | ForEach-Object { @{ Key = ("Region-{0:D2} - {1}" -f $_, $kinds[$_ % 3]); Lines = @("2589,40,1,1,40") } })
Check "limits: 16 houses accepted" ($null -eq (Test-Marktdaten (New-Marktdatei $houses16))) (Test-Marktdaten (New-Marktdatei $houses16))
$houses17 = $houses16 + @(@{ Key = "Region-16 - Horde"; Lines = @("2589,40,1,1,40") })
Check "limits: 17 houses refused" ("$(Test-Marktdaten (New-Marktdatei $houses17))" -match 'Häuser')
$lines = New-Object string[] 50000
for ($i = 0; $i -lt $lines.Length; $i++) { $lines[$i] = "{0},40,1,1,40" -f ($i + 1) }
Check "limits: 50,000 lines accepted" ($null -eq (Test-Marktdaten (New-Marktdatei @(@{ Key = "Region-PvE - Horde"; Lines = $lines }))))
$lines = $lines + @("50001,40,1,1,40")
Check "limits: 50,001 lines refused" ("$(Test-Marktdaten (New-Marktdatei @(@{ Key = "Region-PvE - Horde"; Lines = $lines })))" -match 'Zeilen')
$line200 = "1,2,3,4," + ("9" * 192)
Check "limits: a line of 200 characters accepted" ($line200.Length -eq 200 -and $null -eq (Test-Marktdaten (New-Marktdatei @(@{ Key = "Region-PvE - Horde"; Lines = @($line200) }))))
Check "limits: a line of 201 characters refused" ("$(Test-Marktdaten (New-Marktdatei @(@{ Key = "Region-PvE - Horde"; Lines = @($line200 + "9") })))" -match '200 Zeichen')
$big = New-Object byte[] (8MB + 1)
Check "limits: over 8 MB refused" ("$(Test-Marktdaten $big)" -match 'MB')

# ---------------------------------------------------------------------------
# Atomar schreiben und Update-Marktdaten (Abruf nachgebaut)
# ---------------------------------------------------------------------------
$tmpRoot = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), "ah-uploader-markt-" + [guid]::NewGuid())
$Protokoll = [System.IO.Path]::Combine($tmpRoot, "uploader.log")
$ascii = New-Object System.Text.ASCIIEncoding
$example = [System.IO.File]::ReadAllBytes([System.IO.Path]::Combine($fixtures, "marketdata-example.lua"))
$render = [System.IO.File]::ReadAllBytes([System.IO.Path]::Combine($fixtures, "marketdata-render.lua"))
$placeholder = $ascii.GetBytes("-- EldoUI_MarketData 1 placeholder`nEldoUI_MarketData = nil`n-- end`n")
function Read-Text([string]$path) { return [System.IO.File]::ReadAllText($path) }
function Log-Count([string]$pattern) {
  if (-not [System.IO.File]::Exists($Protokoll)) { return 0 }
  return @([System.IO.File]::ReadAllLines($Protokoll) | Where-Object { $_ -match $pattern }).Count
}

# Der nachgebaute Abruf: merkt sich den If-None-Match und gibt $script:antwort zurück ("netz" wirft).
$script:abrufe = New-Object System.Collections.ArrayList
$script:antwort = $null
function Get-LetzterAbruf { return $script:abrufe[$script:abrufe.Count - 1] }
function Get-Marktdaten($config, [string]$etag) {
  [void]$script:abrufe.Add($etag)
  if ($script:antwort -eq "netz") { throw "Zeitüberschreitung" }
  return $script:antwort
}

try {
  [void][System.IO.Directory]::CreateDirectory($tmpRoot)
  # Write-DateiAtomar
  $file = [System.IO.Path]::Combine($tmpRoot, "Data.lua")
  Write-DateiAtomar $file $placeholder
  Check "atomic: first write without a file" ((Read-Text $file) -eq $ascii.GetString($placeholder))
  Write-DateiAtomar $file $example
  Check "atomic: replaces the placeholder" ((Read-Text $file) -eq $ascii.GetString($example))
  Check "atomic: no .neu left" (-not [System.IO.File]::Exists($file + ".neu"))
  [System.IO.File]::WriteAllText($file + ".neu", "alter Rest von einem Abbruch")
  Write-DateiAtomar $file $render
  Check "atomic: replaces an old file despite a leftover .neu" ((Read-Text $file) -eq $ascii.GetString($render))
  Check "atomic: the leftover .neu is gone" (-not [System.IO.File]::Exists($file + ".neu"))
  # Ziel ist ein Ordner: Schreiben scheitert, die .neu-Datei wird weggeräumt.
  $dirTarget = [System.IO.Path]::Combine($tmpRoot, "ordner.lua")
  [void][System.IO.Directory]::CreateDirectory($dirTarget)
  $threw = $false
  try { Write-DateiAtomar $dirTarget $example } catch { $threw = $true }
  Check "atomic: an error is thrown" $threw
  Check "atomic: after an error no .neu is left" (-not [System.IO.File]::Exists($dirTarget + ".neu"))

  # Update-Marktdaten
  $wow = [System.IO.Path]::Combine($tmpRoot, "wow")
  $config = [pscustomobject]@{ url = "https://x.test"; token = "test-token-0123456789-abcdefghij"; wow = $wow; marktdaten = $true }
  $r = Update-Marktdaten $config 6>$null
  Check "update: no folder is fine" ($r.Ok -and $r.Minuten -eq $MarktTakt -and $script:abrufe.Count -eq 0)
  Check "update: no folder is logged" ((Log-Count "Ordner .*EldoUI_MarketData fehlt") -eq 1)
  $dir = Get-MarktOrdner $config
  [void][System.IO.Directory]::CreateDirectory($dir)
  $data = [System.IO.Path]::Combine($dir, "Data.lua")

  $script:antwort = @{ Status = 200; Bytes = $example }
  $r = Update-Marktdaten $config 6>$null
  Check "update: first write without a file" ($r.Ok -and (Read-Text $data) -eq $ascii.GetString($example))
  Check "update: without a file no If-None-Match" ([string]::IsNullOrEmpty((Get-LetzterAbruf)))

  [System.IO.File]::WriteAllBytes($data, $placeholder)
  $script:antwort = @{ Status = 200; Bytes = $render }
  $r = Update-Marktdaten $config 6>$null
  Check "update: replaces the placeholder" ($r.Ok -and (Read-Text $data) -eq $ascii.GetString($render))
  Check "update: for the placeholder no If-None-Match" ([string]::IsNullOrEmpty((Get-LetzterAbruf)))

  $script:antwort = @{ Status = 200; Bytes = $example }
  $r = Update-Marktdaten $config 6>$null
  Check "update: replaces an old file" ($r.Ok -and (Read-Text $data) -eq $ascii.GetString($example))
  Check "update: sends the ETag of the file" ((Get-LetzterAbruf) -eq '"md1-14-42"') (Get-LetzterAbruf)

  $before = [System.IO.File]::GetLastWriteTimeUtc($data)
  Start-Sleep -Milliseconds 50
  $script:antwort = @{ Status = 304 }
  $r = Update-Marktdaten $config 6>$null
  Check "update: 304 writes nothing" ($r.Ok -and $r.Minuten -eq $MarktTakt -and [System.IO.File]::GetLastWriteTimeUtc($data) -eq $before -and (Read-Text $data) -eq $ascii.GetString($example))
  Check "update: 304 sends the ETag" ((Get-LetzterAbruf) -eq '"example"') (Get-LetzterAbruf)

  foreach ($f in $bad) {
    $script:antwort = @{ Status = 200; Bytes = [System.IO.File]::ReadAllBytes($f.FullName) }
    $r = Update-Marktdaten $config 6>$null
    Check "update: a broken answer replaces nothing ($($f.Name))" (-not $r.Ok -and $r.Minuten -eq $MarktPauseFehler -and (Read-Text $data) -eq $ascii.GetString($example) -and -not [System.IO.File]::Exists($data + ".neu"))
  }

  $script:antwort = @{ Status = 501 }
  $r1 = Update-Marktdaten $config 6>$null
  $r2 = Update-Marktdaten $config 6>$null
  Check "update: 501 means a long pause" (-not $r1.Ok -and $r1.Minuten -eq $MarktPauseAus -and $r2.Minuten -eq $MarktPauseAus)
  Check "update: 'not available' logged once" ((Log-Count "nicht verfügbar") -eq 1) (Log-Count "nicht verfügbar")
  $script:antwort = @{ Status = 404 }
  Check "update: 404 like 501" ((Update-Marktdaten $config 6>$null).Minuten -eq $MarktPauseAus)
  $script:antwort = @{ Status = 500 }
  Check "update: 500 waits an hour" ((Update-Marktdaten $config 6>$null).Minuten -eq $MarktPauseFehler)
  $script:antwort = @{ Status = 403 }
  Check "update: 403 waits an hour" ((Update-Marktdaten $config 6>$null).Minuten -eq $MarktPauseFehler)
  $script:antwort = "netz"
  $r = Update-Marktdaten $config 6>$null
  Check "update: a network error keeps the file" (-not $r.Ok -and $r.Minuten -eq $MarktPauseNetz -and (Read-Text $data) -eq $ascii.GetString($example))

  # Eine Weiterleitung (z. B. Cloudflare Access ohne Bypass) wird nicht verfolgt: eine Stunde Pause, Datei bleibt.
  $script:antwort = @{ Status = 302 }
  $r = Update-Marktdaten $config 6>$null
  Check "update: 302 is not followed, an hour's pause" (-not $r.Ok -and $r.Minuten -eq $MarktPauseFehler -and (Read-Text $data) -eq $ascii.GetString($example))
  Check "update: 302 is logged as a redirect" ((Log-Count "Weiterleitung") -eq 1)
  # Zu groß (Download abgebrochen): verworfen, eine Stunde Pause.
  $script:antwort = @{ Status = 200; ZuGross = $true }
  $r = Update-Marktdaten $config 6>$null
  Check "update: too large is refused" (-not $r.Ok -and $r.Minuten -eq $MarktPauseFehler -and (Read-Text $data) -eq $ascii.GetString($example) -and (Log-Count "Download abgebrochen") -eq 1)

  # ---------------------------------------------------------------------------
  # 403 beim Upload: nur mit der Meldung des Servers ein Lesezugang; sonst bleibt der Scan offen.
  # ---------------------------------------------------------------------------
  $saved = [System.IO.Path]::Combine($tmpRoot, "EldoUI.lua")
  [System.IO.File]::WriteAllText($saved, ("EldoUIAuctionExport = {`n" + '["Region-PvE - Horde"] = ' + (Lua $jsonH) + ",`n}`n"))
  $Zustand = [System.IO.Path]::Combine($tmpRoot, "state.json")
  $script:status = 0
  $script:fehlertext = ""
  function Send-Scan($config, $scan) { throw "nachgebaut" }
  function Get-HttpStatus($err) { return $script:status }
  function Get-Fehlertext($err) { return $script:fehlertext }
  foreach ($case in @(
      @{ Name = "HTML firewall page"; Text = "Der Remoteserver hat einen Fehler zurückgegeben: (403) Unzulässig. - <html><body>Access denied</body></html>" },
      @{ Name = "JSON Forbidden"; Text = "Response status code does not indicate success: 403 (Forbidden). - Forbidden" })) {
    $script:status = 403
    $script:fehlertext = $case.Text
    $sent = @()
    $ok = Invoke-Datei $config $saved ([ref]$sent) 6>$null
    Check "upload 403 ($($case.Name)): the scan stays open" (-not $ok -and $sent.Count -eq 0)
  }
  Check "upload 403: logged as not from the app" ((Log-Count "nicht von der App") -ge 2)
  $script:fehlertext = "Response status code does not indicate success: 403 (Forbidden). - Mit einem Lesezugang kann man nichts hochladen."
  $sent = @()
  $ok = Invoke-Datei $config $saved ([ref]$sent) 6>$null
  Check "upload 403 from the server (read access): done, not sent again" ($ok -and $sent.Count -eq 1 -and $sent[0] -eq "Region-PvE - Horde|1796890108")
  $script:status = 500
  $script:fehlertext = "Fehler"
  $sent = @()
  Check "upload 500: the scan stays open" (-not (Invoke-Datei $config $saved ([ref]$sent) 6>$null) -and $sent.Count -eq 0)
} finally {
  Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
}

# ---------------------------------------------------------------------------
# einrichten.ps1 -Autostart: Vergleich mit der bestehenden Aufgabe und Fehlerbehandlung (Aufgabenplanung nachgebaut)
# ---------------------------------------------------------------------------
# In einem eigenen Gültigkeitsbereich: einrichten.ps1 hat eigene Variablen ($Konfig, $Skript, ...). Geladen wird eine
# Kopie in einem Temp-Ordner: Liefe der Hauptteil doch (Wächter fürs Dot-Sourcing kaputt), legte er dort eine
# config.json an, nie in uploader/.
$einrichtenDir = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), "einrichten-test-" + [guid]::NewGuid())
[void][System.IO.Directory]::CreateDirectory($einrichtenDir)
Copy-Item -LiteralPath ([System.IO.Path]::Combine($PSScriptRoot, "..", "uploader", "einrichten.ps1")) -Destination $einrichtenDir
try {
& {
  . ([System.IO.Path]::Combine($einrichtenDir, "einrichten.ps1"))
  # Der Wächter: nur die Funktionen geladen, der Hauptteil (config.json, Token, Aufgabe) lief nicht.
  Check "einrichten: dot-sourcing runs nothing" (-not (Get-Variable -Name changed -Scope 0 -ErrorAction SilentlyContinue) -and
    -not [System.IO.File]::Exists([System.IO.Path]::Combine($einrichtenDir, "config.json")))
  Check "einrichten: the functions are there" ((Test-Path function:Install-Autostart) -and (Test-Path function:Test-AufgabeGleich))
  $exe = "C:\Windows\System32\conhost.exe"
  $arg = '--headless "C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "C:\wow-auktionen\uploader\ah-uploader.ps1"'
  $soll = @{ Execute = $exe; Arguments = $arg; WorkingDirectory = "C:\wow-auktionen\uploader"; User = "PC\Anna" }
  function New-Aufgabe($execute = $exe, $arguments = $arg, $dir = "C:\wow-auktionen\uploader", $user = "PC\Anna", $runLevel = "Limited",
      $trigger = "MSFT_TaskLogonTrigger", $triggerUser = "PC\Anna", [int]$actions = 1) {
    $action = [pscustomobject]@{ Execute = $execute; Arguments = $arguments; WorkingDirectory = $dir }
    return [pscustomobject]@{
      Actions = @(1..$actions | ForEach-Object { $action })
      Principal = [pscustomobject]@{ UserId = $user; RunLevel = $runLevel }
      Triggers = @([pscustomobject]@{ CimClass = [pscustomobject]@{ CimClassName = $trigger }; UserId = $triggerUser })
      Description = "irgendwas"
    }
  }
  Check "task: the same" (Test-AufgabeGleich (New-Aufgabe) $soll)
  Check "task: the same with user without domain, folder with \, other case of the program" `
    (Test-AufgabeGleich (New-Aufgabe -execute $exe.ToUpper() -dir "c:\wow-auktionen\uploader\" -user "anna" -triggerUser "ANNA") $soll)
  Check "task: other script" (-not (Test-AufgabeGleich (New-Aufgabe -arguments $arg.Replace("ah-uploader.ps1", "alt.ps1")) $soll))
  Check "task: other folder" (-not (Test-AufgabeGleich (New-Aufgabe -dir "D:\alt\uploader") $soll))
  Check "task: other arguments" (-not (Test-AufgabeGleich (New-Aufgabe -arguments $arg.Replace(" -WindowStyle Hidden", "")) $soll))
  Check "task: other program" (-not (Test-AufgabeGleich (New-Aufgabe -execute "C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe") $soll))
  Check "task: arguments differing only in case are the same" (Test-AufgabeGleich (New-Aufgabe -arguments $arg.Replace("C:\wow-auktionen", "c:\WOW-Auktionen")) $soll)
  Check "task: other user" (-not (Test-AufgabeGleich (New-Aufgabe -user "PC\Ben" -triggerUser "PC\Ben") $soll))
  Check "task: other user only in the trigger" (-not (Test-AufgabeGleich (New-Aufgabe -triggerUser "PC\Ben") $soll))
  Check "task: other user only in the principal" (-not (Test-AufgabeGleich (New-Aufgabe -user "PC\Ben") $soll))
  Check "task: run level highest" (-not (Test-AufgabeGleich (New-Aufgabe -runLevel "Highest") $soll))
  Check "task: not at logon" (-not (Test-AufgabeGleich (New-Aufgabe -trigger "MSFT_TaskTimeTrigger") $soll))
  Check "task: two actions" (-not (Test-AufgabeGleich (New-Aufgabe -actions 2) $soll))
  Check "task: none" (-not (Test-AufgabeGleich $null $soll))

  $verweigert = New-Object System.UnauthorizedAccessException "Zugriff verweigert"
  Check "access denied: UnauthorizedAccessException" (Test-ZugriffVerweigert (New-Object System.Management.Automation.ErrorRecord $verweigert, "x", "PermissionDenied", $null))
  Check "access denied: HRESULT in the error id" (Test-ZugriffVerweigert (New-Object System.Management.Automation.ErrorRecord (New-Object Exception "x"), "HRESULT 0x80070005,Register-ScheduledTask", "NotSpecified", $null))
  Check "access denied: not for other errors" (-not (Test-ZugriffVerweigert (New-Object System.Management.Automation.ErrorRecord (New-Object Exception "x"), "y", "InvalidOperation", $null)))

  # Die Aufgabenplanung nachgebaut: Funktionen gehen in PowerShell vor cmdlets.
  $script:aufrufe = New-Object System.Collections.ArrayList
  $script:vorhanden = $null
  $script:registerFehler = $null
  $script:startFehler = $false
  $script:direktFehler = $false
  $script:direkt = $null
  function Start-Process($FilePath, $ArgumentList, $WorkingDirectory, $WindowStyle) {
    [void]$script:aufrufe.Add("direkt")
    if ($script:direktFehler) { throw "Start-Process geht nicht" }
    $script:direkt = @{ FilePath = $FilePath; ArgumentList = $ArgumentList; WorkingDirectory = $WorkingDirectory; WindowStyle = $WindowStyle }
  }
  function Get-ScheduledTask { [void]$script:aufrufe.Add("get"); return $script:vorhanden }
  function Register-ScheduledTask { [void]$script:aufrufe.Add("register"); if ($script:registerFehler) { throw $script:registerFehler } }
  function Start-ScheduledTask { [void]$script:aufrufe.Add("start"); if ($script:startFehler) { throw "Start geht nicht" } }
  function Stop-Uploader { [void]$script:aufrufe.Add("stop") }
  $teile = @{ Soll = $soll; Action = "a"; Trigger = "t"; Settings = "s"; Principal = "p" }
  function Invoke-Fall($vorhanden, $registerFehler = $null, [bool]$startFehler = $false, [bool]$direktFehler = $false) {
    $script:aufrufe.Clear()
    $script:vorhanden = $vorhanden
    $script:registerFehler = $registerFehler
    $script:startFehler = $startFehler
    $script:direktFehler = $direktFehler
    $script:direkt = $null
    $out = @(Install-Autostart $teile 6>&1)
    return @{
      Code = @($out | Where-Object { $_ -is [int] })
      Text = (@($out | Where-Object { $_ -isnot [int] } | ForEach-Object { "$_" }) -join "`n")
      Aufrufe = ($script:aufrufe -join ",")
    }
  }

  $r = Invoke-Fall (New-Aufgabe)
  Check "autostart unchanged: not registered again, restarted" ($r.Code.Count -eq 1 -and $r.Code[0] -eq 0 -and $r.Aufrufe -eq "get,stop,start") "$($r.Aufrufe) $($r.Code)"
  Check "autostart unchanged: says so" ($r.Text -match 'besteht schon unverändert, Uploader neu gestartet') $r.Text
  $r = Invoke-Fall (New-Aufgabe -dir "D:\alt")
  Check "autostart changed: registered and started" ($r.Code[0] -eq 0 -and $r.Aufrufe -eq "get,stop,register,start" -and $r.Text -match 'eingerichtet und gestartet') "$($r.Aufrufe) $($r.Text)"
  $r = Invoke-Fall $null
  Check "autostart new: registered and started" ($r.Code[0] -eq 0 -and $r.Aufrufe -eq "get,stop,register,start")
  $r = Invoke-Fall (New-Aufgabe -dir "D:\alt") $verweigert
  Check "autostart denied: exit code 1, the old task runs again" ($r.Code[0] -eq 1 -and $r.Aufrufe -eq "get,stop,register,start") "$($r.Aufrufe) $($r.Code)"
  Check "autostart denied: says what to do" ($r.Text -match 'Zugriff verweigert' -and $r.Text -match 'Als Administrator ausführen' -and $r.Text -match 'whoami' -and
    $r.Text -match 'einrichten\.ps1" -Autostart' -and $r.Text -match 'PC\\Anna' -and $r.Text -match 'wieder gestartet') $r.Text
  $r = Invoke-Fall (New-Aufgabe -dir "D:\alt") $verweigert $true
  Check "autostart denied, task start fails: the old task's action is started directly" ($r.Code[0] -eq 1 -and $r.Aufrufe -eq "get,stop,register,start,direkt" -and
    $r.Text -match 'Als Administrator ausführen' -and $r.Text -match 'Uploader direkt gestartet \(läuft bis zur Abmeldung; danach übernimmt die Aufgabe\)' -and
    $script:direkt.FilePath -eq $exe -and $script:direkt.ArgumentList -eq $arg -and $script:direkt.WorkingDirectory -eq "D:\alt" -and $script:direkt.WindowStyle -eq "Hidden") "$($r.Aufrufe) $($r.Text)"
  $r = Invoke-Fall (New-Aufgabe -dir "D:\alt") $verweigert $true $true
  Check "autostart denied, task and direct start fail: says the uploader is not running" ($r.Code[0] -eq 1 -and $r.Aufrufe -eq "get,stop,register,start,direkt" -and
    $r.Text -match 'läuft gerade nicht.*nächsten Windows-Anmeldung' -and $r.Text -notmatch 'direkt gestartet') $r.Text
  $r = Invoke-Fall $null "Etwas anderes ging schief"
  Check "autostart new, other error: no admin hint, started directly without a task" ($r.Code[0] -eq 1 -and $r.Aufrufe -eq "get,stop,register,direkt" -and
    $r.Text -match 'Etwas anderes ging schief' -and $r.Text -notmatch 'Administrator' -and $r.Text -match 'eine Aufgabe für die nächste Anmeldung gibt es nicht' -and
    $script:direkt.WorkingDirectory -eq "C:\wow-auktionen\uploader") "$($r.Aufrufe) $($r.Text)"
  $r = Invoke-Fall $null "Etwas anderes ging schief" $false $true
  Check "autostart new, other error, direct start fails: how to start by hand" ($r.Code[0] -eq 1 -and $r.Text -match 'Von Hand starten' -and $r.Text -match 'ah-uploader\.ps1') $r.Text
  $r = Invoke-Fall (New-Aufgabe) $null $true
  Check "autostart unchanged, start fails: started directly, exit code 1" ($r.Code[0] -eq 1 -and $r.Aufrufe -eq "get,stop,start,direkt" -and $r.Text -match 'direkt gestartet') "$($r.Aufrufe) $($r.Text)"
  $r = Invoke-Fall (New-Aufgabe) $null $true $true
  Check "autostart unchanged, both starts fail: not running until the next logon" ($r.Code[0] -eq 1 -and $r.Text -match 'läuft gerade nicht.*nächsten Windows-Anmeldung') $r.Text
  $r = Invoke-Fall $null $null $true
  Check "autostart new, start fails: started directly, exit code 1" ($r.Code[0] -eq 1 -and $r.Aufrufe -eq "get,stop,register,start,direkt" -and
    $r.Text -match 'eingerichtet, ließ sich aber nicht gleich starten' -and $r.Text -match 'danach übernimmt die Aufgabe') "$($r.Aufrufe) $($r.Text)"
}
} finally {
  Remove-Item -LiteralPath $einrichtenDir -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ("Uploader: {0} passed, {1} failed" -f $script:passed, $script:failed)
if ($script:failed -gt 0) { exit 1 }
