# Eigener Server (LXC auf Proxmox)

Seite, Datenbank und stündlicher Abruf von Blizzard laufen in einem Container auf dem eigenen Proxmox. Von außen erreichbar ist die Seite über einen Cloudflare Tunnel unter `https://auktionen.<deine-domain>`.

- `server/server.mjs` liefert `public/` aus und beantwortet `/api/*` mit `src/worker.js`, die Daten liegen in SQLite (`node:sqlite`). Server und Abruf haben keine Abhängigkeiten; nur die Musterauswertung braucht das SDK von Anthropic (`npm ci --omit=dev`, [B7](#b7-musterauswertung-mit-claude-freiwillig)).
- `scripts/muster-analyse.mjs` sucht alle 2 Tage Muster in den Scans (Wochentag, Uhrzeit, Spanne zwischen Häusern, Einbrüche, Nachfrage), prüft sie im Backtest und lässt sie von Claude beurteilen (`deploy/wow-auktionen-muster.timer`). Die Seite zeigt sie unter *Muster*.
- `scripts/blizzard-abruf.mjs` holt jede Stunde um Minute 45 die drei PvE-Häuser und schickt sie an den Server (`deploy/wow-auktionen-abruf.timer`). Danach holt es fehlende Gegenstandsnamen (Deutsch, mit Qualität) von Blizzards API; einmal am Anfang alle auf einmal (`deploy/wow-auktionen-namen.service`, etwa eine halbe Minute). Gemessen kennt Blizzard 97 % der Gegenstände; der Rest sind neue Forever-Gegenstände, die nur ein conUI-Scan benennen kann.
- Aufbewahrung: rohe Scans 183 Tage (`KEEP_SCAN_DAYS`), das ist auch der Stundenverlauf (für Muster nach Wochentag und Uhrzeit braucht es viele Wochen davon); Tageszeilen 183 Tage (`KEEP_DAILY_DAYS`). `daily` wird bei jedem Upload geschrieben (nur geänderte Zeilen), aufgeräumt beim ersten Upload jedes Tages.
- Wer die Seite früher bei Cloudflare (Worker und Datenbank) hatte: [Alte Cloudflare-Seite abbauen](#alte-cloudflare-seite-abbauen).

**Nicht selbst ausgeführt** (keine passende Umgebung): Proxmox, alles mit `apt`, `systemctl`, `journalctl`, `runuser` und `cloudflared`. Die systemd-Dateien sind mit `systemd-analyze verify` geprüft. Server und Abruf mit `--upload` an den Server liefen in einer Linux-Sandbox mit Node 22.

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
- [ ] B3 Abruf einmal von Hand, Namen einmal füllen, dann den Timer einschalten
- [ ] B4 Seite über die Domain prüfen
- [ ] B5 Uploader auf dem PC auf die neue Adresse umstellen (Marktdaten fürs Addon, die letzten Namen) oder abschalten
- [ ] B6 Freunde über `LESE_TOKENS`
- [ ] B7 Musterauswertung mit Claude (freiwillig)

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

Platzbedarf: etwa 13 MB rohe Scans am Tag (3 Häuser × 24 × 130–210 KB), mit dem Verkaufs-Schätzer `flow` bis etwa 18 MB; bei 183 Tagen rund 3–3,5 GB, dazu bis etwa 200 MB Tageszeilen für 6 Monate und etwa 20 MB für den letzten Stand der Auktionen (`/var/lib/wow-auktionen/vorher`). 20 GB Platte reichen also gut.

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
# Pflicht: Anmeldung auf der Seite und Upload. Derselbe Token wie in uploader\config.json auf dem PC
# (Feld "token"); einrichten.ps1 erzeugt ihn.
AH_TOKEN=…
# Pflicht für den Abruf: dein API-Client bei Blizzard (develop.battle.net).
BLIZZARD_CLIENT_ID=…
BLIZZARD_CLIENT_SECRET=…
# Lesezugänge für Freunde (freiwillig): Name:Token, mehrere nur mit Komma trennen.
LESE_TOKENS=
# Hinter dem Cloudflare Tunnel: Login setzt das Secure-Cookie. Der Server lauscht nur auf 127.0.0.1.
TRUST_PROXY=1
# Freiwillig, das sind die Vorgaben:
# KEEP_SCAN_DAYS=183
# KEEP_DAILY_DAYS=183
# Für die Musterauswertung (B7): dein API-Schlüssel von console.anthropic.com. Er steht nur hier.
# ANTHROPIC_API_KEY=…
# Freiwillig, das sind die Vorgaben: Modell, Obergrenze je Lauf und in 30 Tagen (Dollar), Tage zurück.
# MUSTER_MODELL=claude-sonnet-5-5
# MUSTER_MAX_KOSTEN=0.60
# MUSTER_MONAT_MAX=10
# MUSTER_TAGE=91
```

Speichern mit Strg+O, Enter, Strg+X.

`PORT` und `DB_PATH` gibt es auch, aber hier bitte nicht ändern: Port 8787 steht fest in den Abruf-Units und im Tunnel, und die Dienste dürfen nur unter `/var/lib/wow-auktionen` schreiben (`ReadWritePaths`). Wer sie doch ändert, muss dort mitziehen.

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

### B3 Abruf von Hand, dann jede Stunde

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

### B4 Über die Domain

`https://auktionen.<deine-domain>` im Browser öffnen, mit dem `AH_TOKEN` anmelden. Die Übersicht zeigt drei Häuser; *Beide Häuser* vergleicht Horde mit Neutral (oben umstellbar).

### B5 Uploader und conUI

Der Uploader auf dem PC hat zwei Aufgaben: Er holt etwa alle 10 Minuten die **Marktdaten fürs Addon** von deinem Server (`/api/addon-data`, mit ETag, meist nur „unverändert“) und schreibt sie nach `<WoW>\Interface\AddOns\EldoUI_MarketData\Data.lua`; conUI zeigt die Preise nach dem nächsten Login bzw. `/reload`. Und er schickt conUI-Vollscans, falls du welche machst. Preise und fast alle Namen kommen von Blizzard; etwa 3 % der Gegenstände (neue Forever-Gegenstände) benennt nur ein conUI-Scan, z. B. einmal die Woche.

Uploader auf die Adresse des Servers stellen (die URL in `uploader\config.json` zeigt dann auf deine Domain):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uploader\einrichten.ps1 -Url https://auktionen.<deine-domain>
```

Der Token in `uploader\config.json` muss dem `AH_TOKEN` im Container entsprechen. Die Adresse muss `https://` sein (`http://` nimmt der Uploader nur für localhost an). Mit Cloudflare Access braucht der Uploader eine *Bypass*-Regel für `/api/upload` und `/api/addon-data`; ohne sie antwortet Access mit 403 bzw. einer Weiterleitung, der Uploader meldet das und versucht es später erneut (Scans gehen dabei nicht verloren).

Antwortet die Adresse auf `/api/addon-data` mit 404 oder 501 (eine falsche oder alte Adresse), meldet der Uploader einmal „auf diesem Server nicht verfügbar“ und fragt erst nach 6 Stunden wieder; dann die URL prüfen.

Läuft der Uploader schon (Autostart): Nach einem `git pull` auf dem PC läuft der bisherige Uploader-Prozess mit dem alten Code weiter, bis zur nächsten Windows-Anmeldung. Dieser Befehl startet ihn mit der neuen Fassung neu:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uploader\einrichten.ps1 -Autostart
```

Im Protokoll (`uploader\uploader.log`) steht dann „Marktdaten: Data.lua geschrieben (… KB)“. „Antwort verworfen (…)“ heißt: Die Datei entsprach nicht dem Vertrag und wurde nicht geschrieben (die alte bleibt); dann ist der Server-Stand älter oder neuer als der Uploader, oder jemand hat die Antwort verfälscht. Fehlt der Ordner `EldoUI_MarketData` (er kommt mit conUI), steht dort einmal ein Hinweis, bis er da ist. Die Marktdaten lassen sich mit `einrichten.ps1 -Marktdaten aus` abschalten.

Wer weder Marktdaten im Addon noch conUI-Scans will, schaltet ganz ab: Autostart entfernen und in conUI Einstellungen › Auktionshaus › *Vollscans für eine Webseite speichern* aus.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uploader\einrichten.ps1 -Entfernen
```

### B6 Freunde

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

### B7 Musterauswertung mit Claude (freiwillig)

Alle 2 Tage um 6:50 Uhr liest `scripts/muster-analyse.mjs` die Scans der letzten 91 Tage, nimmt je Haus die 200 umsatzstärksten Gegenstände und sucht Muster: billige und teure Wochentage und Uhrzeiten, eine Spanne zwischen Fraktionshaus und neutralem Haus, die über Tage hält, kurze Einbrüche, wann Käufer zugreifen. Jedes Muster wird an der Vergangenheit geprüft (walk-forward: die Regel nur aus früheren Tagen, Gebühr abgezogen). Eine Spanne zwischen zwei Häusern zählt nach der dünneren Seite; hat das Verkaufshaus im Median weniger als 3 Angebote und zeigt der Verkaufs-Schätzer dort nicht mindestens 3 Stück weg je Tag, fällt sie weg (ein einzelnes Angebot ist kein Marktpreis). Dann geht **ein** Aufruf an Claude (`claude-sonnet-5-5`) mit den bis zu 40 besten Kandidaten, ihren Namen und Zahlen; Claude beurteilt, erklärt und ordnet sie und sortiert Rauschen aus. Die Seite zeigt das Ergebnis unter *Muster*, die Gegenstandsseite die Muster des Gegenstands. Gekauft wird nichts.

**Kosten:** Vor dem Aufruf wird die Eingabe gezählt; die Ausgabe ist durch `max_tokens` begrenzt. Der schlimmste Fall zählt doppelt (lehnt Claude ab, kann der Server die Anfrage auf einem Ersatzmodell wiederholen, *server-side fallback*). Er muss unter `MUSTER_MAX_KOSTEN` (0,60 $) und unter dem Rest von `MUSTER_MONAT_MAX` (10 $ in 30 Tagen) liegen, sonst gehen weniger Kandidaten oder gar keine hinaus. Ein Lauf kostet erwartungsgemäß um 0,10 $, alle 2 Tage also etwa 1,50–2 $ im Monat. Die tatsächlichen Kosten jedes Laufs stehen auf der Seite und im Journal.

Den Schlüssel trägst du selbst in `/etc/wow-auktionen.env` ein (A5, `ANTHROPIC_API_KEY=…`), nie in einen Chat oder in das Repo. Dann das SDK installieren (einmal, und nach Updates mit geänderter `package-lock.json`):

```sh
runuser -u auktionen -- npm ci --omit=dev --prefix /opt/wow-auktionen/app
```

```sh
cp /opt/wow-auktionen/app/deploy/wow-auktionen-muster.service /opt/wow-auktionen/app/deploy/wow-auktionen-muster.timer /etc/systemd/system/
```

```sh
systemctl daemon-reload
```

Einmal von Hand (dauert ein bis wenige Minuten):

```sh
systemctl start wow-auktionen-muster.service
```

```sh
journalctl -u wow-auktionen-muster.service -n 20 --no-pager
```

Erwartet etwa: „600 Gegenstände, 3 Häuser“, „… Scans, … Tage: … Kandidaten“, „Claude: 25 Kandidaten, … Token Eingabe, max_tokens 16000, schlimmstenfalls 0.35 $“, „Claude: ok, 0.0900 $“, „Lauf 1 gespeichert“. Dann den Timer:

```sh
systemctl enable --now wow-auktionen-muster.timer
```

```sh
systemctl list-timers wow-auktionen-muster.timer --no-pager
```

Nur rechnen, ohne Claude und ohne zu speichern, mit einem Bericht als Markdown (auch ohne Schlüssel; die Eingabe wird dann geschätzt):

```sh
runuser -u auktionen -- node /opt/wow-auktionen/app/scripts/muster-analyse.mjs --db /var/lib/wow-auktionen/auktionen.db --trocken --bericht /tmp/muster.md
```

In den ersten zwei Wochen gibt es noch keine Wochentags-Muster (sie brauchen jeden Wochentag zweimal); `--wenig-daten` senkt die Schwellen für einen ersten Blick. Weniger oft: im Timer `OnCalendar=Mon *-*-* 06:50:00` (wöchentlich), dann `systemctl daemon-reload`.

---

## Prüfen

Beide Dienste und der nächste Abruf:

```sh
systemctl status wow-auktionen.service --no-pager
```

```sh
systemctl list-timers 'wow-auktionen-*' --no-pager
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

Server und Abruf brauchen nur Node; der Abruf nimmt beim nächsten Lauf von selbst die neue Fassung. Hat sich `package-lock.json` geändert und läuft die Musterauswertung (B7), einmal `runuser -u auktionen -- npm ci --omit=dev --prefix /opt/wow-auktionen/app`. Haben sich Dateien in `deploy/` geändert, sie wie in B2 (und B7) neu kopieren und `systemctl daemon-reload`.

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

(und, wenn eingerichtet, `systemctl edit wow-auktionen-muster.service`)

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

**Musterauswertung meldet `Claude: budget`:** Der schlimmste Fall des Laufs passte nicht mehr unter `MUSTER_MONAT_MAX` (Kosten der letzten 30 Tage plus diesen Lauf). Die Kandidaten sind trotzdem gerechnet und auf der Seite, nur ohne Claudes Urteil. Höher setzen oder warten.

**Musterauswertung meldet `HTTP 401` oder `Cannot find package '@anthropic-ai/sdk'`:** `ANTHROPIC_API_KEY` fehlt oder ist falsch (in `/etc/wow-auktionen.env`, danach braucht es keinen Neustart), oder `npm ci --omit=dev` fehlt (B7).

**Die Domain zeigt 502:** Der Tunnel steht, der Server antwortet nicht. `systemctl status wow-auktionen.service` und lokal mit `curl` prüfen (B2). Im Tunnel unter *Routes* muss die *Service URL* `http://127.0.0.1:8787` sein (mit `http://`, nicht https).

**`einrichten.ps1 -Autostart` meldet „Zugriff verweigert“** (B5): Die Aufgabe „WoW Auktionen Uploader“ wurde wohl früher aus einer PowerShell mit Administratorrechten angelegt, und ohne diese Rechte lässt sie sich nicht ändern. Der Uploader läuft dann weiter: Das Skript startet die bisherige Aufgabe wieder oder, wenn das nicht geht, den Uploader direkt bis zur Abmeldung, und sagt es. Zum Ändern eine PowerShell mit Rechtsklick › *Als Administrator ausführen* öffnen, mit `whoami` prüfen, dass dort derselbe Benutzer angemeldet ist, und den Befehl wiederholen (den Pfad zeigt die Meldung):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "<Pfad zum Repo>\uploader\einrichten.ps1" -Autostart
```

Stimmt die bestehende Aufgabe schon (dasselbe Skript, derselbe Ordner, derselbe Benutzer), ändert `-Autostart` nichts an ihr und startet nur den Uploader neu; dafür braucht es keine Administratorrechte.

**Cookie ohne `Secure`** (in den Entwicklerwerkzeugen des Browsers zu sehen): `TRUST_PROXY=1` fehlt oder der Server wurde danach nicht neu gestartet. Die Anmeldung klappt auch so, das Cookie ginge dann nur auch über http mit.

## Alte Cloudflare-Seite abbauen

Nur für den, der die Seite früher bei Cloudflare hatte (Worker `wow-auktionen` mit D1-Datenbank, Deploy über Workers Builds). Der Tunnel und, falls eingerichtet, Access bleiben; sie gehören zum eigenen Server. Im Cloudflare-Dashboard (die Menünamen können sich ändern; im Zweifel die Suche im Dashboard nehmen):

1. **Git-Verbindung trennen:** *Workers & Pages* › `wow-auktionen` › *Settings* › *Build* › die Verbindung zum Repository trennen (Workers Builds). Sonst schlägt nach dem Merge jeder Build fehl, denn im Repo gibt es keine `wrangler.jsonc` mehr.
2. **Worker löschen:** dieselbe Seite › *Settings* › ganz unten *Delete*. Die Adresse `wow-auktionen.<subdomain>.workers.dev` antwortet danach nicht mehr.
3. **D1-Datenbank löschen**, frühestens wenn der eigene Server sicher läuft und der PBS ein Backup des Containers hat: *Storage & Databases* › *D1* › `wow-auktionen` › *Settings* › *Delete*. Eine `d1.sql` vom früheren Export auf dem PC als Sicherung behalten oder löschen.
4. **Uploader:** `uploader\config.json` muss auf die eigene Domain zeigen (B5), nicht mehr auf `*.workers.dev`.

Den Import eines D1-Exports (`scripts/d1-import.mjs`) gibt es nicht mehr; wer ihn noch braucht, findet ihn in der Git-Historie.
