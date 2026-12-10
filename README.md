# WoW-Auktionen

Eine private Auktionshaus-Seite aus den eigenen Vollscans von [conUI](https://github.com/con1338/conUI) (WoW: Forever): Preisverlauf jedes Gegenstands, das neutrale Haus und das Fraktionshaus nebeneinander, die größten Preisänderungen und die angebotene Menge.

```
WoW (conUI)                    dein PC                          Cloudflare
Vollscan  ──/reload──▶  EldoUI.lua  ──Uploader──▶  Worker /api/upload  ──▶  D1
                        (SavedVariables)   (PowerShell)        Seiten ◀── Browser
```

Ein Addon kann nichts senden und keine Datei schreiben. conUI legt deshalb jeden ganzen Vollscan als JSON-Text in seine gespeicherte Datei (`EldoUIAuctionExport`). WoW schreibt die Datei bei `/reload`, Ausloggen oder Beenden; der Uploader auf dem PC merkt das nach wenigen Sekunden und schickt jeden neuen Scan an den Worker. Ein Scan ist damit etwa 10 Sekunden nach dem `/reload` auf der Seite.

## Was wo liegt

| Pfad | Was |
|---|---|
| `src/worker.js` | Der Worker: Upload mit Token, Anmeldung (voll oder nur lesen), Daten-API, Tabellen in D1. |
| `public/` | Die Seite (HTML, CSS, JS ohne Bibliotheken). Enthält keine Daten; die kommen nach der Anmeldung von `/api/`. |
| `uploader/ah-uploader.ps1` | Der Uploader. Läuft mit dem Windows PowerShell, das in Windows steckt. |
| `uploader/einrichten.ps1` | Legt `uploader/config.json` mit einem neuen Token an und richtet den Autostart ein. |
| `scripts/blizzard-abruf.mjs` | Holt die Auktionshäuser über Blizzards Web-API und rechnet sie in conUI's Format um (siehe unten). |
| `server/` | Der eigene Server: Node mit SQLite statt Cloudflare, derselbe Worker (siehe unten). |
| `deploy/` | systemd-Dienste für den eigenen Server und den stündlichen Abruf. |
| `scripts/d1-import.mjs` | Spielt einen Export der Cloudflare-D1 in die SQLite des eigenen Servers ein. |
| `tests/` | `npm test`: Worker gegen wrangler dev (D1) und gegen den eigenen Server (SQLite), Uploader gegen eine nachgebaute EldoUI.lua, Umrechnung der API-Daten, die Seite im Browser (Playwright, falls installiert). |
| `wrangler.jsonc` | Cloudflare: Worker `wow-auktionen`, Seiten aus `public/`, D1-Datenbank `wow-auktionen`. |

## Einrichten (einmal)

### 1. conUI

Einstellungen › **Auktionshaus** › **Vollscans für eine Webseite speichern** an (unter *Handwerk*, nach der Zeile zum Vollscan). Aus ist es Standard. Nach jedem ganzen Vollscan fragt conUI, ob es neu laden soll: **Interface neu laden** schreibt die Datei sofort, **Später** beim nächsten `/reload`, Ausloggen oder Beenden.

### 2. Token und Uploader-Konfiguration

In PowerShell im Ordner dieses Repos. Windows lässt Skripte standardmäßig nicht laufen („Ausführung von Skripts ist deaktiviert“); `-ExecutionPolicy Bypass` erlaubt sie nur für diesen einen Aufruf und ändert keine Einstellung:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uploader\einrichten.ps1 -Url https://wow-auktionen.<dein-subdomain>.workers.dev
```

Das legt `uploader\config.json` an (steht in `.gitignore`, kommt nie ins Repo) mit einem neuen, zufälligen Token, und legt den Token in die Zwischenablage. Der WoW-Ordner ist `D:\games\world of warcraft\_forever_`; ein anderer: `-Wow "<Pfad>"`.

### 3. Cloudflare

1. **Worker aus GitHub:** Cloudflare-Dashboard › *Workers & Pages* › *Create* › *Import a repository* › dieses Repo. Build-Befehl leer lassen, Deploy-Befehl `npx wrangler deploy` (Vorgabe). Ab dann baut Cloudflare bei jedem Push auf `main` neu, wie beim Planer.
2. **D1:** Beim ersten Deploy legt wrangler die Datenbank `wow-auktionen` selbst an; die Tabellen legt der Worker beim ersten Aufruf an. Zeigt der Build-Log einen Berechtigungsfehler zu D1: *Storage & Databases* › *D1* › *Create database* › Name `wow-auktionen`, die *Database ID* in `wrangler.jsonc` als `"database_id"` eintragen und pushen.
3. **Secret:** Worker `wow-auktionen` › *Settings* › *Variables and Secrets* › *Add* › Typ **Secret**, Name `AH_TOKEN`, Wert = der Token aus der Zwischenablage (steht auch in `uploader\config.json`). Ohne dieses Secret antwortet die API mit 503, die Daten bleiben zu.

Mit Node.js geht 2. und 3. auch so: `npx wrangler d1 create wow-auktionen` und `npx wrangler secret put AH_TOKEN`.

### 4. Uploader starten

Einmal von Hand prüfen (schickt, was in der EldoUI.lua liegt, und endet):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uploader\ah-uploader.ps1 -Einmal
```

Dann den Autostart einrichten: eine Aufgabe „WoW Auktionen Uploader“ in der Windows-Aufgabenplanung, die bei jeder Anmeldung unsichtbar startet (und gleich jetzt):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uploader\einrichten.ps1 -Autostart
```

Die Aufgabe startet den Uploader selbst mit `-ExecutionPolicy Bypass`, dafür muss also nichts umgestellt werden, und über `conhost --headless` ganz ohne Fenster. Wer den Autostart vor dieser Änderung (10.12.2026) eingerichtet hat und bei der Anmeldung kurz ein PowerShell-Fenster sieht: denselben Befehl noch einmal ausführen, er ersetzt die Aufgabe.

Was er tut, steht in `uploader\uploader.log`. Kann er nicht senden (kein Netz, Cloudflare gestört), versucht er es nach 60 s wieder. Lehnt die Seite einen Scan ab (steht mit Grund im Protokoll), schickt er ihn nicht noch einmal; der nächste Vollscan geht wieder normal. Wieder entfernen: dasselbe mit `-Entfernen` statt `-Autostart`.

### 5. Im Browser

Die Seite fragt einmal nach dem Token und merkt sich die Anmeldung ein Jahr (Cookie, nur für diese Seite). Wer den Token ändern will: `einrichten.ps1 -NeuerToken` (wie oben mit `powershell -NoProfile -ExecutionPolicy Bypass -File`), das neue Secret bei Cloudflare eintragen, neu anmelden.

## Die Seiten

- **Übersicht:** die Häuser mit ihrem letzten Scan, die letzten Scans.
- **Suche** (oben): nach Namen oder Item-ID.
- **Gegenstand:** Preis pro Stück und angebotene Stück beider Häuser als Verlauf (14 / 30 / 90 Tage / alles; Tiefstpreis des Tages oder letzter Scan des Tages), der aktuelle Stand je Haus mit Mittel über 14 Tage, eine Tabelle pro Tag mit dem Unterschied zwischen den Häusern.
- **Beide Häuser:** der letzte Scan jedes Hauses nebeneinander, sortierbar, mit Filter nach Name, Preis und Stück.
- **Änderungen:** was seit dem vorigen Scan, 1, 7 oder 14 Tagen gefallen oder gestiegen ist, was neu im Angebot ist und was verschwunden ist.

## Daten und Grenzen

- **Tabellen:** `scans` hält jeden Scan als Text, wie conUI ihn schrieb, 30 Tage lang (`KEEP_SCAN_DAYS`; für *Beide Häuser* und *Änderungen*). `daily` hält eine Zeile pro Gegenstand, Haus und Tag (Kalendertag in Berlin): den Tiefstpreis aller Scans des Tages und Preis, Stück und Angebote des neuesten. Bei Cloudflare bleibt sie für immer, außer `KEEP_DAILY_DAYS` ist gesetzt; der eigene Server hält 183 Tage. `items` hält Namen und Qualität.
- **D1 Free:** 100.000 geschriebene Zeilen am Tag. Der erste Scan eines Hauses am Tag schreibt eine Zeile pro Gegenstand (Horde etwa 7.000, Neutral etwa 5.000); weitere Scans desselben Tages schreiben nur Zeilen, die sich geändert haben. Das reicht für viele Scans am Tag. Die Datenbank darf im Free-Plan 500 MB groß werden; das reicht für etwa zwei bis drei Jahre Tageszeilen. Danach alte Tage löschen, z. B. in der D1-Konsole: `DELETE FROM daily WHERE day < (strftime('%s','now','-2 years') / 86400);`
- **Worker Free:** 10 ms Rechenzeit pro Anfrage. Die Datenbank rechnet die Zeilen eines Scans selbst aus dem JSON (`json_each`), der Worker prüft ihn nur.

## Was der Uploader schickt und holt

Er schickt nur den JSON-Text aus `EldoUIAuctionExport`: das Haus (z. B. `Region-PvE - Neutral`), die Zeit des Scans und pro Gegenstand ID, Name, Qualität, niedrigsten Stückpreis, Stück und Angebote. Keinen Konto- oder Ordnernamen, keinen Charakternamen. Das Token geht nur im `Authorization`-Header an deine eigene Adresse.

Und er holt etwa alle 10 Minuten die **Marktdaten fürs Addon** (`GET /api/addon-data`, mit ETag): die fertige Datei `Data.lua` mit dem letzten Scan jedes Hauses und den Tagestiefstpreisen der letzten 14 Tage. `Data.lua` ist Lua-Code, den das Spiel ausführt. Darum prüft der Uploader die **ganze Datei Zeile für Zeile** gegen den Vertrag (nur ASCII und LF, feste Kopf- und Endzeilen, Hausschlüssel nur aus Buchstaben, Ziffern, Leerzeichen und `. _ ' -` plus ` - Alliance|Horde|Neutral`, Datenzeilen nur aus Ziffern und Kommas, `items` = Zahl der Zeilen) und ersetzt `<WoW>\Interface\AddOns\EldoUI_MarketData\Data.lua` erst dann, über eine Datei daneben; eine kaputte oder verfälschte Antwort ersetzt nie eine gute Datei. Die Adresse muss `https://` sein (`http://` nur für localhost). Nach einer Fehlerantwort wartet er eine Stunde; bietet der Server keine Marktdaten an (404/501, z. B. die Cloudflare-Seite), meldet er das einmal und fragt erst nach 6 Stunden wieder. Den Ordner legt er nicht an (er kommt mit conUI). Hat ein conUI-Update die Datei durch seinen Platzhalter (`-- EldoUI_MarketData 1 placeholder`) ersetzt, schreibt er sie innerhalb einer Minute neu. conUI liest sie beim Login bzw. nach `/reload`. Abschalten: `"marktdaten": false` in `uploader\config.json` (oder `einrichten.ps1 -Marktdaten aus`).

Die Marktdaten gibt es nur auf dem **eigenen Server** ([docs/eigener-server.md](docs/eigener-server.md)); dort sind sie an. Bei Cloudflare ist `/api/addon-data` aus (Antwort 501), denn ein Aufbau liest die ganze Tabelle `daily` (bei 183 Tagen 3,6 Mio. D1-Lesezeilen, Free: 5 Mio. am Tag) und braucht weit mehr als 10 ms Rechenzeit. Einschalten ließe er sich mit der Variable `ADDON_DATA=1`; davon ist abzuraten.

Das Format (Version 1) legt conUI fest: [docs/wiki/auction-market-data.md im conUI-Repo](https://github.com/con1338/conUI/blob/main/docs/wiki/auction-market-data.md). Je Haus eine Zeile pro Gegenstand `id,preis,stück,angebote,d0,…,d13` mit den Tagestiefstwerten der UTC-Tage; keine Namen. Der Server rechnet die Berliner Tage aus `daily` auf denselben Kalendertag in UTC um (1–2 Stunden Verschiebung, für den Median ohne Belang); zwischen 22 und 24 Uhr UTC, wenn Berlin schon den nächsten Tag hat, zählt dessen Zeile zum heutigen UTC-Tag (`d0`).

## Freunde einladen (Lesezugang)

Ein Freund kann die Seite ansehen, ohne den `AH_TOKEN` zu bekommen. Mit einem Lese-Token sieht er alles, kann aber nichts hochladen. Den Zugang beendest du für ihn allein, ohne dass sich sonst etwas ändert. Er braucht weder conUI noch den Uploader; mit conUI und dem Uploader (eingerichtet mit seinem Lese-Token: `einrichten.ps1 -Url … -Token <lese-token>`) bekommt er auch die Marktdaten ins Addon. Die Seite zeigt die Häuser, die du schickst, also nur deine PvE-Häuser.

1. **Token erzeugen**, z. B. in PowerShell (32 zufällige Zeichen, ohne Komma, Doppelpunkt und Leerzeichen):
   ```powershell
   $b = New-Object byte[] 24; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b).TrimEnd("=").Replace("+","-").Replace("/","_")
   ```
2. **Secret eintragen:** Worker `wow-auktionen` › *Settings* › *Variables and Secrets* › Secret **`LESE_TOKENS`**. Ein Eintrag pro Freund, `Name:Token`, getrennt durch Komma oder Zeilenumbruch, z. B. `Anna:3hQx…,Ben:Zp9_…`. Der Name ist nur für dich. Ein Token muss mindestens 20 Zeichen haben. Trenner sind nur Komma und Zeilenumbruch, kein Semikolon. Jeden Token nur einmal vergeben und nie den `AH_TOKEN` selbst eintragen. Steht derselbe Token unter zwei Namen, bleibt die Anmeldung gültig, solange er noch unter einem steht. Ungültige Einträge werden übergangen und einmal in den Worker-Logs gemeldet (*Observability* › *Logs*: „LESE_TOKENS: … ungültige Einträge übergangen“, nur Anzahl und Grund, nie der Token). Mit Node geht es auch so: `npx wrangler secret put LESE_TOKENS`. Auf dem eigenen Server steht `LESE_TOKENS` stattdessen in `/etc/wow-auktionen.env` (siehe [docs/eigener-server.md](docs/eigener-server.md)).
3. **Anmelden:** Der Freund öffnet die Seite und gibt seinen Token ein. Unten auf der Seite steht dann „Mit Lesezugang angemeldet“.
4. **Zugang beenden:** den Eintrag aus `LESE_TOKENS` löschen. Seine Anmeldung gilt dann sofort nicht mehr, alle anderen bleiben.

Den Token gibst du dem Freund am besten auf einem anderen Weg als den Link zur Seite. Hochladen kann weiterhin nur der `AH_TOKEN`.

## Eigener Server mit stündlichem Abruf

Seite, Datenbank und Abruf können auch in einem eigenen Container laufen (z. B. LXC auf Proxmox), ohne die Grenzen von Cloudflare: `server/server.mjs` beantwortet die Seite mit demselben Worker, nur mit SQLite statt D1, und ein systemd-Timer holt jede Stunde um Minute 45 die drei PvE-Häuser von Blizzard. Die Gegenstandsnamen (Deutsch, mit Qualität) holt derselbe Abruf von Blizzards API, nur für Gegenstände ohne Namen; etwa 97 % kennt Blizzard. Damit braucht es keinen conUI-Export mehr. conUI-Scans sind nur noch Ergänzung: Ihre Namen gehen vor, und sie benennen die wenigen neuen Forever-Gegenstände, die Blizzards API nicht kennt. Einrichten, Umzug der D1-Daten, Updates und der Zugang von außen über einen Cloudflare Tunnel: [docs/eigener-server.md](docs/eigener-server.md).

Bei Cloudflare läuft alles weiter wie bisher. Rohe Scans bleiben dort wie hier `KEEP_SCAN_DAYS` (Standard 30) Tage; Tageszeilen bei Cloudflare für immer, außer `KEEP_DAILY_DAYS` ist als Variable gesetzt. Dann löscht der erste Upload jedes Tages die alten Tage; das liest bei D1 einmal die ganze Tabelle `daily` (so viele Lesezeilen, wie sie Zeilen hat; Free-Plan 5 Mio. am Tag).

## Über Blizzards Web-API

Die Häuser lassen sich ohne Spiel holen: `scripts/blizzard-abruf.mjs` fragt die Game-Data-API von Blizzard (`dynamic-forever-eu`) und macht aus jedem Haus einen Scan im selben Format und mit demselben Schlüssel wie conUI (`Region-PvE - Alliance`, `- Horde`, `- Neutral`). Es braucht einen eigenen API-Client von Blizzard (`BLIZZARD_CLIENT_ID`, `BLIZZARD_CLIENT_SECRET`) und schreibt mit `--out <ordner>` Dateien oder schickt mit `--upload <url>` (und `AH_TOKEN`) an den Server. Auf dem eigenen Server macht das der Timer.

Welche Haus-ID zu welchem Haus gehört, sagt die API nicht. Die Vorgabe (Allianz 111, Horde 114, neutral 117) folgt den Community-Angaben; prüfen lässt sie sich, indem man kurz nach einem Spiel-Scan `--out` mit `--regelsatz PvE` und `--regelsatz PvP` laufen lässt und ein paar Preise mit der Seite vergleicht.

Nicht stündlich an die Cloudflare-Seite schicken: Dort sprengen stündliche API-Scans die D1-Schreibgrenze des Free-Plans. Was die API liefert: [docs/blizzard-api.md](docs/blizzard-api.md).

## Optional: Cloudflare Access

Statt (oder zusätzlich zu) der Anmeldung mit dem Token kann Cloudflare Access die Seite nur für deine E-Mail öffnen (Worker › *Settings* › *Domains & Routes* › workers.dev › *Cloudflare Access*). Der Uploader kommt dann nicht mehr durch, außer der Pfad `/api/upload` bekommt in der Access-Anwendung eine *Bypass*-Regel; den Token prüft der Worker dort weiterhin.

## Entwickeln

```powershell
npm install
npm test          # Worker (D1 und SQLite) + Uploader (nur Windows) + API-Umrechnung + Seite (Playwright)
npm run dev       # http://127.0.0.1:8787, Token aus .dev.vars (AH_TOKEN=...)
node server/server.mjs   # der eigene Server lokal: AH_TOKEN und DB_PATH (z. B. ./test.db) setzen
```
