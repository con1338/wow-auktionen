# Farmdaten

`farmdaten.json` sagt, welche Kreaturen der offenen Welt was fallen lassen, wo sie stehen, wie viele es sind und wie schnell sie wiederkommen, dazu die Erzvorkommen je Zone. Daraus und aus den Preisen rechnet `src/farm.js`, was sich zu farmen lohnt.

## Lizenz und Quelle

Dieser Ordner steht unter der **GPL-3.0-or-later** (`LICENSE`), anders als der Rest des Repos. Die Daten sind abgeleitet aus:

- [cmangos/classic-db](https://github.com/cmangos/classic-db), Commit `9f8848e66d1abe778e21a3d2c190156613cdf63b` (GPL-3.0-or-later)
- in der Aufbereitung von conUI, Ordner `EldoUI_LootData`, Datenstand `con-8`, mit deutschen Namen

Geändert wurde: ausgewählt (nur offene Welt, keine Elitegegner, Lager ab vier Kreaturen, handelbare Beute), zusammengefasst (Vorkommen je Feld von 200 Yards) und um Zone, Himmelsrichtung und Kartenkoordinaten ergänzt.

Die Kartenrahmen der Zonen (`RAHMEN` in `scripts/farmdaten-bauen.mjs`) sind nachgemessen: aus Figuren, deren Ort in der Welt (classic-db) und auf der Karte (Addon [Questie](https://github.com/Questie/Questie)) bekannt ist. Mit Questie ist auch die Zone jedes Lagers verglichen; wo die eigene Zuordnung danebenlag, steht die richtige Zone in `VON_HAND`. Questies Daten selbst sind nicht enthalten.

## Nachgeprüfte Dropraten (`korrekturen.json`)

Die Dropraten aus classic-db stimmen auf WoW: Forever nicht immer. Aufgefallen am 1.1.2027: Elementarluft steht bei den Wirbelwinden in Desolace mit rund 80 % in den Fundorten; im Spiel gezählt war es 1 Elementarluft auf etwa 20 Elementare. `korrekturen.json` nennt deshalb Paare aus Kreatur und Gegenstand, die jemand nachgeprüft hat, und `src/farm.js` (`pruefe`) legt sie über die Fundorte. Die Datei bleibt beim Neubauen von `farmdaten.json` stehen. Ein Paar, das es in den Fundorten nicht (mehr) gibt, lässt die Tests scheitern; auf dem Server fällt der Teil Farmen dann aus und nennt die Zeile.

Jede Zeile in `beute` ist `[npc, item, rate, quelle]`. `rate` ist die Stückzahl je besiegter Kreatur (Chance mal mittlere Stapelgröße), oder `null`, wenn der Wert der Fundorte bleibt. `quelle` ist ein Schlüssel aus `quellen`:

| Quelle | Bedeutung | Auf der Seite |
|---|---|---|
| `gezaehlt` | Im Spiel auf WoW: Forever selbst gezählt. Geht vor allem anderen. | „im Spiel selbst gezählt“ |
| `zaehlung` | Zwei Zählungen von Spielern stimmen überein: Wowheads Datenbank für WoW: Forever und Wowhead Classic, dort nur Season of Discovery und Jubiläumsserver (seit 2023). | „geprüft“ |
| `strittig` | Dieselben zwei Zählungen widersprechen sich. | „strittig“ |

Alles, was nicht in der Datei steht, zeigt die Seite als „ungeprüft“. Die Angabe gilt für den Gegenstand, um den es in der Zeile geht, nicht für die Beute nebenher. Setzt sich die Beute eines Platzes aus mehreren Kreaturen zusammen, zählt, woher vier Fünftel der Stücke kommen.

**Eigene Zählungen** stehen mit ihren Zahlen in `zaehlungen` (Tag, Ort, Kreaturen, Funde, besiegte Gegner, Minuten), damit sichtbar bleibt, worauf eine Rate steht. 1 Fund auf 20 Gegner lässt alles zwischen 1 % und 24 % zu; erst mit mehr Gegnern wird die Zahl genau. Die Minuten halten fest, wie viele Gegner man dort wirklich schafft, und die Notiz, woran es lag. In Desolace waren es etwa 40 Elementare in der Stunde, weil nicht genug da waren, nicht weil der Kampf länger dauert; die Rechnung nimmt für die Elementare allein je nach Lager 58 bis 121 an.

**Die Regel für die zwei Zählungen** (Stand 1.1.2027, 103 Paare: 3 gezählt, 49 gedeckt, 51 strittig):

1. Beide Zählungen brauchen mindestens 150 Beutezüge und zusammen 30 Funde.
2. Wowhead zählt je geplünderter Leiche, gerechnet wird je besiegter Kreatur. Eine Leiche ohne Beute lässt sich nicht plündern und fehlt in der Zählung; bei Gegnern ohne Münzen (Elementare, Tiere) ist die gezählte Rate deshalb zu hoch. Sie wird umgerechnet mit der Chance aus den Fundorten, dass die Leiche sonst nichts hat (conUI, `LD.goldLoot`). Das ist eine Näherung mit Classic-Werten.
3. Maßgeblich ist immer die kleinere der beiden Raten. Die Zählungen stimmen überein (`zaehlung`), wenn ihre 95-%-Bereiche (Wilson) überlappen oder die Raten höchstens um den Faktor 1,5 auseinanderliegen; sonst ist das Paar `strittig`.
4. Der Wert der Fundorte bleibt, wenn er im 95-%-Bereich der maßgeblichen Zählung liegt oder höchstens 20 % neben ihrer Rate. Sonst gilt die maßgebliche Rate, sofern sie auf mindestens 20 Funden steht; steht sie auf weniger, bleibt das Paar ungeprüft.

Ein Wert der Fundorte steigt also nur, wenn beide Zählungen darüber liegen. Geprüft sind die Paare, an denen die besten Vorschläge hingen, nicht alle.

**Warum die kleinere, und nicht einfach Wowheads Zahlen für Forever?** Für dieselben Wirbelwinde nennt Wowhead in der Forever-Datenbank 61 bis 67 %, in Classic seit 2023 4,5 bis 4,9 %; gezählt waren es etwa 5 % je besiegtem Gegner. Eine mögliche Erklärung, nicht belegt: Auf Forever haben diese Gegner sonst fast keine Beute, die meisten Leichen lassen sich gar nicht plündern, und unter den wenigen geplünderten ist die Luft dann häufig. Bei den Elementaren (Luft, Erde, Feuer, Wasser) liegen Wowheads Forever-Zahlen oft um ein Mehrfaches über den Classic-Zahlen. Solange das nur eine eigene Zählung entscheiden kann, gilt die kleinere Rate.

**Eine eigene Zählung eintragen:** Gegner und Funde zählen und die Minuten dazu (ab etwa 50 Gegnern wird es brauchbar), in `zaehlungen` eintragen und je Kreatur die Zeile des Paars ersetzen oder anlegen: `rate` = Funde durch besiegte Gegner (bei null Funden einen halben Fund ansetzen), Quelle `gezaehlt`. Nach Gegenstand und Kreatur einsortieren, `stand` auf den Tag setzen, `npm test`. Die Nummern von Kreatur und Gegenstand stehen in den Adressen bei Wowhead (`npc=…`, `item=…`).

## Neu bauen

Nur nötig, wenn conUI neue Beutedaten hat:

```sh
node scripts/farmdaten-bauen.mjs --conui <Ordner von conUI>
```

Das Skript prüft sich selbst und bricht ab, wenn zu viele Orte in der falschen Zone landen oder ein bekannter Ort nicht stimmt. Danach Commit und Datenstand oben anpassen; `tests/farm.test.mjs` vergleicht den Commit und meldet Zeilen in `korrekturen.json`, die zum neuen Stand nicht mehr passen.

## Grenzen

- Es sind Werte aus WoW Classic. WoW: Forever kann davon abweichen, am stärksten bei den Dropraten (siehe oben); neue Gebiete und neue Vorkommen fehlen.
- Wie viele Gegner man in der Stunde besiegt, ist geschätzt (`jeKreatur` in `src/farm.js`) und gilt für einen Platz ohne andere Spieler. Ob so viele Gegner dastehen und so schnell wiederkommen, wie die Fundorte sagen, ist auf WoW: Forever nicht geprüft: In Desolace kamen zu wenige nach (siehe `zaehlungen`), der Nachschub ist dort zu günstig gerechnet.
- **Erzvorkommen fehlen** ganz im Ödland, in den Östlichen Pestländern und in Silithus, fast ganz in Un'Goro, der Brennenden Steppe, den Westlichen Pestländern, den Verwüsteten Landen und den Sümpfen des Elends. In den Ausgangsdaten stehen dort keine.
- Die Zone der Lager stimmt mit Questie überein (1300 von 1301 vergleichbaren Lagern, Stand `con-8`). Bei Erzfeldern an einer Grenze kann die Nachbarzone dastehen (etwa jedes 25. Feld). Wo die Zuordnung eines Lagers knapp ist, nennt die Seite beide Zonen.
- Bedingungen an Beute (eine Quest, ein Gegenstand im Gepäck) stehen nicht in den Daten. Bekannte stehen in `src/farm.js` (`HINWEIS`).
- Kräuter, Leder und Angeln fehlen.
