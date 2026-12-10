# Auktionshäuser über Blizzards Web-API

Probeabruf vom 10.12.2026 (etwa 15:15–15:30 Uhr UTC) gegen die Game-Data-API von Blizzard für WoW: Forever, EU, mit einem Client-Credentials-Token. Die Zahlen stammen aus diesem Abruf; die Zeiten des nächsten Stands (15:37) und die geänderten Zeilen zwischen zwei Ständen hat die Gegenprüfung gemessen. Rohdaten lagen nur außerhalb des Repos.

> **Betrieb:** Der stündliche Abruf läuft auf dem eigenen Server (`--upload http://127.0.0.1:8787`, systemd-Timer um Minute 45, siehe [docs/eigener-server.md](eigener-server.md)). Dort gibt es keine D1-Grenzen, und die Seite kann drei Häuser. Nicht stündlich an die Cloudflare-Seite: Dort brauchten stündliche API-Scans mehr D1-Schreibzeilen, als der Free-Plan am Tag erlaubt (siehe [unten](#für-den-späteren-worker--und-seiten-pr)).

Das Skript dazu ist `scripts/blizzard-abruf.mjs` ([Aufruf](#das-skript)).

## Kurzfassung

- `https://eu.api.blizzard.com/data/wow/ruleset/2/auctions/{haus}` und `…/{haus}/commodities`, Namespace `dynamic-forever-eu`, mit Bearer-Token. Locale ist egal (Auktionen haben keinen Text).
- EU + Normal (= `Region-PvE`): **Allianz 111, Horde 114, neutral 117** laut Community-Tracker; die API selbst bestätigt die Zuordnung nicht (siehe B).
- Der Regelsatz im Pfad filtert nichts. Jeder Regelsatz liefert alle 15 Häuser.
- Ein Haus braucht zwei Abrufe (Gegenstände und Waren): Allianz und Horde je etwa 30 MB JSON (gzip etwa ein Zehntel), neutral 5 MB, zusammen unter 3 s. Umgerechnet sind es 130–210 KB je Haus.
- `Last-Modified` ja, `ETag` nein, `If-Modified-Since` liefert 304. Neuer Stand stündlich um Minute 37, über etwa 50 s verteilt.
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

- `id` Auktions-ID; `item.id`; dazu optional `item.bonus_lists` (z. B. „des Adlers“-Varianten), `item.context` (1, 7, 11, 14, 15, 75) und `item.modifiers` (nur Typ 28 gesehen). Im Haus 111 hatten 55.730 von 184.606 Einträgen Bonus-Listen und 36.794 Modifier.
- `buyout` in Kupfer (fehlt bei reinen Gebots-Auktionen), `bid` nur, wenn jemand geboten hat bzw. ein Startgebot steht (111: 751 von 184.606), `quantity`, `time_left` (`SHORT`, `MEDIUM`, `LONG`, `VERY_LONG`).
- Kein Verkäufer, keine Restzeit in Minuten, keine Haustier-Felder (`pet_species_id` usw.) gesehen.
- **`quantity` war bei allen Gegenständen in allen Häusern 1.** Stapelbares steht unter den Waren. Ob `buyout` bei `quantity > 1` der Gesamtpreis wäre, lässt sich deshalb an den Daten nicht prüfen. Die Retail-API meint dort den Gesamtpreis; das Skript rechnet wie conUI `floor(buyout / quantity)` und lässt einen Stückpreis 0 weg (conUI: Auction.lua um Zeile 2920/2926).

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
- Stände: `14:37:13` (117), `14:37:39` (114), `14:37:40` (111), `14:37:04` (leere Häuser); bis 15:26 UTC unverändert. Der nächste Stand kam genau eine Stunde später: 117 um 15:37:15, 114 um 15:37:52, 111 um 15:37:53 (Gegenstände) / 15:37:54 (Waren), die leeren Häuser um 15:37:04 (gemessen von der Gegenprüfung). Also **stündlich um Minute 37**, über etwa 50 s verteilt, nicht Minute 23 wie in der Community genannt.
- **Gegenstände und Waren eines Hauses können um eine Sekunde auseinanderliegen.** Wer genau in diesem Fenster abruft, bekommt neue Gegenstände und eine Stunde alte Waren. Das Skript vergleicht deshalb die beiden `Last-Modified`: Bei mehr als 10 Minuten Abstand holt es das Haus nach 60 s einmal neu, und passt es dann immer noch nicht, entsteht kein Scan.
- Für den Zeitplan-PR: frühestens Minute 40 abrufen, empfohlen etwa Minute 45, mit `If-Modified-Since` (letztes `Last-Modified` merken, bei 304 nichts tun).

## F. Namen im static-Namespace

`GET /data/wow/item/{id}?namespace=static-forever-eu&locale=de_DE` (der Link in der Antwort zeigt auf eine Version wie `static-1.60.1_70399-forever-eu`). Stichprobe: 50 zufällige von 7.637 Item-IDs aus 111, 114 und 117:

- **32 mit Namen (200), 18 mit 404.** Alle 8 IDs ab 200.000 (Forever-eigene Gegenstände) hatten einen Namen.
- Alle 18 fehlenden gab es in `static-classic1x-eu` (z. B. 6179 „Freibeuter-Cape“). Mit `locale=en_US` blieben sie 404.
- Die Antwort enthält `quality.type` (`POOR`, `COMMON`, `UNCOMMON`, `RARE`, `EPIC`, …).

### Namen über die Such-API (gemessen am 10.12.2026 abends)

`GET /data/wow/search/item?namespace=static-forever-eu&orderby=id&_pageSize=1000&id=[<von>,<bis>]`:

- Bis zu **1.000 Gegenstände je Anfrage**, nach ID sortiert, etwa 1,7 MB und 0,3–1 s. Mehr als 1.000 Treffer werden abgeschnitten (`resultCountCapped`), mit `_page` kommt man nicht weiter; man fragt also mit der nächsten ID hinter dem letzten Treffer weiter.
- Die Namen stehen in allen Sprachen (`name.de_DE`, …); `locale` wird hier nicht beachtet. Dazu `quality.type`.
- Für die 7.659 Item-IDs der drei PvE-Häuser: **`static-forever-eu` kennt 4.472** (58 %, 17 Anfragen, 7 s), **`static-classic1x-eu` 6.443** (84 %, 19 Anfragen, 6 s), **zusammen 7.404 (96,7 %)**. 2.932 stehen nur in classic1x. Bei Gegenständen in beiden unterscheiden sich 70 in der Qualität und 52 im Namen (z. B. 2580: forever UNCOMMON, classic1x COMMON); dann gilt forever, denn das ist das Spiel.
- **255 IDs stehen in keinem Namespace**, auch nicht in `static-classic-eu` oder `static-eu` (Stichprobe von 5). Bis auf eine (7192) sind es neue Forever-Gegenstände ab ID 216.483, wohl neuer als der Stand der statischen Daten. Die benennt nur ein conUI-Scan.

Das Skript (`scripts/blizzard-namen.mjs`):

- Fragt den Server nach den IDs ohne Namen (`GET /api/names?missing=1`) und schickt gefundene Namen an `POST /api/names` (nur mit `AH_TOKEN`, Lesezugang 403).
- **Erstbefüllung** (`--nur-namen`): Such-API über forever, dann classic1x für den Rest, dann Einzelabruf für das, was die Suche nicht kennt. Gemessen: 7.359 IDs, 28,5 s, 542 Anfragen (etwa 32 Such-Anfragen und 2 × 255 Einzelabrufe für die unbekannten), 7.104 Namen.
- **Stündlich** nach den Scans: Einzelabruf (`/data/wow/item/{id}`, erst forever, dann classic1x) für höchstens 300 IDs und 2 Minuten, 4 gleichzeitig (gemessen: 300 IDs in 15 s, 394 Anfragen). Ein Fehler dabei ändert nichts an den schon hochgeladenen Scans.
- 429 und 5xx: bis zu viermal mit wachsender Pause (oder `Retry-After`); 404 heißt „nicht gefunden“. Weit unter Blizzards Grenzen (100/s, 36.000/h).
- Was in keinem Namespace steht, merkt sich ein **Negativ-Cache** (`NAMEN_CACHE`, auf dem Server `/var/lib/wow-auktionen/namen-cache.json`) und wird erst nach 7 Tagen wieder gefragt.
- Qualität wie conUI: POOR 0, COMMON 1, UNCOMMON 2, RARE 3, EPIC 4, LEGENDARY 5, ARTIFACT 6, HEIRLOOM 7.

Im Worker: API-Namen füllen nur Lücken (`name IS NULL`, bzw. eine fehlende Qualität); Namen aus Spiel-Scans gehen vor und ersetzen einen API-Namen beim nächsten Scan. Ein Scan ohne Namen (`null`) löscht keinen. Geschrieben wird nur, was eine Lücke füllt: dieselbe Liste ein zweites Mal schreibt 0 Zeilen (geprüft in `tests/worker.test.mjs`). Bei Cloudflare kostete die Erstbefüllung also einmal so viele Schreibzeilen, wie Namen fehlen (hier 7.104), danach nur die neuen.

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
AH_TOKEN=… node scripts/blizzard-abruf.mjs --upload http://127.0.0.1:8787   # an den eigenen Server
node scripts/blizzard-abruf.mjs --out ./scans --regelsatz RP         # andere Häuser
node scripts/blizzard-abruf.mjs --out ./scans --haeuser 117:Neutral   # einzelne Häuser
```

- `--upload` an den eigenen Server (siehe oben), nicht stündlich an Cloudflare. Die Adresse wird vor dem ersten Download geprüft (`http://` oder `https://`).
- Standard: Region `eu`, Regelsatz `PvE` → 111 `Region-PvE - Alliance`, 114 `Region-PvE - Horde`, 117 `Region-PvE - Neutral`, also dieselben Schlüssel wie conUI's Spiel-Scans. Die Zuordnung steht in `REGELSAETZE` im Skript; `--region us` nimmt `dynamic-forever-us`.
- Pro Haus: Gegenstände und Waren holen und in einen Scan umrechnen, Zeilen nach Item-ID sortiert. Namen und Qualität sind im Scan `null`; die Namen kommen getrennt über `/api/names` (siehe F). Stückpreis wie conUI: `floor(buyout / quantity)`, 0 fällt weg. Die Felder:

  | Feld | Inhalt | conUI |
  |---|---|---|
  | `v` | `1` | ja |
  | `src` | `"api"` | fehlt (= Spiel-Scan) |
  | `house`, `kind` | z. B. `"Region-PvE - Horde"`, `"Horde"` | ja |
  | `at` | Stand des Scans: das spätere der beiden `Last-Modified` (Unix-Sekunden), ohne `Last-Modified` die Abrufzeit | ja |
  | `at_items` | `Last-Modified` von `/auctions/{haus}` (Gegenstände), Unix-Sekunden; fehlt ohne Header | nein |
  | `at_commodities` | `Last-Modified` von `…/commodities` (Waren), Unix-Sekunden; fehlt ohne Header | nein |
  | `refetched` | `true`, wenn das Haus wegen zweier Stände neu geholt wurde (siehe E); sonst fehlt das Feld | nein |
  | `listings` | alle gelesenen Auktionen, auch die weggelassenen | ja |
  | `items` | `[[id, null, null, niedrigster Stückpreis, Stück, Angebote], …]` | ja |

  Der heutige Worker nimmt die zusätzlichen Felder an und speichert den Text unverändert in `scans.data`; `/api/scan` gibt ihn so zurück (geprüft in `tests/worker.test.mjs`).
- Die Zusammenfassung nennt beide Zeiten, z. B. `2026-12-10T15:37:54Z (Gegenstände 15:37:53, Waren 15:37:54)`, und nach einem Neuabruf „neu geholt, erst zwei Stände“.
- Kein Scan, wenn einer der beiden Endpunkte keine Auktionen liefert (conUI exportiert nie einen leeren oder halben Scan) oder Gegenstände und Waren aus zwei Ständen stammen (siehe E). Dann steht eine Meldung auf stderr.
- 5xx und 429 werden bis zu dreimal versucht (2 s, 4 s Pause), 4xx nicht.
- Ausgabe je Haus eine Zeile: Schlüssel, Haus-ID, Zeit, Auktionen, Items, geladene MB und Sekunden, Größe des Scans. Bei Fehlern in einem Haus geht es mit dem nächsten weiter, der Exit-Code ist dann 1.
- Hinter einem HTTPS-Proxy `NODE_USE_ENV_PROXY=1` setzen, sonst geht Node's `fetch` direkt raus.
- Ein zweiter Upload desselben Stands meldet der Worker als `duplicate` („hochgeladen (schon da)“).
- Der Access-Token bleibt im Speicher und erscheint in keiner Ausgabe.
- Tests: `tests/blizzard-abruf.test.mjs` (Umrechnung mit `tests/fixtures/blizzard-117.json`, einem gekürzten Ausschnitt aus Haus 117; das Haustier darin ist erfunden; dazu Wiederholungen, Fehlermeldungen ohne Token, leere/halbe Häuser, zwei Stände und eine kaputte `--upload`-Adresse gegen ein nachgebautes `fetch`) und ein Upload gegen `wrangler dev` in `tests/worker.test.mjs`.
- `npm test` lief auf `main` gar nicht: `node --test tests/` endete unter Node 22 und 24 rot mit „Cannot find module …/tests“. Seit diesem Branch heißt es `node --test "tests/*.test.mjs"`.

## Für den späteren Worker- und Seiten-PR

**Stand 10.12.2026 abends: Mit dem eigenen Server (Node + SQLite, [docs/eigener-server.md](eigener-server.md)) entfällt dieser Abschnitt für den Betrieb.** Dort wird `daily` bei jedem Upload geschrieben wie bei Spiel-Scans (nur geänderte Zeilen), ohne 6-h-Drossel und ohne Zeilenbudget; rohe Scans bleiben `KEEP_SCAN_DAYS` (30) Tage, Tageszeilen `KEEP_DAILY_DAYS` (183) Tage. Die Seite kann drei Häuser (Punkt 0 ist erledigt). Das Folgende gilt nur noch, falls API-Scans doch einmal stündlich zu Cloudflare gehen sollen; feste Schreibzeiten (z. B. 0/6/12/18 Uhr Berlin statt „6 h nach dem letzten Schreiben“) wären dann noch zu entscheiden.

Entschieden für Cloudflare (Nutzer, 10.12.2026): API-Scans schreiben `daily` **nur alle 6 Stunden**, mit dem Tiefstpreis als Minimum über die rohen API-Scans seit dem letzten Schreiben. Neue Tiefstpreise werden **nicht** sofort geschrieben. Rohe API-Scans bleiben etwa 2 Tage in `scans`.

**Feld für die Herkunft:** Das Skript setzt `"src": "api"` in jeden Scan. conUI schreibt kein `src`; fehlt es, ist es ein Spiel-Scan. Der heutige Worker duldet das zusätzliche Feld: `checkSnapshot` prüft nur die bekannten Felder, und der Text wird unverändert in `scans.data` gespeichert (geprüft in `tests/worker.test.mjs`, „a scan from the Blizzard API“). So erkennt der Worker-PR auch API-Scans, die vorher hochgeladen wurden.

**Gemessene Schreibzeilen:** Zwischen den Ständen 14:37 und 15:37 UTC haben sich in den drei PvE-Häusern 15.416 von etwa 19.400 Zeilen geändert (Allianz 6.275 + 92 neu, Horde 6.063 + 63, Neutral 2.715 + 208), bei 5.547 davon war der Tiefstpreis gesunken. Mit dem heutigen Worker schreibt also jeder stündliche Upload etwa 15.000 `daily`-Zeilen; nach rund 6 Uploads am Tag ist die Grenze von 100.000 erreicht.

Damit sind es höchstens 4 Schreibvorgänge je Item, Haus und Tag, also höchstens etwa 78.000 Zeilen für die drei Häuser (gemessen: der erste des Tages ~19.400, die weiteren je etwa 15.000 geänderte), dazu die Spiel-Scans. Kein Tiefstpreis geht verloren, er steht nur bis zu 6 Stunden später in `daily`.

*Verworfen:* „alle 6 h voll, neue Tiefstpreise sofort“. Mit den gemessenen ~5.500 gesunkenen Tiefstpreisen je Stunde käme sie zu nah an die 100.000 Zeilen am Tag (4 volle Schreibvorgänge ergeben schon rund 65.000 Zeilen, dazu die Tiefs aus 20 weiteren Stunden).

Was der Worker-PR dann braucht:

0. *(Erledigt, auch für Cloudflare.)* **Seite: drei Häuser.** `public/app.js` verglich `houses[1]` mit `houses[0]` (*Beide Häuser*, um Zeile 414 und 464–476), und die Unterschied-Spalte der Gegenstandsseite gibt es nur bei genau zwei Häusern mit Daten. Mit drei Häusern verglichen *Beide Häuser* Allianz mit Neutral. Nötig: wählen, welche zwei Häuser verglichen werden, Standard **Horde gegen Neutral** (der Nutzer spielt Horde); die Unterschied-Spalte darf nicht an genau zwei Häusern hängen.
1. `src` in `checkSnapshot` erlauben (nur `"api"` oder fehlend) und als Spalte in `scans` ablegen (`ALTER TABLE scans ADD COLUMN src TEXT`), damit Aufräumen und Abfragen nicht jedes Mal `json_extract` über den ganzen Text brauchen. Die beiden Stände `at_items` und `at_commodities` (und `refetched`) darf er ebenso als Spalten übernehmen; heute stehen sie nur im Text.
2. `daily` für API-Scans: nur schreiben, wenn seit dem letzten Schreiben aus API-Scans dieses Hauses 6 Stunden vergangen sind. Dafür braucht es diesen Zeitpunkt je Haus (z. B. Spalte `houses.daily_at`). `low` ist dann das Minimum über alle API-Scans des Hauses seit `daily_at` (aus `scans.data`, die 2 Tage dort liegen) und dem bisherigen Tageswert; `last`, `units` und `offers` kommen aus dem neuesten Scan. Achtung beim Tageswechsel (Berlin): Scans vor Mitternacht gehören zum alten Tag. Spiel-Scans schreiben wie bisher immer.
2a. Die geschriebenen `daily`-Zeilen je Tag mitzählen und sichtbar machen, z. B. in `/api/status` (heute und gestern) und als Log-Zeile je Upload. Dann sieht man, ob der Free-Plan reicht.
3. Aufräumen: API-Scans älter als 2 Tage löschen, Spiel-Scans weiter nach `KEEP_SCAN_DAYS` (heute 30) Tagen. Achtung: Die heutige Regel löscht relativ zum *neuesten* Scan des Hauses; stündliche API-Scans würden sie nicht stören, aber die neue Regel muss nach `src` trennen.
4. *Änderungen* und *Beide Häuser* lesen heute den neuesten Scan bzw. Scans vor 1/7/14 Tagen. Nach 2 Tagen gibt es nur noch Spiel-Scans dort; für „vor 7 Tagen“ also entweder aus `daily` rechnen oder z. B. einen API-Scan pro Tag 21 Tage lang behalten.
5. Größe: 3 Häuser × 24 × ~200 KB ≈ 14 MB pro Tag in `scans`, bei 2 Tagen ≈ 30 MB (statt etwa 300 MB bei 21 Tagen). Schreibzeilen: höchstens 4 Schreibvorgänge am Tag, der erste etwa 19.300 `daily`-Zeilen für die drei Häuser, die weiteren je etwa 15.000.
6. Namen: API-Scans bringen keine Namen; neue Item-IDs landen mit `null` in `items`. *(Erledigt:* der Abruf holt sie aus dem static-Namespace, siehe F.)

## Daten fürs Addon (GET /api/addon-data)

Der Server rendert `EldoUI_MarketData/Data.lua` nach dem Vertrag von conUI (Format 1, `docs/wiki/auction-market-data.md` im conUI-Repo; Code: `src/addon.js`). Der Uploader auf dem PC lädt sie mit ETag und schreibt sie (siehe README).

- Je Haus mit einem Scan: `key`, `at` (letzter Scan), `day = floor(at / 86400)`, `items`, und `data` mit einer Zeile pro Gegenstand: `id,preis,stück,angebote,d0,…,d13`. preis/stück/angebote aus dem letzten Scan (leer, wenn der Gegenstand dort fehlt), `dK` der Tagestiefstwert des UTC-Tags `day − K`. Keine Namen, keine Haustiere (82800). Häuser ohne Scan fehlen (conUI verlangt `at` und `day`).
- **Tage:** `daily` speichert Berliner Kalendertage als Tage seit 1970; dieselbe Zahl ist der UTC-Tag desselben Datums, so wird abgebildet (1–2 Stunden Verschiebung). Zwischen 22 und 24 Uhr UTC hat Berlin schon den nächsten Tag; diese Zeile (`day + 1`) stammt aus Scans im UTC-Tag `day` und geht in `d0` ein (das Kleinere). Kein `dK` zeigt nach `day`. Aus den rohen Scans neu zu rechnen wäre genauer, hieße aber bis zu 1.000 Scans à 200 KB je Aufbau (bei Cloudflare unmöglich).
- **ETag** `md1-14-<neuester Scan>`, auch in der ersten Zeile der Datei. Namen ändern die Datei nicht. Der Server hält die fertige Datei im Speicher, bis ein neuer Scan kommt; `If-None-Match` gibt 304.
- **Gemessen** mit echten Daten (frische Datenbank, 3 Häuser, ein Tag `daily`): siehe Bericht zum Commit; die Datei für 3 Häuser mit 14 vollen Tagen schätzt conUI auf etwa 1,6 MB.
- **Hausschlüssel** nur nach `^[A-Za-z0-9 ._'-]+ - (Alliance|Horde|Neutral)$` (wie `Region-PvE - Horde`). Andere lässt der Server weg, statt sie zu escapen: Der Uploader prüft die Datei streng (sie ist Lua-Code) und lehnte sonst die ganze Datei ab.
- Rechte: voller Zugang und Lesezugang (Bearer und Cookie), ohne Anmeldung 401.
- **Nur auf dem eigenen Server** (`ADDON_DATA=1`, setzt server/server.mjs von selbst). Bei Cloudflare 501: Ein Aufbau liest einmal ganz `daily` (bei 183 Tagen 3,6 Mio. Lesezeilen) und braucht weit mehr als die 10 ms CPU des Free-Plans.
- **Aufbau** (3 Häuser × 6.500 Gegenstände, node:sqlite): 14 Tage `daily` 0,2 s, 183 Tage 0,3 s, je 31 MB Heap; `daily` kommt zusammengefasst je Gegenstand und Haus (`group_concat`), ein Vierzehntel der Zeilenobjekte. Ein Index auf `daily(day)` macht es langsamer (GROUP BY muss dann sortieren), darum keiner.

## Offen

- **Welche Häuser sind PvE?** Die API sagt es nicht. Die Vorgabe 111/114/117 folgt den Community-Angaben und passt zu den Mengen in den Spiel-Scans; der Nutzer spielt Horde-PvE und hat 114 gewählt. Prüfen: kurz nach einem Spiel-Scan `node scripts/blizzard-abruf.mjs --out a --regelsatz PvE` und `--out b --regelsatz PvP` laufen lassen und bei einigen Gegenständen Tiefstpreis und Stück mit dem Spiel-Scan auf der Seite vergleichen.
- Angebote bei Waren: conUI zählt jede Zeile der Replicate-Liste als ein Angebot (Auction.lua um Zeile 2775), genau wie das Skript jede API-Auktion. Ob eine Spielzeile genau einer API-Auktion entspricht, zeigt erst ein Vergleich mit einem Spiel-Scan.
