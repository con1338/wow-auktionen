# Eigener Server (LXC auf Proxmox)

Seite, Datenbank und stündlicher Abruf von Blizzard laufen in einem Container auf dem eigenen Proxmox. Von außen erreichbar ist die Seite über einen Cloudflare Tunnel unter `https://auktionen.<deine-domain>`.

- `server/server.mjs` liefert `public/` aus und beantwortet `/api/*` mit `src/worker.js`, die Daten liegen in SQLite (`node:sqlite`). Server und Abruf haben keine Abhängigkeiten; nur die Musterauswertung braucht das SDK von Anthropic (`npm ci --omit=dev`, [B7](#b7-musterauswertung-mit-claude-freiwillig)).
- `scripts/muster-analyse.mjs` sucht alle 2 Tage Muster in den Scans (Spanne zwischen Häusern, Preisgrenze, Wochentag, Uhrzeit), prüft sie im Backtest und lässt sie von Claude beurteilen (`deploy/wow-auktionen-muster.timer`). Die Seite zeigt sie unter *Muster*.
- `scripts/blizzard-abruf.mjs` holt jede Stunde um Minute 45 die drei PvE-Häuser und schickt sie an den Server (`deploy/wow-auktionen-abruf.timer`). Danach holt es fehlende Gegenstandsnamen (Deutsch, mit Qualität) von Blizzards API; einmal am Anfang alle auf einmal (`deploy/wow-auktionen-namen.service`, etwa eine halbe Minute). Gemessen kennt Blizzard 97 % der Gegenstände; der Rest sind neue Forever-Gegenstände, die nur ein conUI-Scan benennen kann.
- `scripts/planer-update.mjs` holt alle 2 Minuten den Leistenplaner aus dem privaten Repo `con1338/World-of-Warcraft` (Deploy-Key, nur lesen), prüft und baut ihn als eigener Benutzer `planer` und schaltet `/planer/` um (`deploy/wow-auktionen-planer.timer`, [B8](#b8-leistenplaner-unter-planer)).
- Aufbewahrung: rohe Scans 183 Tage (`KEEP_SCAN_DAYS`), das ist auch der Stundenverlauf (für Muster nach Wochentag und Uhrzeit braucht es viele Wochen davon); Tageszeilen 183 Tage (`KEEP_DAILY_DAYS`). `daily` wird bei jedem Upload geschrieben (nur geänderte Zeilen), aufgeräumt beim ersten Upload jedes Tages.
- Wer die Seite früher bei Cloudflare (Worker und Datenbank) hatte: [Alte Cloudflare-Seite abbauen](#alte-cloudflare-seite-abbauen).

**Nicht selbst ausgeführt** (keine passende Umgebung): Proxmox, alles mit `apt`, `systemctl`, `journalctl`, `runuser` und `cloudflared`. Die systemd-Dateien sind mit `systemd-analyze verify` geprüft. Server und Abruf mit `--upload` an den Server liefen in einer Linux-Sandbox mit Node 22, das Planer-Update dort gegen einen lokalen Klon des Planer-Repos (ohne SSH zu GitHub), mit den Benutzern `planer` und `auktionen` und den Rechten aus B8 (mit `runuser`, ohne systemd).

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
- [ ] B8 Leistenplaner unter `/planer/`: Benutzer `planer`, Deploy-Key, Dienst und Timer, dann den alten Planer bei Cloudflare löschen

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
# Nur diese Häuser auswerten (Alliance, Horde, Neutral), mit Komma getrennt.
# MUSTER_HAEUSER=Horde,Neutral
# Farmen: für wen gerechnet wird (Beschreibung für Claude, Stufe, Bergbau-Fertigkeit, 0 = kein Bergbau); „aus“ schaltet es ab.
# MUSTER_FARM_CHARAKTER="Paladin Stufe 60, Vergeltung oder Schutz, spielt allein, mit Reittier"
# MUSTER_FARM_STUFE=60
# MUSTER_FARM_BERGBAU=300
# MUSTER_FARM=aus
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

Alle 2 Tage um 6:50 Uhr liest `scripts/muster-analyse.mjs` die Scans der letzten 91 Tage aus den Häusern in `MUSTER_HAEUSER` (Horde und neutral), nimmt je Haus die 200 umsatzstärksten Gegenstände und je Richtung bis zu 150 mit einem Preisunterschied zwischen den Häusern und sucht vier Arten von Mustern:

- **Zwischen den Häusern:** in einem Haus über Tage deutlich billiger als im anderen. Die Uhrzeit ist egal.
- **Preisgrenze:** kaufen, wenn der Preis beim Reinschauen unter dem unteren Zehntel der letzten 7 Tage liegt, und bei einem späteren Besuch verkaufen, sobald nach Gebühr 10 % bleiben, spätestens nach 7 Tagen zum Preis des Tages. Gerechnet für jemanden, der einmal am Tag zu wechselnder Stunde kommt; ein Preis zählt nur, wenn er in zwei Scans nacheinander stand. Diese Art ersetzt seit 12/2026 die „Einbrüche“: Die dauerten oft nur einen Scan oder waren der Anfang eines Preissturzes.
- **Wochentag:** an einem Tag billig, an einem anderen teuer (ab 28 Tagen Daten).
- **Uhrzeit:** in einem Fenster von vier Stunden billig, in einem anderen teuer.

Jedes Muster wird an der Vergangenheit geprüft (walk-forward: die Regel nur aus früheren Tagen, Gebühr abgezogen) und fällt weg, wenn weniger als 10 % bleiben, wenn der Test weniger als 2 Käufe hat oder weniger als 60 % davon Gewinn brachten, wenn der Test insgesamt oder in den letzten 7 Tagen Verlust ergibt (beim Wochentag zählt nur der ganze Test), wenn es den Gegenstand in den letzten zwei Tagen nicht mehr gab, wenn der Markt zu dünn ist (unter 8 Angebote; am Verkaufsort einer Spanne unter 5, dort genügt aber auch belegter Umsatz; immer, wenn der Verkaufs-Schätzer unter 5 Stück am Tag zeigt) oder wenn weniger als 1 Gold am Tag herauskommt. Dann geht ein Aufruf an Claude (`claude-sonnet-5-5`) mit den bis zu 24 besten Kandidaten, ihren Namen und Zahlen und den letzten Urteilen; Claude beurteilt und ordnet sie und sortiert Rauschen aus. Den Ablauf mit Preisen und Zeiten schreibt die Seite aus den gerechneten Zahlen. Sie zeigt das Ergebnis unter *Muster* zusammen mit den Preisen des neuesten Scans (nicht mehr, wenn die Auswertung älter als 8 Tage oder der Scan älter als einen Tag ist), die Gegenstandsseite die Muster des Gegenstands. Gekauft wird nichts.

**Farmen:** Im selben Lauf rechnet `src/farm.js`, was sich in der offenen Welt zu farmen lohnt. Die Fundorte kommen aus `farmdaten/farmdaten.json` (Werte aus WoW Classic: Lager ab vier Gegnern ohne Elite, Erzvorkommen), darüber liegen die nachgeprüften Dropraten aus `farmdaten/korrekturen.json`, Preise und Verkäufe aus den Scans der letzten 15 Tage im eigenen und im neutralen Haus. Zum Auktionspreis zählt ein Gegenstand nur, wenn mindestens 3 Angebote da sind und mindestens 10 Stück am Tag weggehen, und davon höchstens ein Fünftel des Umsatzes (solange die Verkäufe noch unbekannt sind, reichen die Angebote, und es zählt ein Zehntel der Stücke, die gerade stehen); alles andere zählt zum Händlerpreis. Seltene teure Funde stehen dabei, zählen aber nicht. Vorgeschlagen wird, was im Auktionshaus mindestens 1 Gold je Stunde mehr bringt als beim Händler und mindestens ein Fünftel vom Ertrag des Platzes ausmacht. Bergbau ist mit Fertigkeit 300 gerechnet (`MUSTER_FARM_BERGBAU`); in den Daten fehlen Vorkommen, siehe `farmdaten/README.md`. Die bis zu 16 besten gehen mit je bis zu drei Orten in einem zweiten Aufruf an Claude; es beurteilt, wie bequem sie für den Charakter in `MUSTER_FARM_CHARAKTER` sind, und rät zu einem Ort. Scheitert dieser Teil, bleiben die Muster davon unberührt. Die Seite zeigt ihn unter *Muster › Farmen*.

**Kosten:** Vor dem Aufruf wird die Eingabe gezählt; die Ausgabe ist durch `max_tokens` begrenzt. Der schlimmste Fall zählt doppelt (lehnt Claude ab, kann der Server die Anfrage auf einem Ersatzmodell wiederholen, *server-side fallback*). Er muss unter `MUSTER_MAX_KOSTEN` (0,60 $) und unter dem Rest von `MUSTER_MONAT_MAX` (10 $ in 30 Tagen) liegen, sonst gehen weniger Kandidaten oder gar keine hinaus. Wird eine Antwort trotz `max_tokens` von 24.000 abgeschnitten, folgt ein zweiter Versuch mit der besseren Hälfte der Kandidaten; beide zusammen bleiben unter `MUSTER_MAX_KOSTEN`. Der Aufruf fürs Farmen bekommt, was davon übrig ist. Auch eine abgewiesene Anfrage (überlastet, HTTP 429 oder 5xx, kostet nichts) bekommt nach 20 Sekunden einen zweiten Versuch; von selbst wiederholt das SDK den Aufruf nicht. Ein Lauf kostet geschätzt 0,15–0,30 $ (davon fürs Farmen 0,05–0,10 $), alle 2 Tage also etwa 2,30–4,50 $ im Monat. Die Kosten jedes Laufs stehen auf der Seite und im Journal; bricht die Verbindung ab, bevor die Rechnung da ist, zählt der schlimmste Fall („höchstens …“).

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

Erwartet etwa: „450 Gegenstände, 2 Häuser“, „… Scans, … Tage: … Kandidaten“, „Claude (Muster): 24 Kandidaten, … Token Eingabe, max_tokens 24000, schlimmstenfalls 0.53 $“, „Claude: ok, 0.1500 $“, „Farmen: … Plätze, 16 ausgewählt“, „Claude zum Farmen: ok, …“, „Lauf 1 gespeichert“. Dann den Timer:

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

In den ersten vier Wochen gibt es noch keine Wochentags-Muster (mit weniger lässt sich ein Wochentag nicht von einer einzelnen schlechten Woche trennen); `--wenig-daten` senkt die Schwellen für einen ersten Blick. Weniger oft: im Timer `OnCalendar=Mon *-*-* 06:50:00` (wöchentlich), dann `systemctl daemon-reload`.

### B8 Leistenplaner unter /planer/

Der Leistenplaner (Paladin und Magier: Leisten, Makros, Stufenplan, Route, Berufe, Ausrüstung) kommt aus dem privaten Repo `con1338/World-of-Warcraft`. Die Seite zeigt ihn unter `/planer/` (Reiter *Planer* oben), nur nach der Anmeldung; ein Lesezugang (B6) genügt. Alle 2 Minuten sieht `scripts/planer-update.mjs` nach einem neuen Commit auf `main` (`deploy/wow-auktionen-planer.timer`). Gibt es einen, prüft und baut es ihn mit `node tools/bauen.mjs` aus dem Planer-Repo (etwa 1 s) und schaltet um; ein Neustart des Servers ist dafür nicht nötig. Findet die Prüfung einen Fehler, bleibt die vorige Version online, und das Journal zeigt die Ausgabe. Nach einem Merge im Planer-Repo ist `/planer/` also nach höchstens etwa 3 Minuten neu.

Das Repo bleibt privat. Der Server holt es mit einem eigenen Deploy-Key, der nur dieses eine Repo und nur lesen darf. Holen und Bauen laufen als eigener Benutzer `planer`, nicht als `auktionen`: Der Build führt Code aus dem Planer-Repo aus, und so kommt der weder an die Secrets des Servers noch an seine Datenbank. Der Server liest die gebauten Seiten über die Gruppe `planer`.

Benutzer, Ordner und Schlüssel anlegen:

```sh
apt install -y openssh-client
```

```sh
useradd --system --home-dir /var/lib/wow-planer --no-create-home --shell /usr/sbin/nologin planer
```

```sh
install -d -o planer -g planer -m 750 /var/lib/wow-planer
```

Der Server darf die gebauten Seiten lesen (Gruppe `planer`), und `planer` darf das Skript in `/opt/wow-auktionen/app` ausführen (nur durch den Ordner gehen, nicht hineinsehen):

```sh
usermod -aG planer auktionen
```

```sh
chmod o+x /opt/wow-auktionen
```

```sh
runuser -u planer -- ssh-keygen -t ed25519 -N "" -C wowah-planer -f /var/lib/wow-planer/deploy-key
```

```sh
cat /var/lib/wow-planer/deploy-key.pub
```

Die ausgegebene Zeile (beginnt mit `ssh-ed25519`) bei GitHub eintragen: Repo `con1338/World-of-Warcraft` › *Settings* › *Deploy keys* › *Add deploy key*, Titel z. B. `wowah`, die Zeile als *Key* einfügen, **„Allow write access“ nicht ankreuzen**, *Add key*. Der private Teil (`deploy-key` ohne `.pub`) bleibt auf dem Server und gehört in keinen Chat.

Dann den neuen Stand holen (B1), die Dienste kopieren und den Server neu starten (erst danach kennt er `/planer/` und die Gruppe `planer`):

```sh
cp /opt/wow-auktionen/app/deploy/wow-auktionen-planer.service /opt/wow-auktionen/app/deploy/wow-auktionen-planer.timer /etc/systemd/system/
```

```sh
systemctl daemon-reload
```

```sh
systemctl restart wow-auktionen.service
```

Einmal von Hand:

```sh
systemctl start wow-auktionen-planer.service
```

```sh
journalctl -u wow-auktionen-planer.service -n 20 --no-pager
```

Erwartet: „Baue den Planer, Commit 1a2b3c4 …“, „Build fertig: … Dateien in dist/“ und „Planer umgeschaltet: Commit 1a2b3c4 (vorher keine).“ Beim ersten Mal merkt sich ssh den Schlüssel von GitHub in `/var/lib/wow-planer/known_hosts`. Wer ihn prüfen will: `ssh-keygen -lf /var/lib/wow-planer/known_hosts` zeigt den Fingerabdruck; er muss mit dem ED25519-Eintrag auf GitHubs Seite „GitHub's SSH key fingerprints“ (docs.github.com) übereinstimmen. Dann den Timer:

```sh
systemctl enable --now wow-auktionen-planer.timer
```

```sh
systemctl list-timers wow-auktionen-planer.timer --no-pager
```

Im Browser `https://auktionen.<deine-domain>/planer/` öffnen: oben die Leiste „← Auktionshaus · Planer“, darunter die Startseite des Planers mit „Stand … · Commit …“. Ohne neuen Commit schreibt der Dienst alle 2 Minuten nur „Planer aktuell (Commit …)“ ins Journal. Einen Checkout, den git nicht mehr bearbeiten kann (etwa eine Sperrdatei, die nach einem Neustart mitten im Holen liegen blieb), klont der Dienst von selbst neu.

Die Häkchen im Planer (Route, Berufe, Ausrüstung) speichert der Browser je Adresse; unter der neuen Adresse beginnen sie leer. Das Addon im Spiel ist davon nicht betroffen.

**Den alten Planer bei Cloudflare löschen**, sobald `/planer/` hier läuft, und **bevor** im Planer-Repo der PR gemergt wird, der `wrangler.jsonc` entfernt. Sonst startet Cloudflare beim Merge noch einen Build ohne `wrangler.jsonc`, und was der veröffentlicht, ist nicht mehr der Planer. Im Cloudflare-Dashboard *Workers & Pages* › `wow-planer` › *Settings* › *Build* › die Verbindung zum Repository trennen, dann auf derselben Seite ganz unten *Delete*. Die Adresse `wow-planer.<subdomain>.workers.dev` antwortet danach nicht mehr. Der Tunnel bleibt; er gehört zu diesem Server.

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

Server und Abruf brauchen nur Node; der Abruf nimmt beim nächsten Lauf von selbst die neue Fassung. Hat sich `package-lock.json` geändert und läuft die Musterauswertung (B7), einmal `runuser -u auktionen -- npm ci --omit=dev --prefix /opt/wow-auktionen/app`. Haben sich Dateien in `deploy/` geändert, sie wie in B2 (und B7, B8) neu kopieren und `systemctl daemon-reload`. Den Planer aktualisiert sein Timer selbst (B8).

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

(und, wenn eingerichtet, `systemctl edit wow-auktionen-muster.service` und `systemctl edit wow-auktionen-planer.service`)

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

**Musterauswertung meldet „Antwort zu lang, bei … Token abgeschnitten“** (früher „bei max_tokens abgeschnitten“): Claudes Antwort passte auch im zweiten Versuch nicht in die Grenze. Die Kandidaten stehen ohne Urteil auf der Seite, der nächste Lauf versucht es neu. Kommt es wieder vor, in `src/muster.js` `maxKandidaten` senken.

**Musterauswertung meldet `HTTP 401` oder `Cannot find package '@anthropic-ai/sdk'`:** `ANTHROPIC_API_KEY` fehlt oder ist falsch (in `/etc/wow-auktionen.env`, danach braucht es keinen Neustart), oder `npm ci --omit=dev` fehlt (B7).

**Die Domain zeigt 502:** Der Tunnel steht, der Server antwortet nicht. `systemctl status wow-auktionen.service` und lokal mit `curl` prüfen (B2). Im Tunnel unter *Routes* muss die *Service URL* `http://127.0.0.1:8787` sein (mit `http://`, nicht https).

**`einrichten.ps1 -Autostart` meldet „Zugriff verweigert“** (B5): Die Aufgabe „WoW Auktionen Uploader“ wurde wohl früher aus einer PowerShell mit Administratorrechten angelegt, und ohne diese Rechte lässt sie sich nicht ändern. Der Uploader läuft dann weiter: Das Skript startet die bisherige Aufgabe wieder oder, wenn das nicht geht, den Uploader direkt bis zur Abmeldung, und sagt es. Zum Ändern eine PowerShell mit Rechtsklick › *Als Administrator ausführen* öffnen, mit `whoami` prüfen, dass dort derselbe Benutzer angemeldet ist, und den Befehl wiederholen (den Pfad zeigt die Meldung):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "<Pfad zum Repo>\uploader\einrichten.ps1" -Autostart
```

Stimmt die bestehende Aufgabe schon (dasselbe Skript, derselbe Ordner, derselbe Benutzer), ändert `-Autostart` nichts an ihr und startet nur den Uploader neu; dafür braucht es keine Administratorrechte.

**`/planer/` zeigt „Der Planer ist auf diesem Server noch nicht gebaut“:** Das Planer-Update lief noch nie erfolgreich (B8); `journalctl -u wow-auktionen-planer.service -n 30 --no-pager` lesen. Steht dort „Planer umgeschaltet“ oder „Planer aktuell“, darf der Server die gebauten Seiten nicht lesen: `id auktionen` muss die Gruppe `planer` zeigen (sonst `usermod -aG planer auktionen`, B8), danach `systemctl restart wow-auktionen.service`.

**Planer-Update startet nicht, `status=200/CHDIR` oder `Permission denied` für `scripts/planer-update.mjs`:** `planer` kommt nicht durch `/opt/wow-auktionen`. `chmod o+x /opt/wow-auktionen` (B8).

**Planer-Update meldet `git clone ist gescheitert` (oder `git fetch`) mit `Permission denied (publickey)` oder `Repository not found`:** Der Deploy-Key fehlt bei GitHub, steht bei einem anderen Repo, oder die Schlüsseldatei gehört nicht `planer` (B8). Prüfen:

```sh
runuser -u planer -- ssh -i /var/lib/wow-planer/deploy-key -o IdentitiesOnly=yes -o UserKnownHostsFile=/var/lib/wow-planer/known_hosts -T git@github.com
```

Richtig ist „Hi con1338/World-of-Warcraft! You've successfully authenticated, but GitHub does not provide shell access.“

**Planer-Update hängt an Port 22 (`Connection timed out`):** Der Container darf nicht über Port 22 hinaus. GitHub nimmt SSH auch über Port 443. `systemctl edit wow-auktionen-planer.service` öffnet einen Editor; dort eintragen und speichern, dann den Dienst wie in B8 einmal von Hand starten:

```ini
[Service]
Environment=PLANER_REPO=ssh://git@ssh.github.com:443/con1338/World-of-Warcraft.git
```

**Planer-Update meldet „Prüfung oder Build von Commit … fehlgeschlagen“:** Die Prüfung des Planer-Repos (`tools/pruefen.mjs`) hat einen Fehler gefunden; die Ausgabe steht darüber im Journal. Online bleibt die vorige Version, und derselbe Commit wird nicht noch einmal gebaut. Den Fehler im Planer-Repo beheben und mergen; den nächsten Commit baut der Timer wieder. War es kein Fehler im Planer (etwa die Platte voll), denselben Commit noch einmal bauen:

```sh
rm /var/lib/wow-planer/fehlgeschlagen
```

```sh
systemctl start wow-auktionen-planer.service
```

Bricht der Build ab (Zeitlimit, zu wenig Speicher), meldet das Journal „abgebrochen“; das zählt nicht als durchgefallen, der nächste Lauf versucht es wieder.

**Cookie ohne `Secure`** (in den Entwicklerwerkzeugen des Browsers zu sehen): `TRUST_PROXY=1` fehlt oder der Server wurde danach nicht neu gestartet. Die Anmeldung klappt auch so, das Cookie ginge dann nur auch über http mit.

## Alte Cloudflare-Seite abbauen

Nur für den, der die Seite früher bei Cloudflare hatte (Worker `wow-auktionen` mit D1-Datenbank, Deploy über Workers Builds). Der Tunnel und, falls eingerichtet, Access bleiben; sie gehören zum eigenen Server. Im Cloudflare-Dashboard (die Menünamen können sich ändern; im Zweifel die Suche im Dashboard nehmen):

1. **Git-Verbindung trennen:** *Workers & Pages* › `wow-auktionen` › *Settings* › *Build* › die Verbindung zum Repository trennen (Workers Builds). Sonst schlägt nach dem Merge jeder Build fehl, denn im Repo gibt es keine `wrangler.jsonc` mehr.
2. **Worker löschen:** dieselbe Seite › *Settings* › ganz unten *Delete*. Die Adresse `wow-auktionen.<subdomain>.workers.dev` antwortet danach nicht mehr.
3. **D1-Datenbank löschen**, frühestens wenn der eigene Server sicher läuft und der PBS ein Backup des Containers hat: *Storage & Databases* › *D1* › `wow-auktionen` › *Settings* › *Delete*. Eine `d1.sql` vom früheren Export auf dem PC als Sicherung behalten oder löschen.
4. **Uploader:** `uploader\config.json` muss auf die eigene Domain zeigen (B5), nicht mehr auf `*.workers.dev`.

Den Import eines D1-Exports (`scripts/d1-import.mjs`) gibt es nicht mehr; wer ihn noch braucht, findet ihn in der Git-Historie.
