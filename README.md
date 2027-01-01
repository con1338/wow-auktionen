# WoW-Auktionen

Eine private Auktionshaus-Seite für WoW: Forever aus Blizzards Web-API und den eigenen Vollscans von [conUI](https://github.com/con1338/conUI): Preisverlauf jedes Gegenstands, das neutrale Haus und das Fraktionshaus nebeneinander, die größten Preisänderungen und die angebotene Menge.

```
Blizzard-API ──stündlich──▶ Server (LXC: server/server.mjs + SQLite) ◀── Cloudflare Tunnel ◀── Browser
                                  ▲                     │
             conUI-Scans: EldoUI.lua ──Uploader (PC)    └──▶ Uploader (PC) ──▶ EldoUI_MarketData\Data.lua
```

Der Server holt jede Stunde die drei PvE-Häuser über Blizzards Web-API und speichert sie in SQLite. Dazu kommen, wenn du willst, die Vollscans von conUI: Ein Addon kann nichts senden und keine Datei schreiben, darum legt conUI jeden ganzen Vollscan als JSON-Text in seine gespeicherte Datei (`EldoUIAuctionExport`). WoW schreibt die Datei bei `/reload`, Ausloggen oder Beenden; der Uploader auf dem PC merkt das nach wenigen Sekunden und schickt jeden neuen Scan an den Server. Umgekehrt holt der Uploader die Marktdaten fürs Addon und schreibt sie nach `EldoUI_MarketData\Data.lua`.

Unter `/planer/` (Reiter *Planer*) zeigt dieselbe Seite den Leistenplaner aus dem privaten Repo `con1338/World-of-Warcraft`, mit derselben Anmeldung. Der Server holt ihn selbst nach jedem Merge dort.

## Was wo liegt

| Pfad | Was |
|---|---|
| `src/worker.js` | Die App-Logik (fetch-Handler für `/api/*`): Upload mit Token, Anmeldung (voll oder nur lesen), Daten-API, Tabellen. |
| `src/addon.js` | Die Marktdaten fürs Addon (`Data.lua`). |
| `public/` | Die Seite (HTML, CSS, JS ohne Bibliotheken). Enthält keine Daten; die kommen nach der Anmeldung von `/api/`. |
| `uploader/ah-uploader.ps1` | Der Uploader. Läuft mit dem Windows PowerShell, das in Windows steckt. |
| `uploader/einrichten.ps1` | Legt `uploader/config.json` mit einem neuen Token an und richtet den Autostart ein. |
| `scripts/blizzard-abruf.mjs` | Holt die Auktionshäuser über Blizzards Web-API und rechnet sie in conUI's Format um (siehe unten). |
| `server/` | Der Server: `server.mjs` (node:http, liefert `public/` aus, `/api/*` an `src/worker.js`) und `d1.mjs` (die Datenbank-Schicht über `node:sqlite`). Keine Abhängigkeiten. |
| `scripts/blizzard-namen.mjs` | Holt fehlende Gegenstandsnamen von Blizzards API (vom Abruf benutzt). |
| `src/muster.js`, `scripts/muster-analyse.mjs`, `scripts/muster-claude.mjs` | Die Musterauswertung: Kandidaten und Backtest, der Lauf auf dem Server, der Aufruf an Claude mit Kostendeckel. |
| `src/farm.js`, `scripts/farm-claude.mjs` | Der Teil Farmen im selben Lauf: was sich in der offenen Welt leicht sammeln und gut verkaufen lässt, und Claudes Auftrag dazu. |
| `farmdaten/`, `scripts/farmdaten-bauen.mjs` | Fundorte aus WoW Classic (CMaNGOS classic-db über conUI, **GPL-3.0-or-later**, siehe `farmdaten/README.md`) und das Skript, das sie baut; dazu `korrekturen.json` mit den nachgeprüften Dropraten. |
| `scripts/planer-update.mjs` | Holt den Leistenplaner mit einem Deploy-Key (nur lesen), prüft und baut ihn als eigener Benutzer `planer` und schaltet `/planer/` auf die neue Version um. |
| `deploy/` | systemd-Dienste für den Server, den stündlichen Abruf, die Musterauswertung (alle 2 Tage) und den Planer (alle 2 Minuten nachsehen). |
| `docs/eigener-server.md` | Einrichten des Servers (LXC auf Proxmox, Cloudflare Tunnel), Updates, Fehler. |
| `tests/` | `npm test`: App-Logik und Server (SQLite), Marktdaten, Uploader (mit PowerShell), Umrechnung der API-Daten, der Planer unter `/planer/` und sein Update, die Seite im Browser (Playwright, falls installiert). |

## Einrichten (einmal)

### 1. Server

Container, Dienste, stündlicher Abruf und Zugang von außen über einen Cloudflare Tunnel: [docs/eigener-server.md](docs/eigener-server.md). Danach ist die Seite unter `https://auktionen.<deine-domain>` erreichbar; die Anmeldung geht mit dem `AH_TOKEN` aus `/etc/wow-auktionen.env`.

### 2. Uploader auf dem PC (für die Marktdaten im Addon und conUI-Scans)

In PowerShell im Ordner dieses Repos. Windows lässt Skripte standardmäßig nicht laufen („Ausführung von Skripts ist deaktiviert“); `-ExecutionPolicy Bypass` erlaubt sie nur für diesen einen Aufruf und ändert keine Einstellung:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uploader\einrichten.ps1 -Url https://auktionen.example.org
```

(statt `auktionen.example.org` deine Domain). Das legt `uploader\config.json` an (steht in `.gitignore`, kommt nie ins Repo) mit einem neuen, zufälligen Token, und legt den Token in die Zwischenablage; der gehört als `AH_TOKEN` in `/etc/wow-auktionen.env` auf dem Server (oder umgekehrt: den Token vom Server mit `-Token <token>` übernehmen). Der WoW-Ordner ist `D:\games\world of warcraft\_forever_`; ein anderer: `-Wow "<Pfad>"`.

Einmal von Hand prüfen (schickt, was in der EldoUI.lua liegt, holt die Marktdaten und endet):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uploader\ah-uploader.ps1 -Einmal
```

Dann den Autostart einrichten: eine Aufgabe „WoW Auktionen Uploader“ in der Windows-Aufgabenplanung, die bei jeder Anmeldung unsichtbar startet (und gleich jetzt):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uploader\einrichten.ps1 -Autostart
```

Die Aufgabe startet den Uploader selbst mit `-ExecutionPolicy Bypass`, dafür muss also nichts umgestellt werden, und über `conhost --headless` ganz ohne Fenster. Wer den Autostart vor dieser Änderung (10.12.2026) eingerichtet hat und bei der Anmeldung kurz ein PowerShell-Fenster sieht: denselben Befehl noch einmal ausführen, er ersetzt die Aufgabe.

Nach einem `git pull` läuft der bisherige Uploader-Prozess mit dem alten Code weiter, bis zur nächsten Windows-Anmeldung. Denselben Befehl (`einrichten.ps1 -Autostart`) noch einmal ausführen, dann startet er neu.

Was er tut, steht in `uploader\uploader.log`. Kann er nicht senden (kein Netz, Server nicht erreichbar), versucht er es nach 60 s wieder. Lehnt die Seite einen Scan ab (steht mit Grund im Protokoll), schickt er ihn nicht noch einmal; der nächste Vollscan geht wieder normal. Wieder entfernen: dasselbe mit `-Entfernen` statt `-Autostart`.

### 3. conUI (freiwillig)

Preise und fast alle Namen kommen von Blizzard. conUI-Vollscans ergänzen sie: Ihre Namen gehen vor, und sie benennen die wenigen neuen Forever-Gegenstände, die Blizzards API nicht kennt. Dafür in conUI Einstellungen › **Auktionshaus** › **Vollscans für eine Webseite speichern** an (unter *Handwerk*, nach der Zeile zum Vollscan). Aus ist es Standard. Nach jedem ganzen Vollscan fragt conUI, ob es neu laden soll: **Interface neu laden** schreibt die Datei sofort, **Später** beim nächsten `/reload`, Ausloggen oder Beenden.

### 4. Im Browser

Die Seite fragt einmal nach dem Token und merkt sich die Anmeldung ein Jahr (Cookie, nur für diese Seite). Wer den Token ändern will: `einrichten.ps1 -NeuerToken` (wie oben mit `powershell -NoProfile -ExecutionPolicy Bypass -File`), den neuen Token als `AH_TOKEN` in `/etc/wow-auktionen.env` eintragen, `systemctl restart wow-auktionen.service`, neu anmelden.

## Die Seiten

- **Übersicht:** die Häuser mit ihrem letzten Scan, die letzten Scans.
- **Suche** (oben): nach Namen oder Item-ID.
- **Gegenstand:** Preis pro Stück und angebotene Stück beider Häuser als Verlauf (14 / 30 / 90 Tage / alles; Tiefstpreis des Tages oder letzter Scan des Tages), der aktuelle Stand je Haus mit Mittel über 14 Tage, eine Tabelle pro Tag mit dem Unterschied zwischen den Häusern.
- **Beide Häuser:** der letzte Scan jedes Hauses nebeneinander, sortierbar, mit Filter nach Name, Preis und Stück.
- **Änderungen:** was seit dem vorigen Scan, 1, 7 oder 14 Tagen gefallen oder gestiegen ist, was neu im Angebot ist und was verschwunden ist.
- **Planer** (eigene Adresse `/planer/`): der Leistenplaner für Paladin und Magier (Leisten, Makros, Stufenplan, Route, Berufe, Ausrüstung) aus dem privaten Repo `con1338/World-of-Warcraft`. Nur mit Anmeldung, ein Lesezugang genügt. Oben auf jeder Seite des Planers führt eine Leiste zurück zum Auktionshaus. Der Server sieht alle 2 Minuten nach einem neuen Commit auf `main`, prüft und baut ihn; scheitert die Prüfung, bleibt die vorige Version online ([eigener Server, B8](docs/eigener-server.md#b8-leistenplaner-unter-planer)). Die Häkchen des Planers merkt sich der Browser.
- **Muster:** was sich zu kaufen lohnt und wo es sich wieder verkauft: oben, was mit den Preisen von jetzt geht, darunter eine Merkliste für später. Vier Arten, geordnet danach, wie wenig sie an Zeiten binden: Preisunterschied zwischen Fraktionshaus und neutralem Haus, Preisgrenze (beim Reinschauen unter der Grenze kaufen, später verkaufen, sobald nach Gebühr 10 % bleiben), feste Wochentage, feste Uhrzeiten. Jede Zeile nennt Kaufgrenze, Verkaufspreis und Gewinn je Stück; aufgeklappt den Ablauf in Schritten, wann es zuletzt so billig war, und den Test an alten Tagen (walk-forward, nach Gebühr). Von Claude beurteilt. Alle 2 Tage neu, freiwillig ([eigener Server, B7](docs/eigener-server.md#b7-musterauswertung-mit-claude-freiwillig)); nur Hinweise, gekauft wird nichts.
- **Muster › Farmen:** was sich in der offenen Welt leicht sammeln lässt und auch gekauft wird, gerechnet für einen Paladin der Stufe 60 mit Bergbau 300 (einstellbar). Jede Zeile nennt Ort, Gegner oder Erzvorkommen, Verkaufspreis und geschätztes Gold je Stunde; aufgeklappt die Beute, weitere Orte und Claudes Einschätzung mit Tipp und Risiko. Die Orte sind Werte aus WoW Classic, WoW: Forever kann abweichen; bei jedem Platz steht deshalb, wie sicher seine Droprate ist: im Spiel selbst gezählt, geprüft, strittig oder ungeprüft (`farmdaten/korrekturen.json`, siehe `farmdaten/README.md`).

## Daten und Grenzen

- **Tabellen:** `scans` hält jeden Scan als Text, wie conUI ihn schrieb, 183 Tage lang (`KEEP_SCAN_DAYS`; für *Beide Häuser*, *Änderungen* und als Stundenverlauf für Muster nach Wochentag und Uhrzeit). `daily` hält eine Zeile pro Gegenstand, Haus und Tag (Kalendertag in Berlin): den Tiefstpreis aller Scans des Tages und Preis, Stück und Angebote des neuesten. Sie hält 183 Tage (`KEEP_DAILY_DAYS`); der erste Upload jedes Tages löscht ältere. `items` hält Namen und Qualität.
- **Schreiben:** Der erste Scan eines Hauses am Tag schreibt eine Zeile pro Gegenstand (Horde etwa 7.000, Neutral etwa 5.000); weitere Scans desselben Tages schreiben nur Zeilen, die sich geändert haben. Die Datenbank rechnet die Zeilen eines Scans selbst aus dem JSON (`json_each`).
- **Muster:** `muster_laeufe` (je Lauf Zeit, Status, Modell, Kosten, Claudes Zusammenfassung) und `muster` (je Muster Regel, Backtest und Menge als JSON, Claudes Urteil und Text; Farmvorschläge stehen mit `art = 'farm'` in derselben Tabelle); es bleiben die letzten 60 Läufe und alle der letzten 31 Tage (für das Monatsbudget). An Claude gehen je Lauf ein Aufruf mit Gegenstandsnamen und Zahlen und einer fürs Farmen, dazu mit Orten und Gegnern und einer allgemeinen Beschreibung des Charakters („Paladin Stufe 60 …“, `MUSTER_FARM_CHARAKTER`); keine Kontodaten und kein Charaktername.
- **Platz:** etwa 13 MB rohe Scans am Tag (3 Häuser × 24 Abrufe), mit dem Verkaufs-Schätzer `flow` bis etwa 18 MB; bei 183 Tagen rund 3–3,5 GB, dazu bis etwa 200 MB Tageszeilen.

## Was der Uploader schickt und holt

Er schickt nur den JSON-Text aus `EldoUIAuctionExport`: das Haus (z. B. `Region-PvE - Neutral`), die Zeit des Scans und pro Gegenstand ID, Name, Qualität, niedrigsten Stückpreis, Stück und Angebote. Keinen Konto- oder Ordnernamen, keinen Charakternamen. Das Token geht nur im `Authorization`-Header an deine eigene Adresse.

Und er holt etwa alle 10 Minuten die **Marktdaten fürs Addon** (`GET /api/addon-data`, mit ETag): die fertige Datei `Data.lua` mit dem letzten Scan jedes Hauses und den Tagestiefstpreisen der letzten 14 Tage. `Data.lua` ist Lua-Code, den das Spiel ausführt. Darum prüft der Uploader die **ganze Datei Zeile für Zeile** gegen den Vertrag (nur ASCII und LF, feste Kopf- und Endzeilen, Hausschlüssel nur aus Buchstaben, Ziffern, Leerzeichen und `. _ ' -` plus ` - Alliance|Horde|Neutral`, Datenzeilen nur aus Ziffern und Kommas, `items` = Zahl der Zeilen; höchstens 8 MB, 16 Häuser, 50.000 Zeilen je Haus und 200 Zeichen je Zeile, ein größerer Download wird abgebrochen) und ersetzt `<WoW>\Interface\AddOns\EldoUI_MarketData\Data.lua` erst dann, über eine Datei daneben; eine kaputte oder verfälschte Antwort ersetzt nie eine gute Datei. Die Adresse muss `https://` sein (`http://` nur für localhost). Nach einer Fehlerantwort wartet er eine Stunde; bietet die Adresse keine Marktdaten an (404/501, z. B. eine falsche Adresse), meldet er das einmal und fragt erst nach 6 Stunden wieder. Den Ordner legt er nicht an (er kommt mit conUI). Hat ein conUI-Update die Datei durch seinen Platzhalter (`-- EldoUI_MarketData 1 placeholder`) ersetzt, schreibt er sie innerhalb einer Minute neu. conUI liest sie beim Login bzw. nach `/reload`. Abschalten: `"marktdaten": false` in `uploader\config.json` (oder `einrichten.ps1 -Marktdaten aus`).

Das Format (Version 1) legt conUI fest: [docs/wiki/auction-market-data.md im conUI-Repo](https://github.com/con1338/conUI/blob/main/docs/wiki/auction-market-data.md). Je Haus eine Zeile pro Gegenstand `id,preis,stück,angebote,d0,…,d13` mit den Tagestiefstwerten der UTC-Tage; keine Namen. Der Server rechnet die Berliner Tage aus `daily` auf denselben Kalendertag in UTC um (1–2 Stunden Verschiebung, für den Median ohne Belang); zwischen 22 und 24 Uhr UTC, wenn Berlin schon den nächsten Tag hat, zählt dessen Zeile zum heutigen UTC-Tag (`d0`).

**Hinweise aus der Musterauswertung** (freiwilliger Teil von Format 1): Der Uploader fragt `GET /api/addon-data?hints=1`; dann hängt der Server nach den Häusern einen Block `hints` an, je Haus eine Zeile pro Muster `id,art,a,b,urteil,gewinn` (nur Ziffern und Kommas, keine Namen und kein Text). Darin stehen nur Muster, die Claude im neuesten Lauf der letzten 14 Tage stark oder mittel nannte; ohne solche fehlt der Block, und die Datei ist dieselbe wie ohne. Ohne den Parameter (ältere Uploader) bleibt alles, wie es war, und conUI-Versionen ohne Hinweise übergehen den Block. Der Uploader prüft ihn so streng wie die Häuser. Abschalten: `"hinweise": false` in `uploader\config.json`. Die Codes stehen in `src/addon.js` und im Vertrag bei conUI.

## Freunde einladen (Lesezugang)

Ein Freund kann die Seite ansehen, ohne den `AH_TOKEN` zu bekommen. Mit einem Lese-Token sieht er alles, auch den Planer, kann aber nichts hochladen. Den Zugang beendest du für ihn allein, ohne dass sich sonst etwas ändert. Er braucht weder conUI noch den Uploader; mit conUI und dem Uploader (eingerichtet mit seinem Lese-Token: `einrichten.ps1 -Url … -Token <lese-token>`) bekommt er auch die Marktdaten ins Addon. Die Seite zeigt die Häuser, die der Server holt (die drei PvE-Häuser).

1. **Token erzeugen**, z. B. in PowerShell (32 zufällige Zeichen, ohne Komma, Doppelpunkt und Leerzeichen):
   ```powershell
   $b = New-Object byte[] 24; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b).TrimEnd("=").Replace("+","-").Replace("/","_")
   ```
2. **Eintragen:** in `/etc/wow-auktionen.env` auf dem Server die Variable **`LESE_TOKENS`**, dann `systemctl restart wow-auktionen.service`. Ein Eintrag pro Freund, `Name:Token`, getrennt durch Komma oder Zeilenumbruch, z. B. `Anna:3hQx…,Ben:Zp9_…`. Der Name ist nur für dich. Ein Token muss mindestens 20 Zeichen haben. Trenner sind nur Komma und Zeilenumbruch, kein Semikolon. Jeden Token nur einmal vergeben und nie den `AH_TOKEN` selbst eintragen. Steht derselbe Token unter zwei Namen, bleibt die Anmeldung gültig, solange er noch unter einem steht. Ungültige Einträge werden übergangen und einmal im Log des Servers gemeldet (`journalctl -u wow-auktionen.service`: „LESE_TOKENS: … ungültige Einträge übergangen“, nur Anzahl und Grund, nie der Token). In der Datei mehrere Einträge nur mit Komma trennen (siehe [docs/eigener-server.md](docs/eigener-server.md), B6).
3. **Anmelden:** Der Freund öffnet die Seite und gibt seinen Token ein. Unten auf der Seite steht dann „Mit Lesezugang angemeldet“.
4. **Zugang beenden:** den Eintrag aus `LESE_TOKENS` löschen und den Dienst neu starten. Seine Anmeldung gilt dann sofort nicht mehr, alle anderen bleiben.

Den Token gibst du dem Freund am besten auf einem anderen Weg als den Link zur Seite. Hochladen kann weiterhin nur der `AH_TOKEN`.

## Über Blizzards Web-API

Die Häuser lassen sich ohne Spiel holen: `scripts/blizzard-abruf.mjs` fragt die Game-Data-API von Blizzard (`dynamic-forever-eu`) und macht aus jedem Haus einen Scan im selben Format und mit demselben Schlüssel wie conUI (`Region-PvE - Alliance`, `- Horde`, `- Neutral`). Es braucht einen eigenen API-Client von Blizzard (`BLIZZARD_CLIENT_ID`, `BLIZZARD_CLIENT_SECRET`) und schreibt mit `--out <ordner>` Dateien oder schickt mit `--upload <url>` (und `AH_TOKEN`) an den Server. Auf dem Server macht das der Timer jede Stunde um Minute 45; derselbe Abruf holt fehlende Gegenstandsnamen (Deutsch, mit Qualität; etwa 97 % kennt Blizzard) und schreibt einen Verkaufs-Schätzer in den Scan (`flow`: je Gegenstand die Stück, die seit dem vorigen Stand früh verschwanden, und die neu eingestellten; siehe [docs/blizzard-api.md](docs/blizzard-api.md#verkaufs-schätzer-flow)).

Welche Haus-ID zu welchem Haus gehört, sagt die API nicht. Die Vorgabe (Allianz 111, Horde 114, neutral 117) folgt den Community-Angaben; prüfen lässt sie sich, indem man kurz nach einem Spiel-Scan `--out` mit `--regelsatz PvE` und `--regelsatz PvP` laufen lässt und ein paar Preise mit der Seite vergleicht.

Was die API liefert: [docs/blizzard-api.md](docs/blizzard-api.md).

## Optional: Cloudflare Access

Zusätzlich zur Anmeldung mit dem Token kann Cloudflare Access die Domain nur für deine E-Mail (und die deiner Freunde) öffnen; wie, steht in [docs/eigener-server.md](docs/eigener-server.md) bei A6. Der Uploader kommt dann nur durch, wenn die Pfade `/api/upload` und `/api/addon-data` in der Access-Anwendung eine *Bypass*-Regel bekommen; den Token prüft der Server dort weiterhin.

## Entwickeln

```powershell
npm test          # App-Logik und Server + Marktdaten + Uploader (mit pwsh oder powershell.exe) + API-Umrechnung + Muster + Planer + Seite (Playwright)
npm run dev       # der Server lokal auf http://127.0.0.1:8787, Einstellungen aus .dev.vars:
                  #   AH_TOKEN=<mindestens 20 Zeichen>
                  #   DB_PATH=dev.db
                  #   PLANER_DIR=../World-of-Warcraft/dist   (freiwillig: der gebaute Planer für /planer/)
```
