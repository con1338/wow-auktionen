// Tests für den Teil Farmen: die Rechnung (src/farm.js), die Fundorte und nachgeprüften Dropraten im Repo (farmdaten/) und der Auftrag an Claude
// (scripts/farm-claude.mjs). Ohne Netz, ohne Datenbank.
//   node --test tests/farm.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Verlauf } from "../src/muster.js";
import { FARM, ladeDaten, farmGegenstaende, maerkte, kreaturenPlaetze, bergbauPlaetze, abbauten, farmKandidaten } from "../src/farm.js";
import { FARM_AUFGABE, farmFuerClaude } from "../scripts/farm-claude.mjs";
import { bewerten, URTEILE } from "../scripts/muster-claude.mjs";
import { farmDatei, parseArgs, platzText } from "../scripts/muster-analyse.mjs";

// npc, Name, Stufe von, bis, Zone, grenzt, Lage, Kartenkoordinaten x und y, Karte, Nord, West, Anzahl, zurück nach s, Weg in Yards, neutral, Kupfer, Beute
const kreatur = (npc, name, x = {}) => {
  const k = { min: 50, max: 50, zone: 1, grenzt: null, lage: "Norden", kx: 50, ky: 10, karte: 1, nord: 0, west: 0, anzahl: 40, zurueck: 300, weg: 20, neutral: 0, kupfer: 100, beute: [], ...x };
  return [npc, name, k.min, k.max, k.zone, k.grenzt, k.lage, k.kx, k.ky, k.karte, k.nord, k.west, k.anzahl, k.zurueck, k.weg, k.neutral, k.kupfer, k.beute];
};
const ITEMS = { 1: ["Luft", 400, 1], 2: ["Leder", 100, 1], 3: ["Formel", 0, 3], 4: ["Erz", 250, 1], 5: ["Blut", 9400, 1], 12431: [null, 0, 1] };
const daten = (kreaturen, x = {}, korrekturen = null) => ladeDaten({ stand: {}, zonen: { 1: "Winterquell", 2: "Azshara", 3: "Tanaris" }, items: ITEMS, kreaturen, erzarten: [], erze: {}, adern: [], ...x }, korrekturen);

const HORDE = { id: 1, key: "h", kind: "Horde" }, NEUTRAL = { id: 2, key: "n", kind: "Neutral" };
// Stündliche Scans über einige Tage. zeilen: { Gegenstand: [Preis oder (tag) => Preis, Stück, Angebote, weg je Stunde] }.
function verlauf(house, zeilen, tage = 8) {
  const v = new Verlauf(house, new Set(Object.keys(ITEMS).map(Number)));
  for (let h = 0; h < tage * 24; h++) {
    const at = Date.UTC(2026, 11, 1, 0, 30) / 1000 + h * 3600, preis = (p) => (typeof p === "function" ? p(Math.floor(h / 24)) : p);
    const da = Object.entries(zeilen).filter(([, z]) => preis(z[0]) > 0);
    v.add({ at, items: da.map(([id, z]) => [Number(id), "x", 1, preis(z[0]), z[1], z[2]]), flow: { since: at - 3600, items: Object.entries(zeilen).map(([id, z]) => [Number(id), z[3], 0]) } });
  }
  return v;
}

test("maerkte: vorsichtiger Preis, Absatz, das eigene Haus geht vor", () => {
  const d = daten([]);
  // Der Preis der letzten zwei Tage ist eine Spitze; gerechnet wird mit dem üblichen.
  const spitze = maerkte([verlauf(HORDE, { 1: [(t) => (t >= 6 ? 90000 : 10000), 100, 20, 5] })], d).get(1);
  assert.equal(spitze.preis, 10000);
  assert.equal(spitze.netto, 9999 * 0.95);
  assert.equal(spitze.absatz, 24, "ein Fünftel von 120 am Tag");
  assert.equal(spitze.sicher, true);
  // Kaum Käufer oder zu wenige Angebote: ein Preis, auf den die Rechnung nicht baut.
  assert.equal(maerkte([verlauf(HORDE, { 1: [10000, 100, 20, 0] })], d).get(1).sicher, false);
  assert.equal(maerkte([verlauf(HORDE, { 1: [10000, 100, 2, 5] })], d).get(1).sicher, false);
  // Billiger als beim Händler: gar kein Markt.
  assert.equal(maerkte([verlauf(HORDE, { 1: [300, 100, 20, 5] })], d).has(1), false);
  // Verkäufe noch unbekannt (alte Scans ohne flow): ein Zehntel der Stücke, die gerade stehen.
  const ohne = new Verlauf(HORDE, new Set([1]));
  for (let h = 0; h < 96; h++) ohne.add({ at: Date.UTC(2026, 11, 1, 0, 30) / 1000 + h * 3600, items: [[1, "x", 1, 10000, 300, 20]] });
  const u = maerkte([ohne], d).get(1);
  assert.deepEqual([u.liquiditaet.wegProTag, u.absatz, u.sicher], [null, 30, true]);
  // Seit Tagen nicht mehr da: auch keiner.
  assert.equal(maerkte([verlauf(HORDE, { 1: [(t) => (t < 4 ? 10000 : 0), 100, 20, 5], 2: [5000, 9, 9, 9] })], d).has(1), false);
  // Neutral zählt erst, wenn nach der höheren Gebühr 15 % mehr bleiben, oder wenn es sich nur dort sicher verkauft.
  const haus = (neutral, weg = 5) => maerkte([verlauf(HORDE, { 1: [10000, 100, 20, weg] }), verlauf(NEUTRAL, { 1: [neutral, 100, 20, 5] })], d).get(1).haus;
  assert.deepEqual([haus(12000), haus(13000), haus(9000, 0)], ["Horde", "Neutral", "Neutral"]);
});

test("kreaturenPlaetze: Zeit, Nachschub, Nachbarn, Absatz und seltene Funde", () => {
  const luft = [1, 1], markt = maerkte([verlauf(HORDE, { 1: [10000, 100, 20, 5], 3: [900000, 3, 3, 0] })], daten([]));
  const [p] = kreaturenPlaetze(daten([kreatur(10, "Sturm", { beute: [...luft, 3, 0.01] })]), markt);
  assert.ok(p.kills > 100 && p.kills < 250, `${p.kills} in der Stunde`);
  assert.equal(p.knapp, false);
  // Mehr als der eigene Absatz geht zum Händler.
  const l = p.posten.find((x) => x.item === 1);
  assert.equal(l.verkauft, 24);
  assert.ok(Math.abs(l.gold - (24 * 9999 * 0.95 + (l.stueck - 24) * 400)) < 1e-6);
  // Das Rezept für 90 Gold steht dabei, zählt aber nicht.
  assert.deepEqual(p.glueck.map((x) => x.item), [3]);
  assert.ok(Math.abs(p.summe - (l.gold + p.kills * 100)) < 1e-6);
  // Nur fünf Gegner, die alle 5 Minuten wiederkommen: 60 in der Stunde, mehr gibt es nicht.
  const [klein] = kreaturenPlaetze(daten([kreatur(10, "Sturm", { anzahl: 5, beute: luft })]), markt);
  assert.deepEqual([Math.round(klein.kills), klein.knapp], [60, true]);
  // Ein zweites Lager nebenan gehört dazu, wenn es zusammen mehr bringt; ein fernes nicht. Zu starke Gegner fallen weg.
  const zusammen = kreaturenPlaetze(daten([kreatur(10, "Sturm", { anzahl: 5, beute: luft }), kreatur(11, "Wind", { anzahl: 5, nord: 100, beute: luft }),
    kreatur(12, "Fern", { anzahl: 5, nord: 900, beute: luft }), kreatur(13, "Boss", { min: 62, max: 63, beute: luft })]), markt);
  assert.deepEqual(zusammen.map((x) => x.gruppe.map((k) => k.npc).sort()), [[10, 11], [12]]);
});

test("bergbau: Abbauten je Vorkommen, eine Runde je Zone, nur mit der nötigen Fertigkeit", () => {
  const erz = { name: "Thoriumvorkommen", fertigkeit: 250, min: 2, max: 4, kupfer: 0, beute: [4, 1.5] };
  assert.ok(abbauten(erz, 300) > 2 && abbauten(erz, 300) < 4);
  assert.ok(abbauten(erz, 300) >= abbauten(erz, 250));
  const adern = Array.from({ length: 8 }, (_, i) => [1, i < 5 ? "Osten" : "Süden", 80, 50, 1, 300 * Math.cos(i), 300 * Math.sin(i), 1, [0, 100]]);
  const d = daten([], { erzarten: ["t"], erze: { t: erz }, adern: [...adern, [2, "Mitte", 50, 50, 1, 5000, 5000, 1, [0, 100]]] });
  const markt = maerkte([verlauf(HORDE, { 4: [2000, 900, 40, 100] })], d);
  const plaetze = bergbauPlaetze(d, markt);
  assert.deepEqual(plaetze.map((p) => p.zone), [1], "ein einzelnes Vorkommen ist keine Runde");
  assert.ok(plaetze[0].minuten >= 5 && plaetze[0].minuten <= 15, "nicht schneller, als die Vorkommen wiederkommen");
  assert.equal(plaetze[0].lage, "Osten");
  assert.ok(plaetze[0].punkte.length > 3 && plaetze[0].punkte.every((p) => p.join() === "80,50"), "die Stationen der Runde");
  assert.deepEqual(bergbauPlaetze(d, markt, { ...FARM, bergbau: 200 }), []);
  assert.deepEqual(bergbauPlaetze(d, markt, { ...FARM, bergbau: 0 }), []);
});

test("farmKandidaten: Auswahl, Orte, Hinweis und Namen", () => {
  const d = daten([
    kreatur(10, "Sturm", { beute: [1, 0.2] }), kreatur(20, "Bö", { zone: 2, lage: "Süden", beute: [1, 0.15] }), kreatur(30, "Hauch", { zone: 2, lage: "Osten", nord: 2000, beute: [1, 0.1] }),
    kreatur(31, "Hauch zwei", { zone: 2, lage: "Osten", nord: 4000, beute: [1, 0.1] }), kreatur(40, "Furbolg", { nord: 9000, beute: [12431, 0.3] }), kreatur(50, "Skorpid", { nord: -9000, beute: [5, 0.5] }),
  ]);
  const v = verlauf(HORDE, { 1: [10000, 500, 20, 50], 5: [10000, 500, 20, 50], 12431: [8000, 500, 20, 50] });
  const { kandidaten, plaetze, gegenstaende } = farmKandidaten([v], d, {}, new Map([[12431, "E'ko der Winterfelle"]]));
  assert.deepEqual([plaetze, gegenstaende], [6, 3]);
  // Das Blut bringt im Auktionshaus kaum mehr als beim Händler: kein Kandidat, obwohl es sich gut verkauft.
  assert.deepEqual(kandidaten.map((k) => k.id).sort(), ["farm-1-1", "farm-1-12431"]);
  const luft = kandidaten.find((k) => k.item === 1), eko = kandidaten.find((k) => k.item === 12431);
  // Zuerst andere Zonen, dann eine andere Ecke, nie zweimal dieselbe Ecke.
  assert.deepEqual(luft.plaetze.map((p) => `${p.zone} ${p.lage}`), ["Winterquell Norden", "Azshara Süden", "Azshara Osten"]);
  assert.equal(luft.plaetze[0].kreaturen[0].name, "Sturm");
  assert.equal(luft.hinweis, undefined);
  assert.equal(eko.name, "E'ko der Winterfelle");
  assert.match(eko.hinweis, /nur, wenn man den Behälter von Mau'ari/);
  assert.deepEqual(kandidaten.map((k) => k.platz), [1, 2]);
  // Koordinaten, und wie lange es dauert, bis der eigene Absatz (240 am Tag) beisammen ist.
  const [p] = luft.plaetze;
  assert.deepEqual([p.x, p.y], [50, 10]);
  assert.ok(Math.abs(p.stunden - 240 / p.jeStunde) < 0.1, `${p.stunden} Stunden`);
  // Ohne Preise gibt es nichts vorzuschlagen.
  assert.deepEqual(farmKandidaten([], d).kandidaten, []);
});

test("farmKandidaten: Beute mit Bedingung zählt als Beifang nicht mit, steht aber mit Hinweis dabei", () => {
  const v = verlauf(HORDE, { 1: [10000, 500, 20, 50], 12431: [8000, 500, 20, 50] });
  const mit = farmKandidaten([v], daten([kreatur(10, "Furbolg", { beute: [1, 0.2, 12431, 0.3] })])).kandidaten;
  const ohne = farmKandidaten([v], daten([kreatur(10, "Furbolg", { beute: [1, 0.2] })])).kandidaten;
  const luft = mit.find((k) => k.item === 1).plaetze[0], eko = mit.find((k) => k.item === 12431).plaetze[0];
  assert.equal(luft.gesamt, ohne[0].plaetze[0].gesamt, "das E'ko ist nicht mitgerechnet");
  assert.deepEqual(luft.dazu, []);
  assert.deepEqual(luft.bedingt.map((x) => x.item), [12431]);
  assert.match(luft.bedingt[0].hinweis, /Mau'ari/);
  // Wer das E'ko selbst farmt, hat den Behälter: Da zählt es.
  assert.ok(Math.abs(eko.gesamt - (luft.gesamt + eko.gold)) <= 1);
  assert.deepEqual([eko.bedingt, eko.dazu.map((x) => x.item)], [[], [1]]);
  const klein = farmFuerClaude(mit.find((k) => k.item === 1)).plaetze[0];
  assert.match(klein.nurMitBedingung[0].bedingung, /Mau'ari/);
  assert.deepEqual([klein.karte, klein.stundenBisAbsatz], ["50, 10", luft.stunden]);
});

test("farmKandidaten: der dritte Gegenstand vom selben Platz kommt hinten dran, solange Platz ist", () => {
  const d = daten([kreatur(10, "Sturm", { beute: [1, 0.3, 2, 0.3, 4, 0.3] }), kreatur(20, "Bö", { zone: 2, beute: [5, 0.2] })]);
  const v = verlauf(HORDE, { 1: [10000, 500, 20, 50], 2: [9500, 500, 20, 50], 4: [9000, 500, 20, 50], 5: [20000, 500, 20, 50] });
  assert.deepEqual(farmKandidaten([v], d).kandidaten.map((k) => k.item), [1, 2, 5, 4]);
  assert.deepEqual(farmKandidaten([v], d, { maxKandidaten: 3 }).kandidaten.map((k) => k.item), [1, 2, 5]);
});

test("Claude zum Farmen: Daten in Gold, geprüfte Antwort, Ort nur aus der Liste", async () => {
  const d = daten([kreatur(10, "Sturm", { beute: [1, 0.2] }), kreatur(20, "Bö", { zone: 2, beute: [1, 0.15] }), kreatur(40, "Furbolg", { nord: 9000, beute: [12431, 0.3] })]);
  const { kandidaten } = farmKandidaten([verlauf(HORDE, { 1: [10000, 500, 20, 50], 12431: [8000, 500, 20, 50] })], d);
  const klein = farmFuerClaude(kandidaten.find((k) => k.item === 1));
  assert.deepEqual([klein.preis_g, klein.plaetze[0].nr, klein.plaetze[1].zone, klein.plaetze[0].gegner], [1, 1, "Azshara", ["Sturm (50)"]]);
  const calls = [], antwort = (liste) => ({ model: "claude-sonnet-5-5", stop_reason: "end_turn", usage: { input_tokens: 1000, output_tokens: 500 },
    content: [{ type: "text", text: JSON.stringify({ zusammenfassung: "Luft.", bewertungen: liste }) }] });
  const b = (id, x = {}) => ({ id, urteil: "stark", rang: 1, ort: 2, einschaetzung: "Gut.", tipp: "t".repeat(900), risiko: "Voll.", ...x });
  const client = { messages: { countTokens: async () => ({ input_tokens: 1000 }) }, beta: { messages: { stream: (p) => ({ finalMessage: async () => {
    calls.push(p);
    return antwort([b("farm-1-1"), b("farm-1-12431", { ort: 7, rang: 2 }), b("farm-1-999")]);
  } }) } } };
  const r = await bewerten({ client, aufgabe: FARM_AUFGABE, kandidaten, kontext: { charakter: "Test" }, namen: new Map() });
  assert.equal(r.status, "ok", r.grund);
  assert.match(calls[0].system, /ohne Instanz/);
  assert.deepEqual(calls[0].output_config.format.schema.properties.bewertungen.items.properties.urteil.enum, URTEILE);
  assert.match(calls[0].messages[0].content, /Mau'ari/, "der Hinweis geht mit");
  assert.deepEqual(r.ergebnis.bewertungen.map((x) => [x.id, x.ort]), [["farm-1-1", 1], ["farm-1-12431", 0]], "unbekannte ids fallen weg, ein erfundener Ort wird der beste");
  assert.ok(r.ergebnis.bewertungen[0].tipp.length <= 301);
});

test("korrekturen: nachgeprüfte Dropraten gehen vor, und jeder Platz sagt, wie sicher seine ist", () => {
  const k = (beute) => ({ stand: "2027-01-01", quellen: { gezaehlt: "selbst", zaehlung: "zwei Zählungen", strittig: "uneins" }, beute });
  const roh = () => [kreatur(10, "Sturm", { beute: [1, 0.8] }), kreatur(20, "Bö", { zone: 2, beute: [1, 0.2, 2, 0.5] }), kreatur(30, "Hauch", { zone: 3, beute: [1, 0.2] }),
    kreatur(40, "Wind", { zone: 2, lage: "Süden", nord: 5000, beute: [1, 0.15] })];
  const d = daten(roh(), {}, k([[10, 1, 0.05, "gezaehlt"], [20, 1, null, "zaehlung"], [30, 1, 0.1, "strittig"]]));
  assert.deepEqual(d.kreaturen.map((c) => c.beute[0][1]), [0.05, 0.2, 0.1, 0.15], "null lässt den Wert der Fundorte stehen");
  assert.deepEqual(d.stand.geprueft, { am: "2027-01-01", paare: 3, geaendert: 2, gezaehlt: 1, strittig: 1 });
  assert.equal(daten(roh()).stand.geprueft, undefined);
  const v = verlauf(HORDE, { 1: [10000, 500, 20, 50] });
  const luft = farmKandidaten([v], d, { maxPlaetze: 4 }).kandidaten.find((c) => c.item === 1);
  assert.deepEqual(luft.plaetze.map((p) => [p.kreaturen[0].name, p.geprueft]), [["Bö", "quelle"], ["Hauch", "strittig"], ["Sturm", "gezaehlt"], ["Wind", null]]);
  // Ein Lager aus zwei Arten: Es zählt, woher vier Fünftel der Stücke kommen; reicht es für die bessere Stufe nicht, gilt die nächste.
  const lager = (a, b, liste, rate = [0.3, 0.3]) => {
    const [p] = farmKandidaten([v], daten([kreatur(10, "Sturm", { anzahl: a, zurueck: 600, beute: [1, rate[0]] }), kreatur(11, "Wind", { anzahl: b, zurueck: 600, nord: 100, beute: [1, rate[1]] })], {}, k(liste))).kandidaten[0].plaetze;
    assert.equal(p.kreaturen.length, 2);
    return p.geprueft;
  };
  const gedeckt = [[10, 1, null, "zaehlung"]];
  assert.deepEqual([lager(10, 10, gedeckt), lager(15, 5, gedeckt), lager(17, 3, gedeckt)], [null, null, "quelle"], "die Hälfte, drei Viertel, 85 % der Stücke");
  assert.equal(lager(10, 10, [[10, 1, null, "gezaehlt"], [11, 1, null, "zaehlung"]]), "quelle");
  assert.equal(lager(10, 10, [[10, 1, null, "gezaehlt"], [11, 1, null, "strittig"]]), "strittig");
  assert.deepEqual([lager(15, 5, [[10, 1, null, "gezaehlt"], [11, 1, null, "strittig"]]), lager(17, 3, [[10, 1, null, "gezaehlt"], [11, 1, null, "strittig"]])], ["strittig", "gezaehlt"]);
  // Es zählen die Stücke, nicht die Kreaturen: Von zwei gleich großen Lagern gibt das mit 80 % fast alles, das mit 5 % fast nichts.
  assert.equal(lager(10, 10, [[10, 1, null, "gezaehlt"]], [0.8, 0.05]), "gezaehlt");
  assert.equal(lager(10, 10, [[10, 1, 0.05, "gezaehlt"]], [0.8, 0.8]), null, "nachgezählt fällt dort kaum etwas; der Platz lebt vom ungeprüften Nachbarn");
  assert.equal(lager(10, 10, [[10, 1, null, "zaehlung"], [11, 1, 0.05, "strittig"]], [0.8, 0.8]), "quelle");
  // Was nicht zu den Fundorten passt, ist ein Fehler und kein stilles Übergehen.
  for (const [zeile, fehler] of [[[10, 2, 0.1, "gezaehlt"], /Kreatur 10 lässt Gegenstand 2 in den Fundorten nicht fallen/], [[99, 1, 0.1, "gezaehlt"], /Kreatur 99/],
    [[10, 1, 0.1, "wowhead"], /Rate oder Quelle ungültig/], [[10, 1, 0, "gezaehlt"], /ungültig/], [[10, 1, 51, "gezaehlt"], /ungültig/],
    [[10, 1, "0.1", "gezaehlt"], /ungültig/], [[10, 1, true, "gezaehlt"], /ungültig/], [[10, 1, 0.1, "toString"], /ungültig/]]) {
    assert.throws(() => daten(roh(), {}, k([zeile])), fehler);
  }
  assert.throws(() => daten(roh(), {}, k([[10, 1, 0.1, "gezaehlt"], [10, 1, null, "strittig"]])), /steht doppelt/);
  // Claude und der Bericht bekommen es in Worten; ein Lauf von früher kennt das Feld nicht, dann steht nichts da.
  assert.deepEqual(farmFuerClaude(luft).plaetze.map((p) => p.droprate), ["geprüft", "strittig", "selbst gezählt", "ungeprüft"]);
  assert.match(FARM_AUFGABE.system, /droprate \(nur bei Gegnern\)/);
  assert.match(platzText(luft.plaetze[1]), /; Droprate strittig, kleinerer Wert gerechnet$/);
  assert.match(platzText(luft.plaetze[3]), /; Droprate ungeprüft \(Classic-Wert\)$/);
  const { geprueft: _, ...alt } = luft.plaetze[0];
  assert.equal("droprate" in farmFuerClaude({ ...luft, plaetze: [alt] }).plaetze[0], false);
  assert.doesNotMatch(platzText(alt), /Droprate/);
});

test("farmdaten/korrekturen.json: passt zu den Fundorten, die eigene Zählung steht drin", () => {
  const lies = (name) => readFileSync(new URL(`../farmdaten/${name}`, import.meta.url), "utf8");
  const k = JSON.parse(lies("korrekturen.json")), ohne = ladeDaten(JSON.parse(lies("farmdaten.json"))), d = farmDatei(); // farmDatei wirft, wenn ein Paar nicht passt
  assert.deepEqual(k.felder, ["npc", "item", "rate", "quelle"]);
  assert.match(k.stand, /^\d{4}-\d\d-\d\d$/);
  assert.deepEqual(Object.keys(k).sort(), ["beute", "felder", "quellen", "stand", "zaehlungen"]);
  assert.deepEqual(Object.keys(k.quellen).sort(), ["gezaehlt", "strittig", "zaehlung"]);
  // Jede eigene Zählung steht mit ihren Zahlen da (wie viele Gegner, wie viele Funde), und die Rate ist daraus gerechnet.
  const gezaehlt = k.beute.filter((z) => z[3] === "gezaehlt");
  assert.equal(gezaehlt.length, k.zaehlungen.reduce((s, z) => s + z.npcs.length, 0));
  for (const z of k.zaehlungen) {
    assert.ok(/^\d{4}-\d\d-\d\d$/.test(z.am) && z.ort && z.gegner >= 10 && z.funde >= 0 && z.minuten > 0, `Zählung ${z.ort}`);
    for (const npc of z.npcs) assert.equal(gezaehlt.find((x) => x[0] === npc && x[1] === z.item)?.[2], Number((Math.max(z.funde, 0.5) / z.gegner).toPrecision(2)), `${npc}`);
  }
  assert.ok(k.beute.every(([, , rate]) => rate === null || (rate > 0 && rate < 1)), "keine Rate über einem Stück je Kreatur");
  assert.ok(k.beute.length > 50);
  assert.deepEqual([d.stand.geprueft.am, d.stand.geprueft.paare], [k.stand, k.beute.length]);
  // Elementarluft bei den Wirbelwinden in Desolace: rund 80 % in den Fundorten, im Spiel gezählt 1 auf etwa 20.
  for (const npc of [11576, 11577, 11578]) {
    const rate = (daten) => daten.kreaturen.find((c) => c.npc === npc).beute.find(([id]) => id === 7069)[1];
    assert.ok(rate(ohne) > 0.75, `${npc} in den Fundorten`);
    assert.deepEqual([rate(d), d.kreaturen.find((c) => c.npc === npc).geprueft.get(7069)], [0.05, "gezaehlt"]);
  }
  // Nach Gegenstand und Kreatur sortiert, damit ein Diff lesbar bleibt.
  const ordnung = k.beute.map(([npc, item]) => item * 1e6 + npc);
  assert.deepEqual(ordnung, [...ordnung].sort((a, b) => a - b));
  assert.match(lies("README.md"), /korrekturen\.json/);
});

test("farmdaten/farmdaten.json: vollständig, stimmig, mit Quelle und Lizenz", () => {
  const d = farmDatei(), ids = farmGegenstaende(d);
  assert.ok(d.kreaturen.length > 1000 && d.adern.length > 1000 && ids.size > 300);
  for (const k of d.kreaturen) {
    assert.ok(d.zonen[k.zone] && (!k.grenzt || d.zonen[k.grenzt]), `Zone von ${k.name}`);
    assert.ok(k.min >= 1 && k.max >= k.min && k.anzahl >= 1 && k.zurueck > 0, k.name);
    assert.ok(k.beute.every(([id, n]) => ids.has(id) && n > 0), `Beute von ${k.name}`);
  }
  for (const a of d.adern) assert.ok(d.zonen[a.zone] && a.je.every(([name]) => d.erze[name]), "Vorkommen");
  assert.ok(Object.values(d.erze).every((e) => e.beute.every(([id]) => ids.has(id))));
  assert.equal(d.stand.lizenz, "GPL-3.0-or-later");
  assert.match(d.stand.commit, /^[0-9a-f]{40}$/);
  // Bekannte Orte aus dem Spiel, unabhängig vom Skript, das die Datei baut: Zone, Richtung, ungefähre Koordinaten.
  for (const [npc, zone, lage, x, y] of [
    [6519, "Un'Goro-Krater", "Norden", 48, 22], // Teerfürst, Teergruben
    [7440, "Winterquell", "Osten", 67, 36], // Winterfelle, Dorf
    [8763, "Azshara", null, 32, 81], // Nebelschwingenwüter
    [7369, "Gebirgspass der Totenwinde", "Mitte", 57, 63], // Oger der Totenwinde
    [6007, "Verwüstete Lande", null, null, null], // Schattenanbeter
  ]) {
    const k = d.kreaturen.find((c) => c.npc === npc);
    assert.equal(k && d.zonen[k.zone], zone, `Zone von ${npc}`);
    if (lage) assert.equal(k.lage, lage, k.name);
    if (x != null) assert.ok(Math.hypot(k.x - x, k.y - y) < 9, `${k.name} bei ${k.x}, ${k.y}`);
  }
  // Keine Städte, alles auf der Karte, und die Richtung passt zu den Koordinaten.
  assert.ok(!Object.values(d.zonen).some((z) => /Sturmwind|Orgrimmar|Eisenschmiede|Unterstadt|Darnassus|Donnerfels/.test(z)));
  for (const o of [...d.kreaturen, ...d.adern]) {
    assert.ok(o.x >= 0 && o.x <= 100 && o.y >= 0 && o.y <= 100);
    if (o.y < 33) assert.match(o.lage, /^Nord/);
    if (o.y > 67) assert.match(o.lage, /^Süd/);
    if (o.x < 33) assert.match(o.lage, /west/i);
    if (o.x > 67) assert.match(o.lage, /ost/i);
  }
  const lies = (name) => readFileSync(new URL(`../farmdaten/${name}`, import.meta.url), "utf8");
  assert.match(lies("LICENSE"), /GNU GENERAL PUBLIC LICENSE\s+Version 3/);
  assert.match(lies("README.md"), new RegExp(d.stand.commit));
  // Der Bergbau allein, nur zum Händlerpreis: grob das, was conUIs Goldguide für dieselben Zonen nennt (11 bis 12 Gold).
  const besteRunde = Math.max(...bergbauPlaetze(d, new Map()).map((p) => p.summe));
  assert.ok(besteRunde > 80000 && besteRunde < 160000, `${besteRunde} Kupfer je Stunde`);
});

test("Einstellungen: Stufe, Bergbau, Charakter, ausschalten", () => {
  assert.deepEqual([parseArgs([], {}).farm.stufe, parseArgs([], {}).farm.bergbau], [60, 300]);
  assert.match(parseArgs([], {}).farm.charakter, /Paladin Stufe 60/);
  const f = parseArgs([], { MUSTER_FARM_STUFE: "48", MUSTER_FARM_BERGBAU: "0", MUSTER_FARM_CHARAKTER: "Magier Stufe 48" }).farm;
  assert.deepEqual(f, { stufe: 48, bergbau: 0, charakter: "Magier Stufe 48" });
  assert.equal(parseArgs([], { MUSTER_FARM: "aus" }).farm, false);
  assert.equal(parseArgs(["--ohne-farmen"], {}).farm, false);
});
