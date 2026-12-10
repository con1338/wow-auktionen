# Tests für das Lesen der SavedVariables im Uploader (ah-uploader.ps1), ohne Netz.
#   powershell -NoProfile -ExecutionPolicy Bypass -File tests\uploader.test.ps1
# Prüft: Lua-Strings wie WoW sie schreibt (\" \\ \n \ddd, Umlaute roh), LF und CRLF, der Block steht
# zwischen anderen Variablen, mehrere Häuser, kein Block, ein abgeschnittener Block.
$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "..\uploader\ah-uploader.ps1")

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

Write-Host ("Uploader: {0} passed, {1} failed" -f $script:passed, $script:failed)
if ($script:failed -gt 0) { exit 1 }
