# Eigener Server (LXC auf Proxmox)

Seite, Datenbank und stündlicher Abruf von Blizzard laufen in einem Container auf dem eigenen Proxmox statt bei Cloudflare. Damit fallen die Grenzen des Free-Plans weg (100.000 geschriebene D1-Zeilen am Tag, 500 MB, 10 ms CPU). Von außen erreichbar ist die Seite über einen Cloudflare Tunnel unter `https://auktionen.<deine-domain>`.

- `server/server.mjs` liefert `public/` aus und beantwortet `/api/*` mit demselben `src/worker.js` wie bei Cloudflare, nur mit SQLite (`node:sqlite`) statt D1. Keine Abhängigkeiten, kein `npm ci`.
- `scripts/blizzard-abruf.mjs` holt jede Stunde um Minute 45 die drei PvE-Häuser und schickt sie an den Server (`deploy/wow-auktionen-abruf.timer`). Danach holt es fehlende Gegenstandsnamen (Deutsch, mit Qualität) von Blizzards API; einmal am Anfang alle auf einmal (`deploy/wow-auktionen-namen.service`, etwa eine halbe Minute). Gemessen kennt Blizzard 97 % der Gegenstände; der Rest sind neue Forever-Gegenstände, die nur ein conUI-Scan benennen kann.
- Aufbewahrung: rohe Scans 30 Tage (`KEEP_SCAN_DAYS`), das ist auch der Stundenverlauf; Tageszeilen 183 Tage (`KEEP_DAILY_DAYS`). `daily` wird bei jedem Upload geschrieben (nur geänderte Zeilen), aufgeräumt beim ersten Upload jedes Tages.
- Der Cloudflare-Worker bleibt vorerst als Rückfall stehen (Workers Builds deployt `main` weiter); wie man ihn später stilllegt, steht [am Ende](#cloudflare-worker-später-stilllegen).

**Nicht selbst ausgeführt** (keine passende Umgebung): Proxmox, alles mit `apt`, `systemctl`, `journalctl`, `runuser`, `cloudflared` und der Export der echten D1 (`--remote`). Die systemd-Dateien sind mit `systemd-analyze verify` geprüft. Server, Abruf mit `--upload` an den Server, Import eines D1-Exports und der Vergleich mit `wrangler dev` (214 Antworten, alle gleich) liefen in einer Linux-Sandbox mit Node 22.

## Checkliste

**Teil A: heute Abend, geht schon vor dem Merge**

- [ ] A1 Container in Proxmox anlegen
- [ ] A2 System aktualisieren, Pakete, automatische Updates
- [ ] A3 Node.js 24
- [ ] A4 Benutzer, Datenordner, Repo
- [ ] A5 Secrets in `/etc/wow-auktionen.env`
- [ ] A6 cloudflared und Tunnel für `auktionen.<deine-domain>`

**Teil B: nach dem Merge dieses PRs**

- [ ] B1 `git pull`
- [ ] B2 Server als Dienst starten, lokal prüfen
- [ ] B3 Daten von Cloudflare umziehen (vor dem ersten Abruf; für den bisherigen Verlauf)
- [ ] B4 Abruf einmal von Hand, Namen einmal füllen, dann den Timer einschalten
- [ ] B5 Seite über die Domain prüfen
- [ ] B6 Uploader auf dem PC auf die neue Adresse umstellen (für die letzten Namen) oder abschalten
- [ ] B7 Freunde über `LESE_TOKENS`

**Danach:** [Prüfen](#prüfen) und, wenn nötig, [typische Fehler](#typische-fehler).

---

## Teil A: Container vorbereiten (ohne diesen PR)

### A1 Container anlegen

In Proxmox *Create CT*:

| | |
|---|---|
| Vorlage | Debian 13 standard |
| Unprivilegiert | ja |
| Features | Nesting an |
| CPU / RAM / Swap | 2 Kerne, 2048 MB, 512 MB |
| Disk | 20 GB |
| Optionen | *Start at boot* an |
| Zeitzone | Europe/Berlin (im Assistenten, oder in A2 per Befehl) |

Netzwerk und das nächtliche Backup über den PBS richtest du selbst ein. Für das Backup genügt der Schnappschuss des Containers: SQLite mit WAL übersteht ihn wie einen Stromausfall.

Platzbedarf: etwa 15 MB rohe Scans am Tag (3 Häuser × 24 × ~210 KB), bei 30 Tagen rund 450 MB, dazu bis etwa 200 MB Tageszeilen für 6 Monate.

Alle folgenden Befehle als root im Container (Proxmox › Container › *Console*, oder `pct enter <ID>` auf dem Host).

### A2 System, Pakete, automatische Updates

Zeitzone (der Abruf läuft unabhängig davon jede Stunde um :45):

```sh
timedatectl set-timezone Europe/Berlin
```

```sh
apt update && apt full-upgrade -y
```

```sh
apt install -y curl git ca-certificates sqlite3 unattended-upgrades
```

Sicherheitsupdates automatisch einspielen (die Frage mit *Ja* beantworten):

```sh
dpkg-reconfigure --priority=low unattended-upgrades
```

### A3 Node.js 24

```sh
curl -fsSL https://deb.nodesource.com/setup_24.x -o /root/nodesource_setup.sh
```

```sh
bash /root/nodesource_setup.sh && apt install -y nodejs && node -v
```

`node -v` soll `v24.…` zeigen. Node liegt dann unter `/usr/bin/node`; die Dienste erwarten es dort.

### A4 Benutzer, Datenordner, Repo

```sh
useradd --system --create-home --home-dir /opt/wow-auktionen --shell /usr/sbin/nologin auktionen
```

```sh
install -d -o auktionen -g auktionen -m 750 /var/lib/wow-auktionen
```

Das Repo ist öffentlich, das Klonen braucht keine Anmeldung:

```sh
runuser -u auktionen -- git clone https://github.com/con1338/wow-auktionen.git /opt/wow-auktionen/app
```

### A5 Secrets

Eine leere Datei, nur für root lesbar (systemd liest sie vor dem Start und gibt die Werte an die Dienste):

```sh
install -m 600 /dev/null /etc/wow-auktionen.env
```

```sh
nano /etc/wow-auktionen.env
```

Inhalt (eine Variable pro Zeile, keine Anführungszeichen):

```sh
# Pflicht: Anmeldung auf der Seite und Upload. Derselbe Token wie bisher bei Cloudflare
# (steht in uploader\config.json auf dem PC, Feld "token"): Anmeldungen und Uploader bleiben gültig.
AH_TOKEN=…
# Pflicht für den Abruf: dein API-Client bei Blizzard (develop.battle.net).
BLIZZARD_CLIENT_ID=…
BLIZZARD_CLIENT_SECRET=…
# Lesezugänge für Freunde (freiwillig): Name:Token, mehrere nur mit Komma trennen.
LESE_TOKENS=
# Hinter dem Cloudflare Tunnel: Login setzt das Secure-Cookie. Der Server lauscht nur auf 127.0.0.1.
TRUST_PROXY=1
# Freiwillig, das sind die Vorgaben:
# KEEP_SCAN_DAYS=30
# KEEP_DAILY_DAYS=183
```

Speichern mit Strg+O, Enter, Strg+X.

`PORT` und `DB_PATH` gibt es auch, aber hier bitte nicht ändern: Port 8787 steht fest in der Abruf-Unit und im Tunnel, der Pfad der Datenbank im Import (B3). Wer sie doch ändert, muss dort mitziehen.

### A6 cloudflared und Tunnel

Paketquelle von Cloudflare und `cloudflared`:

```sh
mkdir -p --mode=0755 /usr/share/keyrings
```

```sh
curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg | tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null
```

```sh
echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' | tee /etc/apt/sources.list.d/cloudflared.list
```

```sh
apt update && apt install -y cloudflared
```

Voraussetzung: Deine Domain liegt schon als Zone bei Cloudflare (Nameserver bei Cloudflare).

Im Cloudflare-Dashboard *Networking* › *Tunnels* › Tunnel anlegen, Art *Cloudflared*, Name `wow-auktionen`. (Cloudflare benennt Menüs gelegentlich um; die Begriffe *Tunnels*, *Routes* und *Published application* findet man über die Suche im Dashboard.) Das Dashboard zeigt einen Befehl mit einem langen Token; davon nur diesen Teil im Container ausführen:

```sh
cloudflared service install <TOKEN>
```

Im Dashboard steht der Tunnel dann auf *Healthy*. Weiter im Tunnel unter *Routes* › *Add route* › *Published application*: Subdomain `auktionen`, Domain `<deine-domain>`, *Service URL* `http://127.0.0.1:8787` (mit `http://`, nicht https).

Bis Teil B läuft, antwortet `https://auktionen.<deine-domain>` mit einem Fehler 502: Der Tunnel steht, der Server noch nicht.

**Optional: Cloudflare Access** (Anmeldung per E-Mail vor der Seite, zusätzlich zum Token): *Zero Trust* › *Access* › *Applications* › *Add* › *Self-hosted*, Adresse `auktionen.<deine-domain>`, Regel *Allow* für deine E-Mail (und die deiner Freunde). Schickt der Uploader vom PC weiter Spiel-Scans, braucht der Pfad `/api/upload` eine eigene Regel mit *Bypass*; den Token prüft der Server dort weiterhin. Der stündliche Abruf geht direkt an `127.0.0.1` und ist davon nicht betroffen.

---

## Teil B: Dienste starten (nach dem Merge)

### B1 Neuen Stand holen

```sh
runuser -u auktionen -- git -C /opt/wow-auktionen/app pull --ff-only
```

### B2 Server als Dienst

```sh
cp /opt/wow-auktionen/app/deploy/wow-auktionen.service /opt/wow-auktionen/app/deploy/wow-auktionen-abruf.service /opt/wow-auktionen/app/deploy/wow-auktionen-abruf.timer /opt/wow-auktionen/app/deploy/wow-auktionen-namen.service /etc/systemd/system/
```

```sh
systemctl daemon-reload
```

```sh
systemctl enable --now wow-auktionen.service
```

```sh
systemctl status wow-auktionen.service --no-pager
```

Lokal prüfen; `401` heißt: läuft und will eine Anmeldung.

```sh
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/api/status
```

Den Timer noch nicht einschalten: Der Import in B3 geht nur in eine Datenbank ohne Scans.

### B3 Daten von Cloudflare umziehen

Empfohlen für den bisherigen Preisverlauf. Für die Namen ist B3 nicht nötig: Die holt B4 von Blizzard. Der Import bringt aber die Namen aus den bisherigen conUI-Scans mit, auch für die wenigen Gegenstände, die Blizzard nicht kennt; Namen aus Spiel-Scans gehen immer vor.

**Export auf dem PC**, im Ordner dieses Repos (Node ist dort für `npm test` ohnehin da; `wrangler login` öffnet den Browser). Vorher keinen Vollscan mehr hochladen, damit nichts dazwischenkommt:

```powershell
npx wrangler login
```

```powershell
npx wrangler d1 export wow-auktionen --remote --output d1.sql
```

Während des Exports beantwortet D1 kurz keine anderen Anfragen. (Im Container ginge es auch, braucht dann aber `npm ci` und ein API-Token mit D1-Leserecht in `CLOUDFLARE_API_TOKEN` und `CLOUDFLARE_ACCOUNT_ID`.)

Prüfsumme auf dem PC notieren:

```powershell
Get-FileHash d1.sql
```

**In den Container**, vom Proxmox-Host aus (Datei vorher vom PC auf den Host kopieren, z. B. mit `scp`; `<ID>` ist die Nummer des Containers):

```sh
pct push <ID> d1.sql /var/lib/wow-auktionen/d1.sql
```

Im Container die Prüfsumme vergleichen; sie muss dieselbe sein wie auf dem PC (PowerShell zeigt sie in Großbuchstaben). Eine abgebrochene Übertragung fiele sonst nur auf, wenn sie mitten in einer Zeile endet:

```sh
sha256sum /var/lib/wow-auktionen/d1.sql
```

**Einspielen**, im Container:

```sh
systemctl stop wow-auktionen.service
```

```sh
chown auktionen:auktionen /var/lib/wow-auktionen/d1.sql
```

```sh
runuser -u auktionen -- node --disable-warning=ExperimentalWarning /opt/wow-auktionen/app/scripts/d1-import.mjs /var/lib/wow-auktionen/d1.sql
```

Erwartete Ausgabe (die Zahlen sind bei dir andere):

```text
/var/lib/wow-auktionen/auktionen.db: 27328 Anweisungen eingespielt
  houses  3 Zeilen
  items   7666 Zeilen
  scans   7 Zeilen
  daily   19647 Zeilen
  meta    fehlt
Prüfung: ok; 0.2 s
Hinweis: Tabelle meta fehlt. Bei einem Export vom bisherigen Cloudflare-Worker ist das normal. Hast du die Prüfsummen in B3 verglichen, ist alles in Ordnung.
```

`meta fehlt` und der Hinweis sind bei einem Export vom bisherigen Worker normal (er kennt diese Tabelle noch nicht). Wichtig ist `Prüfung: ok` und dass houses, items, scans und daily Zeilen haben. Ist der Export unvollständig, bricht der Import mit „Der Export ist unvollständig … Nichts eingespielt“ ab; dann die Datei neu übertragen (Prüfsumme). Die Datei wird Stück für Stück gelesen; auch ein Export von mehreren hundert MB passt in die 2 GB. Meldet es „enthält schon Daten“, lief schon ein Abruf; dann die Datenbank wegräumen und noch einmal:

```sh
mkdir -p /var/lib/wow-auktionen/alt && mv /var/lib/wow-auktionen/auktionen.db* /var/lib/wow-auktionen/alt/
```

Danach:

```sh
systemctl start wow-auktionen.service
```

```sh
rm /var/lib/wow-auktionen/d1.sql
```

### B4 Abruf von Hand, dann jede Stunde

```sh
systemctl start wow-auktionen-abruf.service
```

```sh
journalctl -u wow-auktionen-abruf.service -n 20 --no-pager
```

Erwartet: je Haus eine Zeile mit Stand, Auktionen und „hochgeladen“, danach eine Zeile „Namen: …“ (beim ersten Mal höchstens 300). Dann einmal alle fehlenden Namen auf einmal (gemessen: 7.659 Gegenstände, 28 s, 542 Anfragen an Blizzard; 97 % bekommen einen Namen):

```sh
systemctl start wow-auktionen-namen.service
```

```sh
journalctl -u wow-auktionen-namen.service -n 5 --no-pager
```

Erwartet etwa: „Namen: 7359 ohne Namen, 7104 gefunden, 255 bei Blizzard unbekannt, 7104 geschrieben …“. Die unbekannten fragt der stündliche Abruf erst nach 7 Tagen wieder (Negativ-Cache in `/var/lib/wow-auktionen/namen-cache.json`). Neue Gegenstände benennt danach der stündliche Abruf (höchstens 300 je Lauf, 2 Minuten). Nach einem Neuaufbau der Datenbank genügt es, diesen Dienst noch einmal zu starten.

Dann den Timer:

```sh
systemctl enable --now wow-auktionen-abruf.timer
```

```sh
systemctl list-timers wow-auktionen-abruf.timer --no-pager
```

War der Container zur Minute 45 aus, holt `Persistent=true` den Abruf nach dem Start nach.

### B5 Über die Domain

`https://auktionen.<deine-domain>` im Browser öffnen, mit dem `AH_TOKEN` anmelden. Die Übersicht zeigt drei Häuser; *Beide Häuser* vergleicht Horde mit Neutral (oben umstellbar).

### B6 Uploader und conUI

Der Uploader auf dem PC hat jetzt zwei Aufgaben: Er holt etwa alle 10 Minuten die **Marktdaten fürs Addon** von deinem Server (`/api/addon-data`, mit ETag, meist nur „unverändert“) und schreibt sie nach `<WoW>\Interface\AddOns\EldoUI_MarketData\Data.lua`; conUI zeigt die Preise nach dem nächsten Login bzw. `/reload`. Und er schickt conUI-Vollscans, falls du welche machst. Preise und fast alle Namen kommen von Blizzard; etwa 3 % der Gegenstände (neue Forever-Gegenstände) benennt nur ein conUI-Scan, z. B. einmal die Woche.

Uploader auf die neue Adresse umstellen (die URL in `uploader\config.json` zeigt dann auf deine Domain):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uploader\einrichten.ps1 -Url https://auktionen.<deine-domain>
```

Der Token in `uploader\config.json` muss dem `AH_TOKEN` im Container entsprechen (derselbe wie bisher, dann passt es). Die Adresse muss `https://` sein (`http://` nimmt der Uploader nur für localhost an). Mit Cloudflare Access braucht der Uploader eine *Bypass*-Regel für `/api/upload` und `/api/addon-data`; ohne sie antwortet Access mit 403 bzw. einer Weiterleitung, der Uploader meldet das und versucht es später erneut (Scans gehen dabei nicht verloren).

Wichtig: Erst umstellen, dann den Uploader aktualisieren. Die Cloudflare-Seite (`*.workers.dev`) bietet keine Marktdaten an (501): Der Uploader meldet dann einmal „auf diesem Server nicht verfügbar“ und fragt nur alle 6 Stunden wieder, aber erst der eigene Server liefert die Datei. Dort ist der Endpunkt von selbst an (`ADDON_DATA=0` in `/etc/wow-auktionen.env` schaltet ihn ab).

Läuft der Uploader schon (Autostart), danach einmal neu einrichten, damit die neue Fassung startet:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uploader\einrichten.ps1 -Autostart
```

Im Protokoll (`uploader\uploader.log`) steht dann „Marktdaten: Data.lua geschrieben (… KB)“. „Antwort verworfen (…)“ heißt: Die Datei entsprach nicht dem Vertrag und wurde nicht geschrieben (die alte bleibt); dann ist der Server-Stand älter oder neuer als der Uploader, oder jemand hat die Antwort verfälscht. Fehlt der Ordner `EldoUI_MarketData` (er kommt mit conUI), steht dort einmal ein Hinweis, bis er da ist. Die Marktdaten lassen sich mit `einrichten.ps1 -Marktdaten aus` abschalten.

Wer weder Marktdaten im Addon noch conUI-Scans will, schaltet ganz ab: Autostart entfernen und in conUI Einstellungen › Auktionshaus › *Vollscans für eine Webseite speichern* aus.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uploader\einrichten.ps1 -Entfernen
```

### B7 Freunde

Einen Token erzeugen (im Container):

```sh
node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
```

In `/etc/wow-auktionen.env` eintragen, z. B. `LESE_TOKENS=Anna:<token>,Ben:<token>`, dann:

```sh
systemctl restart wow-auktionen.service
```

Mit conUI kann der Freund die Preise auch im Addon sehen: Er richtet den Uploader mit seinem Lese-Token ein; der holt dann nur die Marktdaten (Scans hochladen darf ein Lese-Token nicht):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uploader\einrichten.ps1 -Url https://auktionen.<deine-domain> -Token <sein-token> -Wow "<sein WoW-Ordner>"
```

Der Freund meldet sich auf `https://auktionen.<deine-domain>` mit seinem Token an; unten steht dann „Mit Lesezugang angemeldet“. Zugang beenden: Eintrag löschen, neu starten. Die Regeln (jeder Token nur einmal, nie der `AH_TOKEN`) stehen in der README unter *Freunde einladen*.

---

## Prüfen

Beide Dienste und der nächste Abruf:

```sh
systemctl status wow-auktionen.service --no-pager
```

```sh
systemctl list-timers wow-auktionen-abruf.timer --no-pager
```

Die letzten Abrufe (jeder etwa 3 s, drei Zeilen „hochgeladen“ und eine „Namen: …“):

```sh
journalctl -u wow-auktionen-abruf.service --since today --no-pager
```

Der Server selbst (Fehler, Warnungen zu `LESE_TOKENS`):

```sh
journalctl -u wow-auktionen.service -f
```

Nach der nächsten Minute 45: Auf der Übersicht steht bei jedem Haus ein Scan von vor wenigen Minuten (Blizzards Stand ist von etwa :37).

In die Datenbank schauen geht jederzeit (nur lesen, z. B. `sqlite3 /var/lib/wow-auktionen/auktionen.db "SELECT count(*) FROM scans"`). **Vor jedem Schreiben mit sqlite3** (UPDATE, DELETE, …) den Dienst stoppen: Eine fremde Schreibsperre hält den Server bis zu 5 s an, danach schlägt ein Upload fehl.

Größe der Datenbank:

```sh
du -sh /var/lib/wow-auktionen
```

## Update

```sh
runuser -u auktionen -- git -C /opt/wow-auktionen/app pull --ff-only
```

```sh
systemctl restart wow-auktionen.service
```

`npm ci` ist nicht nötig: Server und Abruf brauchen nur Node; `node_modules` dient nur den Tests und wrangler. Der Abruf nimmt beim nächsten Lauf von selbst die neue Fassung. Haben sich Dateien in `deploy/` geändert, sie wie in B2 neu kopieren und `systemctl daemon-reload`.

## Typische Fehler

**Dienst startet nicht, `status=226/NAMESPACE`:** Der Container verträgt die Härtung nicht (mit Nesting sollte sie gehen). Dann für alle drei Dienste abschalten. Jeder der drei folgenden Befehle öffnet einen Editor; dort jeweils den Block darunter eintragen und speichern:

```sh
systemctl edit wow-auktionen.service
```

```sh
systemctl edit wow-auktionen-abruf.service
```

```sh
systemctl edit wow-auktionen-namen.service
```

Das leere `ReadWritePaths=` gehört dazu: Es richtet sonst selbst einen eigenen Mount-Namespace ein, und der Fehler bliebe.

```ini
[Service]
ProtectSystem=no
ProtectHome=no
PrivateTmp=no
ReadWritePaths=
```

```sh
systemctl restart wow-auktionen.service
```

**Dienst startet nicht, `status=203/EXEC`:** Node liegt nicht unter `/usr/bin/node` (`command -v node` zeigt, wo). A3 wiederholen.

**`/api/status` antwortet 503:** `AH_TOKEN` fehlt in `/etc/wow-auktionen.env` oder ist kürzer als 20 Zeichen. Eintragen, `systemctl restart wow-auktionen.service`.

**Abruf meldet `Token: HTTP 401`:** `BLIZZARD_CLIENT_ID` oder `BLIZZARD_CLIENT_SECRET` falsch.

**Abruf meldet `Upload …: HTTP 401`:** Der Server kennt einen anderen `AH_TOKEN` als der Abruf; beide lesen dieselbe Datei, also nach einer Änderung den Server neu starten.

**Abruf meldet „keine Auktionen“ oder „verschiedenen Ständen“:** Blizzard lieferte ein leeres Haus oder war mitten im Schreiben; für dieses Haus gibt es diese Stunde keinen Scan, der nächste Abruf holt es. Hält es an, `journalctl -u wow-auktionen-abruf.service` lesen.

**Die Domain zeigt 502:** Der Tunnel steht, der Server antwortet nicht. `systemctl status wow-auktionen.service` und lokal mit `curl` prüfen (B2). Im Tunnel unter *Routes* muss die *Service URL* `http://127.0.0.1:8787` sein (mit `http://`, nicht https).

**Cookie ohne `Secure`** (in den Entwicklerwerkzeugen des Browsers zu sehen): `TRUST_PROXY=1` fehlt oder der Server wurde danach nicht neu gestartet. Die Anmeldung klappt auch so, das Cookie ginge dann nur auch über http mit.

**Import meldet „enthält schon Daten“:** siehe B3.

## Cloudflare-Worker später stilllegen

Bis der eigene Server eine Weile stabil läuft, bleibt der Worker bei Cloudflare als Rückfall stehen. Seine D1-Daten sind nach dem Umzug eingefroren: Der Abruf schickt nur an den eigenen Server, und der Uploader schickt an die neue Adresse oder ist ab (B6). Stilllegen, wenn es so weit ist:

1. **Keine Deploys mehr:** Cloudflare-Dashboard › *Workers & Pages* › `wow-auktionen` › *Settings* › *Build* › die Verbindung zum Git-Repository trennen. Dann baut ein Push auf `main` nichts mehr bei Cloudflare.
2. **Worker löschen:** dieselbe Seite › *Settings* › ganz unten *Delete*. Die Adresse `wow-auktionen.<subdomain>.workers.dev` antwortet danach nicht mehr.
3. **D1 löschen** (erst, wenn der Import geprüft ist und der PBS ein Backup des Containers hat): *Storage & Databases* › *D1* › `wow-auktionen` › *Settings* › *Delete*.

`wrangler.jsonc` und die Cloudflare-Teile der README können im Repo bleiben; sie stören den eigenen Server nicht.
