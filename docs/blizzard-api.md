# Auktionshäuser über Blizzards Web-API

Probeabruf vom 10.12.2026 (etwa 15:15–15:30 Uhr UTC) gegen die Game-Data-API von Blizzard für WoW: Forever, EU, mit einem Client-Credentials-Token. Alle Zahlen stammen aus diesem einen Abruf; Rohdaten lagen nur außerhalb des Repos.

Das Skript dazu ist `scripts/blizzard-abruf.mjs` ([Aufruf](#das-skript)).

## Kurzfassung

- `https://eu.api.blizzard.com/data/wow/ruleset/2/auctions/{haus}` und `…/{haus}/commodities`, Namespace `dynamic-forever-eu`, mit Bearer-Token. Locale ist egal (Auktionen haben keinen Text).
- EU + Normal (= `Region-PvE`): **Allianz 111, Horde 114, neutral 117**.
- Der Regelsatz im Pfad filtert nichts. Jeder Regelsatz liefert alle 15 Häuser.
- Ein Haus braucht zwei Abrufe (Gegenstände und Waren): Allianz und Horde je etwa 30 MB JSON (gzip etwa ein Zehntel), neutral 5 MB, zusammen unter 3 s. Umgerechnet sind es 130–210 KB je Haus.
- `Last-Modified` ja, `ETag` nein, `If-Modified-Since` liefert 304.
- In den Daten gibt es weder Haustiere im Käfig noch Verkäufer. Reine Gebots-Auktionen gibt es nur wenige.

## A. Pfade, Namespaces, Locales

| Anfrage | Ergebnis |
|---|---|
| `GET /data/wow/ruleset/2/auctions/?namespace=dynamic-forever-eu&locale=de_DE` | 200, die Häuser mit Namen auf Deutsch |
| dasselbe ohne Schrägstrich am Ende (`…/auctions`) | **404** (leerer Körper): Der Schrägstrich ist nötig |
| Namespace als Header `Battlenet-Namespace: dynamic-forever-eu` statt Query | 200, gleichwertig |
| ohne Namespace | 403 |
| ohne `locale` | 200, Namen in allen Sprachen (`{"de_DE": …, "en_US": …}`) |
| `locale=en_US` | 200, englische Namen |
| Namespaces `dynamic-classic-eu`, `dynamic-classic1x-eu`, `dynamic-eu` | 404 |
| `dynamic-forever-us` auf `eu.api.blizzard.com` | 403; auf `us.api.blizzard.com` 200 mit denselben Haus-IDs 110–125 |
| `GET /data/wow/ruleset/index` | 200: Regelsätze 1, 2, 3, 15 |
| `GET /data/wow/ruleset/{1,2,3,15}` | 200: 1 „PvP“, 2 „Normal“, 3 „Rollenspiel“, 15 „Rollenspiel (PvP)“, alle `UP` |
| `GET /data/wow/ruleset/{4,5,…,20}` (außer 15) | 404 |
| `GET /data/wow/ruleset/{1,2,3,5,15}/auctions/` | 200, jedes Mal dieselben 15 Häuser (auch 5, obwohl es Regelsatz 5 nicht gibt) |
| `GET /data/wow/ruleset/4/auctions/…` | 404 |
| `connected-realm/index`, `realm/index` in `dynamic-forever-eu` | 404 |
| `GET /data/wow/ruleset/2/auctions/{haus}` und `…/{haus}/commodities` | 200 |

Nötig sind also nur `Authorization: Bearer <token>` und der Namespace. Die Antworten sind gzip-komprimiert (`Content-Encoding: gzip`, `Transfer-Encoding: chunked`, kein `Content-Length`); Node's `fetch` entpackt das selbst.

Token: `POST https://oauth.battle.net/token` mit `grant_type=client_credentials` und Basic-Auth (Client-ID und Client-Secret). Antwort `token_type: bearer`, `expires_in: 86399` (24 h). Die API-Antworten tragen dazu einen Header `blizzard-token-expires`.

## B. Häuser und Regelsätze

Jeder Regelsatz liefert dieselbe Liste: 110–121 und 123–125 (122 fehlt). Die API sagt nicht, welches Haus zu welchem Regelsatz gehört; die Antwort eines Hauses nennt als `ruleset` nur den Regelsatz aus dem eigenen Pfad. Die Zuordnung unten stammt deshalb aus dem Community-Tracker. Die Zahlen aus dem Abruf passen dazu: Die Hardcore-Häuser sind leer, und Regelsatz 4 gibt es nicht.

| Regelsatz (conUI) | API-Regelsatz | Allianz | Horde | neutral (Schwarzmeerräuber) |
|---|---|---|---|---|
| PvP | 1 | 110 | 113 | 116 |
| **PvE (Normal)** | **2** | **111** | **114** | **117** |
| HC (Hardcore) | – (4 gibt 404) | 112 (leer) | 115 (leer) | 118 (leer) |
| RP | 3 | 119 | 120 | 121 |
| RP-PvP | 15 | 123 | 124 | 125 |

Auktionen und verschiedene Item-IDs je Haus (Gegenstände + Waren) beim Abruf:

| Haus | 110 | 111 | 113 | 114 | 116 | 117 | 119 | 120 | 121 | 123 | 124 | 125 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Auktionen | 314.350 | 312.665 | 328.697 | 308.028 | 49.756 | 52.525 | 50.720 | 31.287 | 2.019 | 42.400 | 40.267 | 1.622 |
| Item-IDs | 7.307 | 7.279 | 7.195 | 7.209 | 4.399 | 4.796 | 5.389 | 4.315 | 669 | 4.788 | 4.765 | 569 |

Die PvE-Zahlen passen zu den Spiel-Scans in diesem Repo (README: Horde etwa 7.000, neutral etwa 5.000 Gegenstände). Nur von den Zahlen her könnten 110/113 (PvP) aber genauso gut die PvE-Häuser sein; einmal mit einem Spiel-Scan vergleichen (siehe [Offen](#offen)).

**Filtert der Regelsatz?** Nein. Haus 117 unter den Regelsätzen 1, 2, 3, 5 und 15 abgerufen: dieselben Auktionen, Byte für Byte bis auf die Links im Kopf. Haus 111 unter 1 und 2 mit gleichem `Last-Modified`: Unter 2 standen 4 Auktionen mehr, alle mit den höchsten Auktions-IDs und sonst nichts anders. Das sind verschieden alte Kopien aus Blizzards Cache, kein Filter. Das Skript ruft ein Haus deshalb immer über denselben Pfad ab (PvE: Regelsatz 2).

## C. Form eines Eintrags

**Gegenstände** (`/auctions/{haus}`; Kopf: `_links`, `id`, `name`, `ruleset`, `commodities` (Link), `auctions`):

```json
{"id":542725431,"item":{"id":3193,"context":1,"bonus_lists":[12726],"modifiers":[{"type":28,"value":5240}]},"buyout":2988,"quantity":1,"time_left":"LONG"}
{"id":534062246,"item":{"id":10573,"context":1,"modifiers":[{"type":28,"value":5245}]},"bid":50000,"buyout":129700,"quantity":1,"time_left":"LONG"}
{"id":539996064,"item":{"id":1933},"bid":889,"quantity":1,"time_left":"LONG"}
```

- `id` Auktions-ID; `item.id`; dazu optional `item.bonus_lists` (z. B. „des Adlers“-Varianten), `item.context` (1, 11, 14, 15, 75) und `item.modifiers` (nur Typ 28 gesehen). Im Haus 111 hatten 55.730 von 184.606 Einträgen Bonus-Listen und 36.794 Modifier.
- `buyout` in Kupfer (fehlt bei reinen Gebots-Auktionen), `bid` nur, wenn jemand geboten hat bzw. ein Startgebot steht (111: 751 von 184.606), `quantity`, `time_left` (`SHORT`, `MEDIUM`, `LONG`, `VERY_LONG`).
- Kein Verkäufer, keine Restzeit in Minuten, keine Haustier-Felder (`pet_species_id` usw.) gesehen.
- **`quantity` war bei allen Gegenständen in allen Häusern 1.** Stapelbares steht unter den Waren. Ob `buyout` bei `quantity > 1` der Gesamtpreis wäre, lässt sich deshalb an den Daten nicht prüfen. Die Retail-API meint dort den Gesamtpreis; das Skript teilt durch `quantity` (aufgerundet), damit es auch dann stimmt.

**Waren** (`/auctions/{haus}/commodities`; Kopf: `_links`, `auctions`):

```json
{"id":534863456,"item":{"id":1080},"quantity":19,"unit_price":1450,"time_left":"LONG"}
```

- Nur `item.id`, keine Varianten. `unit_price` ist der Stückpreis, `quantity` die Stückzahl des Stapels. Gebote gibt es nicht.
- Ein Item steht entweder unter Gegenständen oder unter Waren, nie in beiden (Schnittmenge in allen Häusern 0).

## D. Größe und Dauer (PvE)

Ein Abruf jedes Endpunkts aus der Sandbox (über einen Proxy); „roh“ = entpacktes JSON.

| Haus | Gegenstände | Waren | Item-IDs | roh | Dauer (beide Endpunkte) | umgerechnet |
|---|---|---|---|---|---|---|
| 111 Allianz | 184.606 | 128.059 | 7.279 | 18,8 + 11,2 MB | 0,8–1,9 s | 209 KB |
| 114 Horde | 184.885 | 123.143 | 7.209 | 18,5 + 10,8 MB | 0,7–0,9 s | 206 KB |
| 117 neutral | 22.093 | 30.432 | 4.796 | 2,1 + 2,7 MB | 0,2–1,4 s | 133 KB |

Gzip über die Leitung: `auctions/111` 2,1 MB statt 18,8 MB. Die umgerechneten Scans liegen weit unter der Grenze des Workers (5 MB, 200.000 Zeilen).

## E. Aktualisierung, Last-Modified, 304

- Jede Antwort trägt `Last-Modified`, kein `ETag`. Dazu `Cache-Control: public, max-age=86400`, also nicht auf den Cache verlassen, sondern `Last-Modified` lesen.
- `If-Modified-Since: <Last-Modified>` → **304** ohne Körper, bei Gegenständen, Waren und der Hausliste. Mit einem älteren Datum → 200.
- Abgelesen: Um 15:19 UTC stand bei `auctions/117` `14:37:13 GMT` (111: `14:37:40`, 114: `14:37:39`, die leeren Häuser `14:37:04`). Um 15:24 und zuletzt um 15:26 UTC war es noch derselbe Stand. Einen Wechsel des Stands gab es während des Abrufs nicht. Ob Blizzard stündlich aktualisiert und zu welcher Minute, ist damit nicht geprüft. Die Zeiten um Minute 37 sprechen gegen die Community-Angabe „Minute 23“, zumindest für diese Stunde.
- Für einen Zeitplan die Minute nicht fest einplanen. Besser `Last-Modified` merken, mit `If-Modified-Since` fragen und bei 304 nichts tun.
- Gegenstände und Waren eines Hauses haben dasselbe `Last-Modified`.

## F. Namen im static-Namespace

`GET /data/wow/item/{id}?namespace=static-forever-eu&locale=de_DE` (der Link in der Antwort zeigt auf eine Version wie `static-1.60.1_70399-forever-eu`). Stichprobe: 50 zufällige von 7.637 Item-IDs aus 111, 114 und 117:

- **32 mit Namen (200), 18 mit 404.** Alle 8 IDs ab 200.000 (Forever-eigene Gegenstände) hatten einen Namen.
- Alle 18 fehlenden gab es in `static-classic1x-eu` (z. B. 6179 „Freibeuter-Cape“). Mit `locale=en_US` blieben sie 404.
- Die Antwort enthält `quality.type` (`POOR`, `COMMON`, `UNCOMMON`, `RARE`, `EPIC`, …), das sich auf conUI's Zahlen 0–5 abbilden ließe.

Das Skript holt keine Namen: Der Worker nimmt bei `null` die vorhandenen aus früheren Scans, und ein Name pro Item wären bei 7.000 Gegenständen 7.000 Anfragen. Wer sie später will: einmal `static-forever-eu`, bei 404 `static-classic1x-eu`, und nur für IDs, die noch keinen Namen haben (`/api/names`).

## G. Haustiere und reine Gebote

- **Haustiere im Käfig (Item 82800): keine**, in keinem der 15 Häuser, auch keine Einträge mit Haustier-Feldern.
- **Reine Gebots-Auktionen** (ohne `buyout`): 111: 9, 114: 38, 117: 0; in allen Häusern zusammen 66. Gebot und Sofortkauf zugleich: 111: 742, 114: 1.541, 117: 34.

Das Skript lässt beide weg, wie conUI.

## H. Sonstiges

- Die Community-Angabe „Regelsatz 4 = Hardcore“ stimmt hier nicht: 4 gibt 404, `ruleset/index` kennt nur 1, 2, 3, 15. Die Häuser 112/115/118 gibt es, sie sind aber leer.
- `…/ruleset/5/auctions/` liefert die Häuser, obwohl `ruleset/5` 404 gibt.
- Verschiedene Regelsatz-Pfade zum selben Haus können bei gleichem `Last-Modified` um ein paar Auktionen abweichen (siehe B).
- Keine Rate-Limit-Header. Blizzard nennt 36.000 Anfragen pro Stunde und 100 pro Sekunde; der Probeabruf lag mit etwa 200 Anfragen weit darunter, ein 429 kam nie.
- Die API-Daten enthalten nichts Persönliches (keine Verkäufer, keine Charaktere).
- Weil keine Verkäufer mitkommen, lassen sich eigene Auktionen nicht herausrechnen. conUI zählt sie ohnehin mit.

## Das Skript

`scripts/blizzard-abruf.mjs`, Node 20 oder neuer, keine Abhängigkeiten.

```sh
export BLIZZARD_CLIENT_ID=… BLIZZARD_CLIENT_SECRET=…
node scripts/blizzard-abruf.mjs --out ./scans                       # je Haus eine JSON-Datei
AH_TOKEN=… node scripts/blizzard-abruf.mjs --upload https://wow-auktionen.<subdomain>.workers.dev
node scripts/blizzard-abruf.mjs --out ./scans --regelsatz RP         # andere Häuser
node scripts/blizzard-abruf.mjs --out ./scans --haeuser 117:Neutral   # einzelne Häuser
```

- Standard: Region `eu`, Regelsatz `PvE` → 111 `Region-PvE - Alliance`, 114 `Region-PvE - Horde`, 117 `Region-PvE - Neutral`, also dieselben Schlüssel wie conUI's Spiel-Scans. Die Zuordnung steht in `REGELSAETZE` im Skript; `--region us` nimmt `dynamic-forever-us`.
- Pro Haus: Gegenstände und Waren holen, umrechnen in `{"v":1,"house","kind","at","listings","items":[[id,null,null,niedrigster Stückpreis,Stück,Angebote],…]}`, nach Item-ID sortiert. `at` = `Last-Modified` (sonst Abrufzeit), `listings` = alle gelesenen Auktionen (auch die weggelassenen). Namen und Qualität sind `null`.
- Ausgabe je Haus eine Zeile: Schlüssel, Haus-ID, Zeit, Auktionen, Items, geladene MB und Sekunden, Größe des Scans. Bei Fehlern in einem Haus geht es mit dem nächsten weiter, der Exit-Code ist dann 1.
- Hinter einem HTTPS-Proxy `NODE_USE_ENV_PROXY=1` setzen, sonst geht Node's `fetch` direkt raus.
- Ein zweiter Upload desselben Stands meldet der Worker als `duplicate` („hochgeladen (schon da)“).
- Der Access-Token bleibt im Speicher und erscheint in keiner Ausgabe.
- Tests: `tests/blizzard-abruf.test.mjs` (Umrechnung mit `tests/fixtures/blizzard-117.json`, einem gekürzten Ausschnitt aus Haus 117; das Haustier darin ist erfunden) und ein Upload gegen `wrangler dev` in `tests/worker.test.mjs`.

## Für den späteren Worker-PR

Entschieden: API-Scans schreiben `daily` nur alle 6 Stunden (neue Tiefstpreise immer sofort), und rohe API-Scans bleiben nur etwa 2 Tage in `scans`.

**Feld für die Herkunft:** Vorschlag `"src": "api"` im Scan. conUI schreibt kein `src`, fehlt es, ist es ein Spiel-Scan. Der heutige Worker duldet ein zusätzliches Feld: `checkSnapshot` prüft nur die bekannten Felder, und der Text wird unverändert in `scans.data` gespeichert (geprüft in `tests/worker.test.mjs`, „a scan from the Blizzard API“). Das Skript setzt `src` noch **nicht**, damit sein Format genau dem von conUI entspricht; eine Zeile in `umrechnen`, sobald der Worker es auswertet.

Was der Worker-PR dann braucht:

1. `src` in `checkSnapshot` erlauben (nur `"api"` oder fehlend) und als Spalte in `scans` ablegen (`ALTER TABLE scans ADD COLUMN src TEXT`), damit Aufräumen und Abfragen nicht jedes Mal `json_extract` über den ganzen Text brauchen.
2. `daily` für API-Scans: Zeilen nur ändern, wenn der Tiefstpreis sinkt, oder wenn seit dem letzten geschriebenen API-Stand dieses Hauses 6 Stunden vergangen sind. Dafür braucht es den Zeitpunkt des letzten vollen Schreibens je Haus (z. B. Spalte `houses.daily_at`). Spiel-Scans schreiben wie bisher immer.
3. Aufräumen: API-Scans älter als 2 Tage löschen, Spiel-Scans weiter nach 21 Tagen. Achtung: Die heutige Regel löscht relativ zum *neuesten* Scan des Hauses; stündliche API-Scans würden sie nicht stören, aber die neue Regel muss nach `src` trennen.
4. *Änderungen* und *Beide Häuser* lesen heute den neuesten Scan bzw. Scans vor 1/7/14 Tagen. Nach 2 Tagen gibt es nur noch Spiel-Scans dort; für „vor 7 Tagen“ also entweder aus `daily` rechnen oder z. B. einen API-Scan pro Tag 21 Tage lang behalten.
5. Größe: 3 Häuser × 24 × ~200 KB ≈ 14 MB pro Tag in `scans`, bei 2 Tagen ≈ 30 MB (statt etwa 300 MB bei 21 Tagen). Schreibzeilen: der erste API-Scan des Tages schreibt etwa 19.300 `daily`-Zeilen für die drei Häuser, danach höchstens alle 6 Stunden die geänderten plus neue Tiefstpreise.
6. Namen: API-Scans bringen keine Namen. Neue Item-IDs landen mit `null` in `items`; ihr Name kommt erst mit einem Spiel-Scan oder aus dem static-Namespace (siehe F).

## Offen

- **Welche Häuser sind PvE?** Die API sagt es nicht. 111/114/117 stammen aus dem Tracker und passen zu den Mengen in den Spiel-Scans, sicher ist es nicht. Prüfen: einen Spiel-Scan der Seite neben `node scripts/blizzard-abruf.mjs --out … --regelsatz PvE` und `--regelsatz PvP` legen und vergleichen, wessen Preise und Stückzahlen passen.
- Zählt conUI `listings` und „Angebote“ bei Waren genauso (eine Auktion = ein Angebot)? Bei der API ist jeder Stapel eine Auktion.
- Wie oft und wann Blizzard aktualisiert, ist nicht geprüft: Während des Abrufs (15:15–15:26 UTC) gab es keinen neuen Stand. Der eine Stand war von 14:37 UTC.
