# Eigener Server (LXC auf Proxmox)

Seite, Datenbank und stündlicher Abruf von Blizzard laufen in einem Container auf dem eigenen Proxmox statt bei Cloudflare. Damit fallen die Grenzen des Free-Plans weg (100.000 geschriebene D1-Zeilen am Tag, 500 MB, 10 ms CPU).

- `server/server.mjs` liefert `public/` aus und beantwortet `/api/*` mit demselben `src/worker.js` wie bei Cloudflare, nur mit SQLite (`node:sqlite`) statt D1. Keine Abhängigkeiten, kein `npm ci` nötig.
- `scripts/blizzard-abruf.mjs` holt jede Stunde um Minute 45 die drei PvE-Häuser und schickt sie an den Server (`deploy/wow-auktionen-abruf.timer`).
- Aufbewahrung: rohe Scans 30 Tage (`KEEP_SCAN_DAYS`), also auch der Stundenverlauf der API-Scans; Tageszeilen 183 Tage (`KEEP_DAILY_DAYS`). `daily` wird bei jedem Upload geschrieben (nur geänderte Zeilen), ohne Drossel. Aufgeräumt wird beim ersten Upload jedes Tages.
- Der Cloudflare-Worker bleibt davon unberührt: Workers Builds deployt `main` weiter. Er kann als Rückfall stehen bleiben.

**Nicht selbst ausgeführt** (keine passende Umgebung): alles mit `systemctl`/`journalctl`, `runuser`, `cloudflared`, Proxmox (`pct`) und der Export der echten D1 (`--remote`). Die systemd-Dateien sind mit `systemd-analyze verify` geprüft. Server, Abruf mit `--upload` an den Server, Import eines D1-Exports und der Vergleich mit `wrangler dev` (214 Antworten, alle gleich) liefen in einer Linux-Sandbox mit Node 22.

## Der Container

| | |
|---|---|
| System | Debian 13, unprivilegiert, Nesting an |
| Größe | 2 Kerne, 2 GB RAM, 20 GB Disk |
| Netz, Backups | selbst eingerichtet; nachts über einen externen PBS |

Platzbedarf: etwa 15 MB rohe Scans am Tag (3 Häuser × 24 × ~210 KB), bei 30 Tagen also rund 450 MB, dazu bis etwa 200 MB Tageszeilen für 6 Monate. 20 GB reichen lange.

Für die Sicherung reicht der PBS: SQLite mit WAL übersteht einen Schnappschuss mitten im Schreiben (wie einen Stromausfall).

## Stand vor den Schritten

So vorbereitet, darauf bauen die Schritte auf:

- Node.js 24 (NodeSource, `/usr/bin/node`), git, sqlite3
- Systembenutzer `auktionen`, Home `/opt/wow-auktionen`, Shell nologin
- das Repo als `auktionen` in `/opt/wow-auktionen/app`
- Datenordner `/var/lib/wow-auktionen` (auktionen:auktionen, 750)
- `/etc/wow-auktionen.env` (root, 600):

```sh
AH_TOKEN=…
LESE_TOKENS=Anna:…,Ben:…
BLIZZARD_CLIENT_ID=…
BLIZZARD_CLIENT_SECRET=…
```

`AH_TOKEN` am besten derselbe wie bisher (steht in `uploader\config.json` auf dem PC), dann bleiben Anmeldungen und Uploader gültig. Mehrere Lese-Tokens nur mit Komma trennen: systemd liest jede Zeile einzeln. Weitere Zeilen, alle freiwillig: `TRUST_PROXY=1` (erst mit dem Tunnel, siehe unten), `KEEP_SCAN_DAYS=30`, `KEEP_DAILY_DAYS=183`, `PORT=8787`, `DB_PATH=/var/lib/wow-auktionen/auktionen.db`.

Alle Befehle als root im Container.

## 1. Dienste installieren und starten

```sh
cp /opt/wow-auktionen/app/deploy/wow-auktionen.service /opt/wow-auktionen/app/deploy/wow-auktionen-abruf.service /opt/wow-auktionen/app/deploy/wow-auktionen-abruf.timer /etc/systemd/system/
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

Prüfen, ob er antwortet (401 heißt: läuft, will eine Anmeldung; `curl` fehlt in manchen Vorlagen: `apt install curl`):

```sh
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/api/status
```

Startet der Dienst mit `status=226/NAMESPACE` nicht, verträgt der Container die Härtung nicht (sollte mit Nesting gehen). Dann abschalten:

```sh
systemctl edit wow-auktionen.service
```

und dort eintragen (dasselbe für `wow-auktionen-abruf.service`):

```ini
[Service]
ProtectSystem=no
ProtectHome=no
PrivateTmp=no
```

## 2. Daten von Cloudflare umziehen (wenn gewünscht)

Am besten vor dem ersten Abruf: Der Import geht nur in eine Datenbank ohne Scans.

**Export, am einfachsten auf dem PC** im Ordner dieses Repos (Node ist dort ohnehin für `npm test`; `wrangler login` öffnet den Browser für die Cloudflare-Anmeldung). Vorher den Uploader stoppen oder keinen Vollscan machen, damit nichts dazwischenkommt:

```powershell
npx wrangler login
```

```powershell
npx wrangler d1 export wow-auktionen --remote --output d1.sql
```

Im Container ginge es auch, braucht dann aber `npm ci` (wrangler) und ein API-Token mit D1-Leserecht in `CLOUDFLARE_API_TOKEN` und `CLOUDFLARE_ACCOUNT_ID`; der Weg über den PC ist kürzer. Während des Exports beantwortet D1 kurz keine anderen Anfragen.

**In den Container bringen**, z. B. vom Proxmox-Host aus (`<ID>` = Nummer des Containers):

```sh
pct push <ID> d1.sql /var/lib/wow-auktionen/d1.sql
```

**Einspielen**, im Container:

```sh
systemctl stop wow-auktionen-abruf.timer wow-auktionen.service
```

Hat der Server schon eine Datenbank mit Scans angelegt (z. B. weil der Abruf schon lief), sie erst wegräumen:

```sh
mkdir -p /var/lib/wow-auktionen/alt && mv /var/lib/wow-auktionen/auktionen.db* /var/lib/wow-auktionen/alt/
```

```sh
chown auktionen:auktionen /var/lib/wow-auktionen/d1.sql
```

```sh
runuser -u auktionen -- node --disable-warning=ExperimentalWarning /opt/wow-auktionen/app/scripts/d1-import.mjs /var/lib/wow-auktionen/d1.sql
```

Es meldet die Zeilen je Tabelle und `Prüfung: ok`. Dann:

```sh
systemctl start wow-auktionen.service
```

```sh
rm /var/lib/wow-auktionen/d1.sql
```

## 3. Abruf einmal von Hand, dann jede Stunde

```sh
systemctl start wow-auktionen-abruf.service
```

```sh
journalctl -u wow-auktionen-abruf.service -n 20 --no-pager
```

Dort steht je Haus eine Zeile mit Stand, Auktionen und „hochgeladen“. Dann den Timer einschalten:

```sh
systemctl enable --now wow-auktionen-abruf.timer
```

```sh
systemctl list-timers wow-auktionen-abruf.timer --no-pager
```

War der Container zur vollen Stunde aus, holt `Persistent=true` den verpassten Abruf nach dem Start nach.

## 4. Logs

```sh
journalctl -u wow-auktionen.service -f
```

```sh
journalctl -u wow-auktionen-abruf.service --since today --no-pager
```

Ungültige Einträge in `LESE_TOKENS` meldet der Server dort einmal („LESE_TOKENS: … ungültige Einträge übergangen“, nie der Token).

## 5. Update

```sh
runuser -u auktionen -- git -C /opt/wow-auktionen/app pull --ff-only
```

```sh
systemctl restart wow-auktionen.service
```

`npm ci` ist nicht nötig: Server und Abruf brauchen nur Node; `node_modules` dient nur den Tests und wrangler. Der Abruf nimmt beim nächsten Lauf von selbst die neue Fassung. Haben sich Dateien in `deploy/` geändert, sie wie in Schritt 1 neu kopieren und `systemctl daemon-reload`.

## 6. Uploader auf dem PC

Läuft der stündliche Abruf, braucht es die Spiel-Scans nicht mehr. Zwei Wege:

**Abschalten** (Autostart entfernen; in conUI dann Einstellungen › Auktionshaus › *Vollscans für eine Webseite speichern* aus):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uploader\einrichten.ps1 -Entfernen
```

**Oder auf die neue Adresse umstellen** (sobald der Server von außen erreichbar ist, siehe 8; der Token bleibt):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uploader\einrichten.ps1 -Url https://auktionen.<deine-domain>
```

Nicht an beide Seiten schicken: Der Uploader kennt nur eine Adresse.

## 7. Freunde (Lesezugang)

Wie in der README beschrieben, nur steht `LESE_TOKENS` jetzt in `/etc/wow-auktionen.env` (Einträge mit Komma trennen). Danach:

```sh
systemctl restart wow-auktionen.service
```

Zugang beenden: Eintrag löschen, neu starten.

## 8. Von außen erreichbar: Cloudflare Tunnel

Der Server lauscht nur auf `127.0.0.1:8787`. Ein Cloudflare Tunnel verbindet ihn von innen nach außen, ohne offenen Port am Router. Dafür braucht es eine eigene Domain, die bei Cloudflare liegt (Nameserver bei Cloudflare, kostenlos).

`cloudflared` aus Cloudflares Paketquelle installieren:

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
apt-get update && apt-get install -y cloudflared
```

Im Cloudflare-Dashboard: *Zero Trust* › *Networks* › *Tunnels* › *Create a tunnel* › *Cloudflared*, Name z. B. `wow-auktionen`. Das Dashboard zeigt dann den Befehl mit dem Token; im Container:

```sh
cloudflared service install <TOKEN>
```

Im selben Tunnel unter *Public Hostname*: Subdomain (z. B. `auktionen`) und Domain wählen, *Service* `HTTP`, *URL* `127.0.0.1:8787`.

Dann dem Server sagen, dass er hinter einem Proxy mit https steht (für das Secure-Cookie), und neu starten:

```sh
echo 'TRUST_PROXY=1' >> /etc/wow-auktionen.env
```

```sh
systemctl restart wow-auktionen.service
```

`TRUST_PROXY=1` nur mit Tunnel setzen: Dann glaubt der Server dem Header `X-Forwarded-Proto`. Da er nur auf 127.0.0.1 lauscht, erreicht ihn sonst niemand direkt. Cloudflare Access lässt sich wie in der README davorsetzen (dann `/api/upload` mit *Bypass*, falls der Uploader vom PC schickt).

**Ohne eigene Domain**, nur als Hinweis: ein *Quick Tunnel* (`cloudflared tunnel --url http://127.0.0.1:8787`) gibt eine zufällige `trycloudflare.com`-Adresse, die bei jedem Start wechselt und keinen Betrieb verspricht; Tailscale (nur eigene Geräte und eingeladene Freunde); oder eine Portweiterleitung am Router mit DynDNS und einem Reverse-Proxy mit Let's-Encrypt-Zertifikat.
