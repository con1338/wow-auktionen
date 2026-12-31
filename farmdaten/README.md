# Farmdaten

`farmdaten.json` sagt, welche Kreaturen der offenen Welt was fallen lassen, wo sie stehen, wie viele es sind und wie schnell sie wiederkommen, dazu die Erzvorkommen je Zone. Daraus und aus den Preisen rechnet `src/farm.js`, was sich zu farmen lohnt.

## Lizenz und Quelle

Dieser Ordner steht unter der **GPL-3.0-or-later** (`LICENSE`), anders als der Rest des Repos. Die Daten sind abgeleitet aus:

- [cmangos/classic-db](https://github.com/cmangos/classic-db), Commit `9f8848e66d1abe778e21a3d2c190156613cdf63b` (GPL-3.0-or-later)
- in der Aufbereitung von conUI, Ordner `EldoUI_LootData`, Datenstand `con-8`, mit deutschen Namen

Geändert wurde: ausgewählt (nur offene Welt, keine Elitegegner, Lager ab vier Kreaturen, handelbare Beute), zusammengefasst (Vorkommen je Feld von 200 Yards) und um Zone, Himmelsrichtung und Kartenkoordinaten ergänzt.

Die Kartenrahmen der Zonen (`RAHMEN` in `scripts/farmdaten-bauen.mjs`) sind nachgemessen: aus Figuren, deren Ort in der Welt (classic-db) und auf der Karte (Addon [Questie](https://github.com/Questie/Questie)) bekannt ist. Mit Questie ist auch die Zone jedes Lagers verglichen; wo die eigene Zuordnung danebenlag, steht die richtige Zone in `VON_HAND`. Questies Daten selbst sind nicht enthalten.

## Neu bauen

Nur nötig, wenn conUI neue Beutedaten hat:

```sh
node scripts/farmdaten-bauen.mjs --conui <Ordner von conUI>
```

Das Skript prüft sich selbst und bricht ab, wenn zu viele Orte in der falschen Zone landen oder ein bekannter Ort nicht stimmt. Danach Commit und Datenstand oben anpassen; `tests/farm.test.mjs` vergleicht den Commit.

## Grenzen

- Es sind Werte aus WoW Classic. WoW: Forever kann davon abweichen; neue Gebiete und neue Vorkommen fehlen.
- **Erzvorkommen fehlen** ganz im Ödland, in den Östlichen Pestländern und in Silithus, fast ganz in Un'Goro, der Brennenden Steppe, den Westlichen Pestländern, den Verwüsteten Landen und den Sümpfen des Elends. In den Ausgangsdaten stehen dort keine.
- Die Zone der Lager stimmt mit Questie überein (1300 von 1301 vergleichbaren Lagern, Stand `con-8`). Bei Erzfeldern an einer Grenze kann die Nachbarzone dastehen (etwa jedes 25. Feld). Wo die Zuordnung eines Lagers knapp ist, nennt die Seite beide Zonen.
- Bedingungen an Beute (eine Quest, ein Gegenstand im Gepäck) stehen nicht in den Daten. Bekannte stehen in `src/farm.js` (`HINWEIS`).
- Kräuter, Leder und Angeln fehlen.
