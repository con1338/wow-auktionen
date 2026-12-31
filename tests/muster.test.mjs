// Tests für die Musterauswertung: der rechnende Teil (src/muster.js) an Beispieldaten mit eingebauten Mustern
// (tests/fixtures/make-muster.mjs) und der Claude-Teil (scripts/muster-claude.mjs) mit einem nachgebauten Client:
// Kostendeckel, Monatsbudget, Ablehnung, Prüfung der Antwort. Ohne Netz, ohne Schlüssel.
//   node --test tests/muster.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { Verlauf, kandidaten, marktTage, marktTrend, berlinZeit, median, uhrzeitKandidat, grenzeKandidat, wochentagKandidat, haeuserKandidat, tagesMenge, STANDARD } from "../src/muster.js";
import { bewerten, kostenAus, schlimmsterFall, passendeTokens, pruefeAntwort, SCHEMA, FALLBACK_BETA, MODELL, MAX_TOKENS } from "../scripts/muster-claude.mjs";
import { beispielScans, HORDE, NEUTRAL, START } from "./fixtures/make-muster.mjs";

const ITEMS = [1001, 1002, 1003, 1004, 1005];
function verlaeufe(optionen, extraItems = [], extraNeutral = []) {
  const vH = new Verlauf({ id: 2, ...HORDE }, [...ITEMS, ...extraItems]);
  const vN = new Verlauf({ id: 1, ...NEUTRAL }, [...ITEMS, ...extraNeutral]);
  for (const { house, scan } of beispielScans(optionen)) (house === HORDE ? vH : vN).add(scan);
  return [vH, vN];
}
const summe = (k) => k.nachFilter + Object.values(k.weg).reduce((s, n) => s + n, 0);
const nachId = (k) => new Map(k.kandidaten.map((c) => [c.id, c]));

test("berlinZeit: Berliner Tag, Wochentag und Stunde, auch über die Zeitumstellung", () => {
  assert.deepEqual(berlinZeit(START), { tag: 20759, wochentag: 0, stunde: 0 }); // Mo 2.11.2026, 0:37
  assert.equal(berlinZeit(START).tag, Date.UTC(2026, 10, 2) / 86400000);
  // 25.10.2026: um 3 Uhr Sommerzeit wird es 2 Uhr; 0:30 UTC ist 2:30 Sommerzeit, 1:30 UTC ist 2:30 Winterzeit.
  assert.deepEqual(berlinZeit(Date.UTC(2026, 9, 25, 0, 30) / 1000), { tag: 20751, wochentag: 6, stunde: 2 });
  assert.deepEqual(berlinZeit(Date.UTC(2026, 9, 25, 1, 30) / 1000), { tag: 20751, wochentag: 6, stunde: 2 });
  assert.deepEqual(berlinZeit(Date.UTC(2026, 9, 24, 22, 30) / 1000), { tag: 20751, wochentag: 6, stunde: 0 });
  assert.equal(median([3, NaN, 1, 2]), 2);
  assert.ok(Number.isNaN(median([NaN])));
});

test("Verlauf: Scans in der Reihenfolge, doppelte und ältere zählen nicht, alter flow zählt nicht", () => {
  const v = new Verlauf({ id: 2, ...HORDE }, [1001]);
  const scan = (at, extra = {}) => ({ at, items: [[1001, "x", 1, 500, 10, 2], [9999, "y", 1, 7, 1, 1]], ...extra });
  assert.equal(v.add(scan(START)), true);
  assert.equal(v.add(scan(START)), false);
  assert.equal(v.add(scan(START - 3600)), false);
  assert.equal(v.add({ at: "jetzt", items: [] }), false);
  assert.equal(v.add(scan(START + 3600, { flow: { since: START, items: [[1001, 4, 1]] } })), true);
  assert.equal(v.add(scan(START + 4 * 3600, { flow: { since: START + 3600, items: [[1001, 9, 9]] } })), true); // 3 h alt
  assert.equal(v.add({ at: START + 5 * 3600, items: [[1001, "x", 1, 0, 0, 0]], flow: { since: START + 4 * 3600, items: [] } }), true);
  const r = v.reihen.get(1001);
  assert.equal(v.scans, 4);
  assert.deepEqual(r.low.slice(0, 3), [500, 500, 500]);
  assert.ok(Number.isNaN(r.low[3])); // Preis 0 ist kein Preis
  assert.deepEqual(r.weg.slice(1), [4, NaN, 0]);
  assert.ok(Number.isNaN(r.weg[0]));
  assert.equal(v.reihen.has(9999), false);
});

test("kandidaten: findet die eingebauten Muster mit gewinnendem Walk-forward-Backtest", () => {
  const k = kandidaten(verlaeufe());
  const c = nachId(k);
  const wt = c.get("wochentag-2-1001");
  assert.ok(wt, "Wochentag fehlt: " + [...c.keys()]);
  assert.ok(["Mo", "Di"].includes(wt.regel.kauf), wt.regel.kauf);
  assert.equal(wt.regel.verkauf, "Sa");
  assert.ok(wt.effekt > 0.25 && wt.effekt < 0.4, String(wt.effekt));
  assert.equal(wt.profil.length, 7);
  const uz = c.get("uhrzeit-2-1002");
  assert.deepEqual(uz.regel, { kaufStunde: 4, kaufBis: 8, verkaufStunde: 18, verkaufBis: 22 });
  const hs = c.get("haeuser-1-1003-Horde");
  assert.deepEqual(hs.regel, { kaufHaus: "Neutral", verkaufHaus: "Horde" });
  assert.equal(hs.traegt, 1);
  assert.ok(hs.liquiditaetVerkauf.stueck > 0);
  // Preisgrenze: ein billiger Tag in vieren, lange genug für jemanden, der einmal am Tag hereinschaut.
  const gr = c.get("grenze-2-1004");
  assert.ok(gr, "Preisgrenze fehlt: " + [...c.keys()]);
  assert.equal(gr.preise.kaufenBis, 24000);
  assert.ok(gr.preise.verkaufen > 39000 && gr.preise.verkaufen < 41000, String(gr.preise.verkaufen));
  // Mindestpreis beim Verkauf: nach 5 % Gebühr bleiben 10 %.
  assert.ok((gr.regel.verkaufAb - 1) * 0.95 >= gr.preise.kaufenBis * 1.1 && (gr.regel.verkaufAb - 3) * 0.95 < gr.preise.kaufenBis * 1.1);
  assert.ok(gr.erreicht.tage >= 3 && gr.erreicht.tage <= 4 && gr.erreicht.von === 14, JSON.stringify(gr.erreicht));
  assert.equal(gr.erreicht.stunden, 20);
  // Wann das war: vom ersten bis zum letzten Scan, mit dem tiefsten Preis (Tag 31 ab 0:37, 20 Scans).
  assert.equal(gr.erreicht.zuletzt.length, gr.erreicht.tage);
  assert.deepEqual(gr.erreicht.zuletzt.at(-1), [START + 31 * 86400, START + 31 * 86400 + 19 * 3600, 24000]);
  assert.ok(gr.haltenTage >= 0.9 && gr.haltenTage < 4, String(gr.haltenTage));
  // Wann Käufer zugreifen, steht beim Kandidaten (kein eigenes Muster mehr); gleichmäßiger Absatz sagt nichts.
  assert.deepEqual([wt.kaeufer.vonStunde, wt.kaeufer.bisStunde], [18, 22]);
  assert.equal(uz.kaeufer, null);
  assert.ok(k.kandidaten.every((x) => ["haeuser", "grenze", "wochentag", "uhrzeit"].includes(x.art)));
  for (const x of [wt, uz, hs, gr]) {
    assert.equal(x.backtest.methode, "walk-forward");
    assert.ok(x.backtest.handel >= 3, `${x.id}: ${x.backtest.handel} Käufe`);
    assert.ok(x.backtest.quote >= 0.9, `${x.id}: ${x.backtest.quote}`);
    assert.ok(x.backtest.schnittGewinn > 0 && x.gewinn > 0, x.id);
    // Zum höchsten Kaufpreis bleiben beim erwarteten Verkauf noch 10 %.
    assert.ok(x.preise.kaufen <= x.preise.kaufenBis && x.preise.kaufenBis < x.preise.verkaufen, x.id);
    assert.ok((x.preise.verkaufen - 1) * 0.95 >= x.preise.kaufenBis * 1.1 - 1, x.id);
    assert.equal(x.menge, tagesMenge(x));
  }
  // Zuletzt: nur Käufe der letzten 7 Tage.
  assert.ok(uz.backtest.zuletzt.handel >= 5 && uz.backtest.zuletzt.handel <= 7);
  // Der Gewinn ist nach Gebühr: Häuser 2 g → 3 g bei 5 % (30000 − 1) · 0,95 − 20000 ≈ 8500 Kupfer.
  assert.ok(Math.abs(hs.backtest.schnittGewinn - 8500) < 400, String(hs.backtest.schnittGewinn));
  // Kein Kandidat aus dem Rauschen, keiner für die falsche Richtung (Horde → neutral, 15 % Gebühr).
  assert.equal([...c.keys()].filter((id) => id.endsWith("-1005")).length, 0, [...c.keys()].join(" "));
  assert.equal(c.has("haeuser-2-1003-Neutral"), false);
  // Ränge und ids
  assert.deepEqual(k.kandidaten.map((x) => x.platz), k.kandidaten.map((_, i) => i + 1));
  assert.ok(k.kandidaten.every((x, i) => i === 0 || k.kandidaten[i - 1].wert >= x.wert));
  assert.ok(k.weg.zuWenigEffekt > 0);
  assert.equal(k.gefunden, summe(k));
});

// Drei Spannen wie 1003 (neutral 2 g kaufen, bei der Horde 3 g verkaufen), nur das Verkaufshaus ist verschieden tief:
//   1007 tief:   bei der Horde 25 Angebote, 2 Stück weg je Stunde
//   1008 dünn:   bei der Horde 6 Angebote, 1 Stück weg je Stunde; dafür im neutralen Haus mehr Angebote und Absatz als 1007,
//                so dass es nach dem Kaufhaus allein (wie bisher) vor 1007 stünde
//   1009 einzeln: bei der Horde 2 Angebote, nichts weg (mit flow: 1 Stück weg je Stunde, siehe unten)
function spannen(wegEinzeln = 0) {
  return ({ wackeln }) => ({
    neutral: [[1007, "Tiefleder", 1, wackeln(20000, 0.02), 80, 20], [1008, "Dünnleder", 1, wackeln(20000, 0.02), 200, 40],
      [1009, "Einzelleder", 1, wackeln(20000, 0.02), 80, 20]],
    horde: [[1007, "Tiefleder", 1, wackeln(30000, 0.02), 100, 25], [1008, "Dünnleder", 1, wackeln(30000, 0.02), 9, 6],
      [1009, "Einzelleder", 1, wackeln(30000, 0.02), 2, 2]],
    flussN: [[1007, 2, 2], [1008, 4, 4], [1009, 2, 2]],
    flussH: [[1007, 2, 2], [1008, 1, 1], [1009, wegEinzeln, wegEinzeln]],
  });
}
const SPANNEN = [1007, 1008, 1009];

test("kandidaten: eine Spanne zählt nach der dünneren Seite; ein Verkaufshaus mit 1–2 Angeboten fällt weg", () => {
  for (const mitFluss of [true, false]) {
    const k = kandidaten(verlaeufe({ mitFluss, extra: spannen() }, SPANNEN, SPANNEN));
    const c = nachId(k);
    const tief = c.get("haeuser-1-1007-Horde"), duenn = c.get("haeuser-1-1008-Horde");
    assert.ok(tief && duenn, `mitFluss ${mitFluss}: ${[...c.keys()].join(" ")}`);
    // Gleich große Spanne, gleicher Backtest (bis aufs Wackeln) …
    assert.ok(Math.abs(tief.effekt - duenn.effekt) < 0.05, `${tief.effekt} / ${duenn.effekt}`);
    assert.equal(duenn.backtest.handel, tief.backtest.handel);
    // … nach dem Kaufhaus allein stünde die dünne vorn …
    assert.ok(duenn.liquiditaet.angebote > tief.liquiditaet.angebote);
    // … nach der dünneren Seite steht sie dahinter.
    assert.ok(duenn.wert * 2 < tief.wert, `mitFluss ${mitFluss}: dünn ${duenn.wert}, tief ${tief.wert}`);
    assert.ok(duenn.platz > tief.platz);
    // 2 Angebote im Verkaufshaus ohne Absatz: weg, und gezählt.
    assert.equal(c.has("haeuser-1-1009-Horde"), false);
    assert.ok(k.weg.duennerMarkt >= 1);
    assert.equal(k.gefunden, summe(k));
  }
  // Zeigt flow dort mindestens 5 Stück weg je Tag, bleibt sie trotz 2 Angeboten (sie werden schnell gekauft), mit
  // dem Absatz als Menge.
  const k = kandidaten(verlaeufe({ extra: spannen(1) }, SPANNEN, SPANNEN));
  const einzeln = nachId(k).get("haeuser-1-1009-Horde");
  assert.ok(einzeln, [...nachId(k).keys()].join(" "));
  assert.equal(einzeln.liquiditaetVerkauf.wegProTag, 24);
  // Die Schwelle lässt sich setzen.
  assert.equal(nachId(kandidaten(verlaeufe({ extra: spannen() }, SPANNEN, SPANNEN), { minUmsatz: 25 })).has("haeuser-1-1008-Horde"), false);
});

test("kandidaten: ein Muster, das kippt, endet als Verlust im Backtest und fällt weg", () => {
  // 1006: die ersten 20 Tage früh billig und abends teuer, danach genau umgekehrt.
  const zusatz = ({ tag, stunde, wackeln }) => {
    const frueh = stunde >= 4 && stunde < 8, abends = stunde >= 18 && stunde < 22;
    const [billig, teuer] = tag < 20 ? [frueh, abends] : [abends, frueh];
    const f = billig ? 0.85 : teuer ? 1.2 : 1;
    return [[1006, "Kippstein", 1, wackeln(20000 * f, 0.01), 300, 40]];
  };
  const [vH, vN] = verlaeufe({ zusatz }, [1006]);
  // Walk-forward handelt nach der Regel der ersten Wochen weiter und verliert nach dem Kippen; ein Rückblick auf
  // alle Tage hätte nur noch eine flache Kurve gesehen.
  const roh = uhrzeitKandidat(vH, vH.reihen.get(1006), 0.05);
  assert.ok(roh.backtest.handel >= 20);
  assert.ok(roh.backtest.quote < 0.8, JSON.stringify(roh.backtest));
  assert.ok(roh.backtest.zuletzt.schnittRendite < 0, "in den letzten 7 Tagen verliert die alte Regel");
  const k = kandidaten([vH, vN]);
  assert.equal(k.kandidaten.some((x) => x.id === "uhrzeit-2-1006"), false);
  assert.ok(k.weg.zuletztVerlust + k.weg.verlustImBacktest + k.weg.zuWenigEffekt > 0);
});

test("grenze: Angebote, die nach einer Stunde weg sind, und ein Preissturz sind keine Gelegenheit", () => {
  // 1010: alle 2 Tage ein einziger Scan zum halben Preis (ein billiger Stapel, sofort gekauft), sonst 4 g.
  // 1011: ab Tag 20 fällt der Preis jeden Tag um 4 %; wer an der Grenze kauft, verliert.
  const zusatz = ({ h, tag, wackeln }) => [
    [1010, "Blitzstein", 1, wackeln(h % 48 === 17 ? 20000 : 40000, 0.005), 120, 25],
    [1011, "Sturzstein", 1, wackeln(40000 * (tag < 20 ? 1 : 0.96 ** (tag - 19)), 0.005), 120, 25]];
  const [vH, vN] = verlaeufe({ zusatz }, [1010, 1011]);
  const blitz = grenzeKandidat(vH, vH.reihen.get(1010), 0.05);
  assert.ok(blitz.preise.kaufenBis > 38000, "die Grenze folgt nicht den einzelnen Billigangeboten: " + blitz.preise.kaufenBis);
  const sturz = grenzeKandidat(vH, vH.reihen.get(1011), 0.05);
  assert.ok(sturz.backtest.schnittGewinn < 0, JSON.stringify(sturz.backtest));
  const ids = [...nachId(kandidaten([vH, vN])).keys()];
  assert.equal(ids.some((id) => id.endsWith("-1010") || id.endsWith("-1011")), false, ids.join(" "));
});

// Ein Haus mit einem einzigen Gegenstand (id 1): preis({ h, tag, stunde, wochentag }) in Kupfer oder null, stündlich ab START.
function einHaus(preis, tage = 35, house = { id: 2, ...HORDE }, start = START) {
  const v = new Verlauf(house, [1]), erster = berlinZeit(start).tag;
  for (let h = 0; h < tage * 24; h++) {
    const at = start + h * 3600, z = berlinZeit(at), p = preis({ h, tag: z.tag - erster, stunde: z.stunde, wochentag: z.wochentag });
    if (p !== undefined) v.add({ at, items: p === null ? [] : [[1, "x", 1, p, 200, 30]], flow: { since: at - 3600, items: [[1, 4, 4]] } });
  }
  return v;
}
const MIT = { ...STANDARD, mitKaeufen: true };
const grenze = (v, o = MIT) => grenzeKandidat(v, v.reihen.get(1), 0.05, o);

test("Backtest: keine Art schaut in die Zukunft", () => {
  // Preise ab einem Zeitpunkt mitten am Tag durch etwas völlig anderes ersetzen: An den Käufen davor darf sich nichts ändern.
  let a = 12345;
  const r = () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), a | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const start = Date.UTC(2026, 9, 1, 22, 37) / 1000; // über die Zeitumstellung am 25.10.
  const o = { ...MIT, minEffekt: 0.02 }, gezaehlt = { grenze: 0, uhrzeit: 0, wochentag: 0, haeuser: 0 };
  for (let lauf = 0; lauf < 8; lauf++) {
    const jeStunde = Array.from({ length: 24 }, () => 0.8 + r() * 0.4), jeTag = Array.from({ length: 7 }, () => 0.85 + r() * 0.3), schnitt = 38 + lauf;
    const welt = (faktor) => Array.from({ length: 60 * 24 }, () => ({ luecke: r() < 0.05, x: faktor * (0.95 + r() * 0.1) * (r() < 0.08 ? 0.6 : 1), fremd: Math.round(5000 + r() * 90000) }));
    const bau = (w, house, gestoert) => einHaus(({ h, tag, stunde, wochentag }) => (w[h].luecke ? undefined
      : gestoert && (tag > schnitt || (tag === schnitt && stunde >= 14)) ? w[h].fremd : Math.round(30000 * w[h].x * jeStunde[stunde] * jeTag[wochentag])), 60, house, start);
    const wH = welt(1.4), wN = welt(1), erster = berlinZeit(start).tag;
    const kaeufe = (gestoert) => {
      const h = bau(wH, { id: 2, ...HORDE }, gestoert), n = bau(wN, { id: 1, ...NEUTRAL }, gestoert), rH = h.reihen.get(1);
      return { grenze: grenzeKandidat(h, rH, 0.05, o), uhrzeit: uhrzeitKandidat(h, rH, 0.05, o), wochentag: wochentagKandidat(h, rH, 0.05, o), haeuser: haeuserKandidat(n, n.reihen.get(1), h, rH, 0.05, o) };
    };
    const echt = kaeufe(false), falsch = kaeufe(true);
    // Fertig vor dem Schnitt, auch mit dem Verkauf: uhrzeit bis zum Tag danach, haeuser einen Tag, wochentag bis zu 7 Tage.
    // Bei grenze steht jeder Kauf und Verkauf mit seiner Stunde da.
    const um = start + (() => { for (let h = 0; ; h++) { const z = berlinZeit(start + h * 3600); if (z.tag - erster === schnitt && z.stunde === 14) return h * 3600; } })();
    for (const [art, vorlauf] of Object.entries({ grenze: 0, uhrzeit: 1, haeuser: 1, wochentag: 7 })) {
      const vorher = (k) => k.backtest.kaeufe.filter((t) => (art === "grenze" ? t.von < um : t.tag - erster < schnitt - vorlauf))
        .map((t) => (art === "grenze" ? [t.von, t.preis, t.bis < um ? t.gewinn : "offen"] : [t.tag, t.preis, t.gewinn])).sort((x, y) => x[0] - y[0] || x[1] - y[1]);
      assert.deepEqual(vorher(falsch[art]), vorher(echt[art]), art);
      gezaehlt[art] += vorher(echt[art]).length;
    }
  }
  for (const [art, n] of Object.entries(gezaehlt)) assert.ok(n >= 15, `${art}: nur ${n} Käufe geprüft`);
});

test("grenze: die Grenze eines Tages kommt nur aus den Tagen davor, nicht vom selben Tag", () => {
  // Jeder 8. Scan 40000, sonst 50000: Grenze 40000, gekauft wird nie (zwei Scans nacheinander sind nie so billig). An Tag 20
  // bis 3 Uhr 39000, danach 10000. Wer den ganzen Tag schon kennte, hätte morgens die Grenze 10000 und kaufte nicht.
  const k = grenze(einHaus(({ h, tag, stunde }) => (tag === 20 ? (stunde < 3 ? 39000 : 10000) : h % 8 ? 50000 : 40000)));
  assert.ok(k.backtest.kaeufe.some((t) => t.preis === 39000), JSON.stringify(k.backtest.kaeufe));
});

test("grenze: verkauft wird nach der Regel, die auf der Seite steht", () => {
  // Jeden 4. Tag 20 Stunden lang 24000, sonst abwechselnd 40000 und 50000: gerechnet wird mit dem niedrigeren zweier Scans.
  const zickzack = grenze(einHaus(({ h, tag, stunde }) => (tag % 4 === 3 && stunde < 20 ? 24000 : h % 2 ? 50000 : 40000)));
  assert.ok(zickzack.backtest.kaeufe.length > 30);
  for (const t of zickzack.backtest.kaeufe) assert.deepEqual([t.preis, Math.round(t.gewinn)], [24000, Math.round(39999 * 0.95 - 24000)]);
  // Der Preis fällt an Tag 12 für immer auf 75 %: Nach 7 Tagen wird zum Preis des Tages verkauft, mit Verlust.
  const stufe = grenze(einHaus(({ tag }) => (tag < 12 ? 40000 : 30000), 30));
  assert.ok(stufe.haltenTage > 6 && stufe.haltenTage < 8, String(stufe.haltenTage));
  assert.ok(stufe.backtest.kaeufe.every((t) => t.gewinn < 0));
  // Fällt er erst 4 Tage vor Schluss, sind die Käufe am Ende noch offen und zählen mit dem letzten Preis.
  const ende = grenze(einHaus(({ tag }) => (tag < 26 ? 40000 : 30000), 30));
  assert.ok(ende.backtest.kaeufe.length > 0 && ende.backtest.schnittGewinn < 0, JSON.stringify(ende.backtest.schnittGewinn));
  // Jede Nacht 5 Stunden billig: Die Besuche wandern durch den Tag, also trifft schon der nächste den Tagespreis.
  const nachts = grenze(einHaus(({ stunde }) => (stunde >= 1 && stunde < 6 ? 24000 : 40000)));
  assert.ok(nachts.backtest.kaeufe.length > 30 && nachts.haltenTage < 5.5, String(nachts.haltenTage));
});

test("grenze: „so billig“ heißt so billig wie die Grenze von heute, auch wenn der Markt fällt", () => {
  const v = einHaus(({ h, tag, stunde }) => Math.round(400000 * 0.99 ** (h / 24) * (tag % 4 === 1 && stunde < 20 ? 0.6 : 1)));
  const k = grenze(v), low = v.reihen.get(1).low, tage = new Set();
  low.forEach((x, i) => { if (i && v.tag[i] > v.tag.at(-1) - 14 && Math.max(x, low[i - 1]) <= k.preise.kaufenBis) tage.add(v.tag[i]); });
  assert.ok(tage.size > 0 && tage.size < 4, String(tage.size));
  assert.equal(k.erreicht.tage, tage.size);
  assert.ok(k.erreicht.zuletzt.every(([, , tief]) => tief <= k.preise.kaufenBis), JSON.stringify(k.erreicht));
});

test("uhrzeit: ein Verkaufsfenster nach Mitternacht gehört zum nächsten Tag", () => {
  // 18–22 Uhr billig, 2–6 Uhr teuer, dazu jeden Tag 1 % mehr: Der Verkauf hat den Preis des nächsten Morgens.
  const preis = (tag, f) => Math.round(20000 * 1.01 ** tag * f);
  const v = einHaus(({ tag, stunde }) => preis(tag, stunde >= 18 && stunde < 22 ? 0.8 : stunde >= 2 && stunde < 6 ? 1.2 : 1)), erster = v.tag[0];
  const k = uhrzeitKandidat(v, v.reihen.get(1), 0.05, MIT);
  assert.deepEqual([k.regel.kaufStunde, k.regel.verkaufStunde], [18, 2]);
  assert.ok(k.backtest.kaeufe.length > 20);
  for (const t of k.backtest.kaeufe) assert.ok(Math.abs(t.gewinn - ((preis(t.tag - erster + 1, 1.2) - 1) * 0.95 - preis(t.tag - erster, 0.8))) < 1e-6, JSON.stringify(t));
});

test("kandidaten: zuletzt Verlust, zu niedrige Quote und verschwundene Gegenstände fallen weg", () => {
  // 29 Tage früh billig und abends teuer, in den letzten 6 umgekehrt: im Ganzen noch im Plus, zuletzt nicht mehr.
  const kippt = einHaus(({ tag, stunde }) => {
    const frueh = stunde >= 4 && stunde < 8, abends = stunde >= 18 && stunde < 22, [billig, teuer] = tag < 29 ? [frueh, abends] : [abends, frueh];
    return Math.round(20000 * (billig ? 0.8 : teuer ? 1.25 : 1));
  });
  const roh = uhrzeitKandidat(kippt, kippt.reihen.get(1), 0.05);
  assert.ok(roh.effekt >= 0.1 && roh.backtest.schnittGewinn > 0 && roh.backtest.quote >= 0.6 && roh.backtest.zuletzt.schnittRendite < 0, JSON.stringify(roh.backtest));
  const k = kandidaten([kippt]);
  assert.equal(k.weg.zuletztVerlust, 1);
  assert.equal(k.kandidaten.some((x) => x.art === "uhrzeit"), false);
  const streng = kandidaten(verlaeufe(), { minQuote: 1.01 });
  assert.equal(streng.kandidaten.length, 0);
  assert.ok(streng.weg.verlustImBacktest >= 4);
  // Im neutralen Haus seit 10 Tagen nicht mehr im Angebot: keine Spanne mit einem „üblichen“ Preis von damals.
  const horde = einHaus(() => 30000), paar = (bis) => kandidaten([horde, einHaus(({ tag }) => (tag < bis ? 20000 : null), 35, { id: 1, ...NEUTRAL })]);
  assert.ok(nachId(paar(35)).has("haeuser-1-1-Horde"));
  assert.equal(nachId(paar(25)).size, 0);
});

test("kandidaten: ohne flow bleiben die Preis-Muster; wenige Tage: kein Wochentag", () => {
  const ohne = nachId(kandidaten(verlaeufe({ mitFluss: false })));
  assert.ok(ohne.has("uhrzeit-2-1002") && ohne.has("haeuser-1-1003-Horde"));
  assert.equal(ohne.get("uhrzeit-2-1002").liquiditaet.wegProTag, null);
  assert.equal(ohne.get("uhrzeit-2-1002").kaeufer, null);
  const kurz = nachId(kandidaten(verlaeufe({ tage: 21 })));
  assert.equal(kurz.has("wochentag-2-1001"), false); // braucht 28 Tage
  assert.ok(kurz.has("uhrzeit-2-1002"));
  // Mit 28 Tagen ist er da, die zwei Käufe bis dahin dämpfen aber den Wert unter 1 Gold am Tag.
  const wenig = nachId(kandidaten(verlaeufe({ tage: 28 }), { minTagesGewinn: 1 }));
  assert.ok(wenig.has("wochentag-2-1001"), [...wenig.keys()].join(" "));
  // Lücken im Abruf: Stunden fehlen, gefunden wird trotzdem.
  const luecken = Array.from({ length: 200 }, (_, i) => i * 4 + 1);
  assert.ok(nachId(kandidaten(verlaeufe({ luecken }))).has("uhrzeit-2-1002"));
});

test("kandidaten: höchstens maxKandidaten, maxJeArt je Art und maxJeGegenstand je Gegenstand", () => {
  assert.equal(kandidaten(verlaeufe(), { maxKandidaten: 2 }).kandidaten.length, 2);
  const zusatz = ({ stunde, wackeln }) => [1021, 1022, 1023].map((id) => [id, "Erz", 1, wackeln(20000 * (stunde >= 4 && stunde < 8 ? 0.85 : stunde >= 18 && stunde < 22 ? 1.2 : 1), 0.01), 300, 40]);
  const v = () => verlaeufe({ zusatz, mitFluss: false }, [1021, 1022, 1023]);
  assert.equal(kandidaten(v(), { maxJeArt: 2 }).kandidaten.filter((k) => k.art === "uhrzeit").length, 2);
  const einmal = kandidaten(v(), { maxJeGegenstand: 1 }).kandidaten.map((k) => k.item);
  assert.equal(new Set(einmal).size, einmal.length);
  assert.equal(STANDARD.maxKandidaten, 24);
});

test("marktTrend: wohin der Markt in einer Woche ging", () => {
  const ids = Array.from({ length: 25 }, (_, i) => 2000 + i);
  const v = new Verlauf({ id: 2, ...HORDE }, ids);
  for (let h = 0; h < 20 * 24; h++) v.add({ at: START + h * 3600, items: ids.map((id) => [id, null, 1, Math.round(1000 * id * (h >= 15 * 24 ? 0.9 : 1)), 5, 5]) });
  assert.deepEqual(marktTrend([v]), [{ haus: "Horde", woche: -0.1, gegenstaende: 25 }]);
  assert.deepEqual(marktTrend(verlaeufe()), []); // 5 Gegenstände sind kein Markt
});

test("marktTage: ein Tag, an dem fast alles billiger ist, fällt auf", () => {
  const ids = Array.from({ length: 25 }, (_, i) => 2000 + i);
  const v = new Verlauf({ id: 2, ...HORDE }, ids);
  for (let h = 0; h < 20 * 24; h++) {
    const tag = Math.floor(h / 24);
    v.add({ at: START + h * 3600, items: ids.map((id) => [id, null, 1, Math.round((1000 + id) * (tag === 10 ? 0.88 : 1)), 5, 5]) });
  }
  const m = marktTage([v]);
  assert.equal(m.length, 1);
  assert.equal(m[0].tag, berlinZeit(START).tag + 10);
  assert.ok(Math.abs(m[0].abweichung + 0.12) < 0.01);
  assert.equal(marktTage(verlaeufe()).length, 0); // 5 Gegenstände sind kein Markt
});

// ---------------------------------------------------------------------------
// Claude-Teil mit nachgebautem Client
// ---------------------------------------------------------------------------
const KANDIDATEN = kandidaten(verlaeufe()).kandidaten;
const NAMEN = new Map([[1001, "Wochentagskraut"], [1002, "Stundenerz"], [1003, "Häuserleder"], [1004, "Grenzstoff"]]);
const KONTEXT = { von: START, bis: START + 35 * 86400, tage: 35, haeuser: ["Horde", "Neutral"] };

function antwortFuer(kandidaten, extra = {}) {
  return {
    zusammenfassung: "Vier klare Muster in fünf Wochen.",
    bewertungen: [
      ...kandidaten.map((k, i) => ({ id: k.id, urteil: i < 2 ? "stark" : "rauschen", rang: i + 1, einschaetzung: "Hält seit Wochen.", risiko: "Risiko." })),
      { id: "erfunden-1", urteil: "stark", rang: 1, einschaetzung: "x", risiko: "x" },
      { id: kandidaten[0].id, urteil: "schwach", rang: 9, einschaetzung: "", risiko: "" },
    ],
    ...extra,
  };
}

// Ein Client, der Aufrufe mitschreibt. tokensJe: gezählte Eingabe je Kandidat in der Nachricht. stop: der stop_reason
// jeder Antwort, oder eine Liste (einer je Aufruf, der letzte gilt weiter).
// wirft: ein Fehler für jeden Aufruf oder eine Liste (null: dieser Aufruf klappt). zaehlen: dasselbe für das Zählen. inhalt:
// (JSON-Text) => Blöcke der Antwort.
function fakeClient({ tokensJe = 300, antwort, stop = "end_turn", usage, wirft, zaehlen, inhalt } = {}) {
  const calls = { count: [], create: [], optionen: [] };
  const fehler = (x, n) => (Array.isArray(x) ? x[n - 1] : x);
  const anzahl = (messages) => JSON.parse(messages[0].content.slice(messages[0].content.indexOf("{"))).kandidaten.length;
  return {
    calls,
    messages: {
      async countTokens(p) { calls.count.push(p); const f = fehler(zaehlen, calls.count.length); if (f) throw f; return { input_tokens: 1500 + tokensJe * anzahl(p.messages) }; },
    },
    beta: { messages: {
      stream: (p, optionen) => ({ async finalMessage() {
        calls.create.push(p);
        calls.optionen.push(optionen);
        const f = fehler(wirft, calls.create.length);
        if (f) throw f;
        const ende = Array.isArray(stop) ? stop[Math.min(calls.create.length, stop.length) - 1] : stop;
        const gesendet = JSON.parse(p.messages[0].content.slice(p.messages[0].content.indexOf("{"))).kandidaten;
        const body = antwort ?? antwortFuer(gesendet);
        return {
          model: p.model, stop_reason: ende, stop_details: ende === "refusal" ? { type: "refusal", category: "cyber" } : null,
          content: inhalt ? inhalt(JSON.stringify(body)) : [{ type: "thinking", thinking: "" }, { type: "text", text: typeof body === "string" ? body : JSON.stringify(body) }],
          usage: usage ?? { input_tokens: 12000, output_tokens: 4000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        };
      } }),
    } },
  };
}

test("Claude: Anfrage mit Schema, Fallback und Kosten unter dem Deckel; Antwort geprüft", async () => {
  const client = fakeClient();
  const r = await bewerten({ client, kandidaten: KANDIDATEN, kontext: KONTEXT, namen: NAMEN });
  assert.equal(r.status, "ok", r.grund);
  const p = client.calls.create[0];
  assert.equal(p.model, MODELL);
  assert.equal(MODELL, "claude-sonnet-5-5");
  assert.deepEqual(p.betas, [FALLBACK_BETA]);
  assert.equal(p.fallbacks, "default");
  // Das SDK darf nicht von selbst wiederholen: Jede Anfrage kann kosten.
  assert.deepEqual(client.calls.optionen, [{ maxRetries: 0 }]);
  assert.deepEqual(p.output_config.format, { type: "json_schema", schema: SCHEMA });
  assert.equal(p.thinking, undefined); // Sonnet 5.5 denkt von selbst (adaptiv); "disabled" wäre ein 400
  assert.equal(p.max_tokens, MAX_TOKENS);
  assert.equal(MAX_TOKENS, 24000);
  assert.equal(r.versuche, 1);
  assert.ok(r.schlimmsterFall <= 0.6, String(r.schlimmsterFall));
  assert.equal(r.schlimmsterFall, schlimmsterFall(1500 + 300 * r.gesendet, p.max_tokens, MODELL));
  // Gezählt wurde genau das, was geschickt wurde.
  assert.deepEqual(client.calls.count.at(-1).messages, p.messages);
  assert.equal(client.calls.count.at(-1).system, p.system);
  // Kosten aus usage: 12000 · 2 $ + 4000 · 10 $ je Million.
  assert.ok(Math.abs(r.kosten - 0.064) < 1e-9);
  // Unbekannte und doppelte ids fallen weg, die Texte sind da.
  assert.equal(r.ergebnis.bewertungen.length, KANDIDATEN.length);
  assert.equal(r.ergebnis.bewertungen.some((b) => b.id === "erfunden-1"), false);
  assert.equal(r.ergebnis.bewertungen[0].urteil, "stark");
  assert.equal(r.ergebnis.bewertungen[0].einschaetzung, "Hält seit Wochen.");
  // Was Claude liest: Gold statt Kupfer, Namen, keine Hausnummern-Rätsel.
  const daten = JSON.parse(p.messages[0].content.slice(p.messages[0].content.indexOf("{")));
  const hs = daten.kandidaten.find((k) => k.art === "haeuser");
  assert.equal(hs.gegenstand, "Häuserleder");
  assert.ok(hs.preise.ueblich_g > 1.5 && hs.preise.ueblich_g < 2.5, String(hs.preise.ueblich_g));
  assert.ok(hs.preise.verkaufen_g > 2.5 && hs.umsatzVerkauf.wegProTag > 0);
  assert.equal(daten.kontext.tage, 35);
});

test("Claude: zu große Eingabe → weniger Kandidaten, nie über dem Deckel; Monatsbudget", async () => {
  const viele = Array.from({ length: 40 }, (_, i) => ({ ...KANDIDATEN[i % KANDIDATEN.length], id: `x-${i}` }));
  const client = fakeClient({ tokensJe: 3000 });
  const r = await bewerten({ client, kandidaten: viele, kontext: KONTEXT, namen: NAMEN, maxKosten: 0.6 });
  assert.equal(r.status, "ok", r.grund);
  assert.ok(r.gesendet < 40 && r.gesendet > 5, String(r.gesendet));
  assert.ok(r.schlimmsterFall <= 0.6);
  assert.ok(client.calls.count.length > 1);
  // Vom Monat sind nur noch 0,05 $ übrig: dann nichts schicken, was teurer werden könnte.
  const knapp = fakeClient({ tokensJe: 3000 });
  const k = await bewerten({ client: knapp, kandidaten: viele, kontext: KONTEXT, namen: NAMEN, monatMax: 10, bisher: 9.95 });
  assert.equal(k.status, "budget");
  assert.equal(knapp.calls.create.length, 0);
  const leer = fakeClient();
  const b = await bewerten({ client: leer, kandidaten: KANDIDATEN, kontext: KONTEXT, namen: NAMEN, monatMax: 10, bisher: 10.2 });
  assert.equal(b.status, "budget");
  assert.match(b.grund, /Monatsbudget/);
  assert.equal(leer.calls.count.length + leer.calls.create.length, 0);
  const unbekannt = await bewerten({ client: leer, kandidaten: KANDIDATEN, kontext: KONTEXT, namen: NAMEN, modell: "claude-neu-9" });
  assert.equal(unbekannt.status, "fehler");
  assert.equal(passendeTokens(0, 0.6, MODELL), MAX_TOKENS);
  assert.equal(passendeTokens(1e6, 0.6, MODELL), 0);
});

test("Claude: Ablehnung, abgeschnittene Antwort, kein JSON, API-Fehler", async () => {
  const abgelehnt = await bewerten({ client: fakeClient({ stop: "refusal" }), kandidaten: KANDIDATEN, kontext: KONTEXT, namen: NAMEN });
  assert.equal(abgelehnt.status, "abgelehnt");
  assert.match(abgelehnt.grund, /cyber/);
  assert.ok(abgelehnt.kosten > 0);
  const kaputt = await bewerten({ client: fakeClient({ antwort: "kein json" }), kandidaten: KANDIDATEN, kontext: KONTEXT, namen: NAMEN });
  assert.equal(kaputt.status, "fehler");
  assert.match(kaputt.grund, /kein JSON/);
  const err = Object.assign(new Error("invalid x-api-key"), { status: 401 });
  const auth = await bewerten({ client: fakeClient({ wirft: err }), kandidaten: KANDIDATEN, kontext: KONTEXT, namen: NAMEN });
  assert.equal(auth.status, "fehler");
  assert.match(auth.grund, /HTTP 401/);
  assert.equal(auth.kosten, 0);
  // Ohne Antwort (Zeitüberschreitung): unbekannt, ob berechnet wurde; zählt mit dem schlimmsten Fall.
  const weg = await bewerten({ client: fakeClient({ wirft: new Error("Request timed out.") }), kandidaten: KANDIDATEN, kontext: KONTEXT, namen: NAMEN });
  assert.equal(weg.status, "fehler");
  assert.equal(weg.kosten, weg.schlimmsterFall);
  assert.equal(weg.versuche, 1);
  // Ohne ein einziges Urteil ist die Antwort nichts wert.
  const leer = await bewerten({ client: fakeClient({ antwort: { zusammenfassung: "Nichts.", bewertungen: [] } }), kandidaten: KANDIDATEN, kontext: KONTEXT, namen: NAMEN });
  assert.equal(leer.status, "fehler");
  assert.match(leer.grund, /ohne ein einziges Urteil/);
  assert.ok(leer.kosten > 0);
});

test("Claude: abgeschnittene Antwort → einmal neu mit der besseren Hälfte, zusammen unter dem Deckel", async () => {
  const viele = Array.from({ length: 24 }, (_, i) => ({ ...KANDIDATEN[i % KANDIDATEN.length], id: `x-${i}` }));
  const ein = { input_tokens: 9000, output_tokens: 24000 };
  const client = fakeClient({ stop: ["max_tokens", "end_turn"], usage: ein });
  const log = [];
  const r = await bewerten({ client, kandidaten: viele, kontext: KONTEXT, namen: NAMEN, log: (t) => log.push(t) });
  assert.equal(r.status, "ok", r.grund);
  assert.equal(r.versuche, 2);
  assert.equal(client.calls.create.length, 2);
  assert.equal(r.gesendet, 12);
  assert.deepEqual(r.ergebnis.bewertungen.map((b) => b.id), viele.slice(0, 12).map((k) => k.id));
  assert.match(log.join("\n"), /zweiter Versuch mit 12 Kandidaten/);
  // Beide Versuche zählen: Kosten und Token; der zweite bekommt nur, was der erste übrig ließ.
  assert.ok(Math.abs(r.kosten - 2 * (0.018 + 0.24)) < 1e-9, String(r.kosten));
  assert.deepEqual(r.usage, { ein: 18000, aus: 48000 });
  assert.ok(0.258 + r.schlimmsterFall <= 0.6 + 1e-9, String(r.schlimmsterFall));
  // Zweimal zu lang: ein Fehler, nicht noch ein Versuch.
  const immer = fakeClient({ stop: "max_tokens", usage: ein });
  const f = await bewerten({ client: immer, kandidaten: viele, kontext: KONTEXT, namen: NAMEN });
  assert.equal(f.status, "fehler");
  assert.match(f.grund, /abgeschnitten/);
  assert.equal(immer.calls.create.length, 2);
  // Reicht das Geld nur für einen Versuch, bleibt es bei einem, mit dem Grund des ersten.
  const knapp = fakeClient({ stop: "max_tokens", usage: ein });
  const b = await bewerten({ client: knapp, kandidaten: viele, kontext: KONTEXT, namen: NAMEN, bisher: 9.7 });
  assert.equal(b.status, "fehler");
  assert.match(b.grund, /abgeschnitten; für einen zweiten Versuch reichte das Budget nicht/);
  assert.equal(knapp.calls.create.length, 1);
  assert.ok(Math.abs(b.kosten - 0.258) < 1e-9);
});

test("Claude: überlastet → ein zweiter Versuch; scheitert der zweite schon beim Zählen, bleiben die Kosten des ersten", async () => {
  const grund = { kandidaten: KANDIDATEN, kontext: KONTEXT, namen: NAMEN, pause: 0 };
  const voll = Object.assign(new Error("Overloaded"), { status: 529 });
  const client = fakeClient({ wirft: [voll, null] });
  const r = await bewerten({ client, ...grund });
  assert.equal(r.status, "ok", r.grund);
  assert.deepEqual([r.versuche, r.gesendet, client.calls.create.length], [2, KANDIDATEN.length, 2]);
  assert.ok(Math.abs(r.kosten - 0.064) < 1e-9, "nur der zweite wurde berechnet: " + r.kosten);
  const immer = await bewerten({ client: fakeClient({ wirft: voll }), ...grund });
  assert.deepEqual([immer.status, immer.versuche, immer.kosten], ["fehler", 2, 0]);
  assert.match(immer.grund, /HTTP 529: Overloaded/);
  // Zuerst abgeschnitten (bezahlt), dann geht das Zählen nicht.
  const halb = await bewerten({ client: fakeClient({ stop: "max_tokens", usage: { input_tokens: 9000, output_tokens: 24000 }, zaehlen: [null, voll] }), ...grund });
  assert.equal(halb.status, "fehler");
  assert.ok(Math.abs(halb.kosten - 0.258) < 1e-9, String(halb.kosten));
  assert.match(halb.grund, /abgeschnitten; der zweite Versuch kam nicht zustande \(HTTP 529/);
  // Beim ersten Versuch meldet sich der Fehler wie bisher (analyse schreibt ihn in den Lauf).
  await assert.rejects(bewerten({ client: fakeClient({ zaehlen: voll }), ...grund }), /Overloaded/);
});

test("Claude: übernimmt mitten in der Antwort ein Ersatzmodell, zählt dessen Text", async () => {
  const grund = { kandidaten: KANDIDATEN, kontext: KONTEXT, namen: NAMEN }, wechsel = { type: "fallback" }, t = (text) => ({ type: "text", text });
  for (const [name, inhalt] of [
    ["neu begonnen", (j) => [t(j.slice(0, 40)), wechsel, t(j)]],
    ["fortgesetzt", (j) => [t(j.slice(0, 40)), wechsel, t(j.slice(40))]],
    ["in zwei Blöcken", (j) => [t(j.slice(0, 40)), t(j.slice(40))]],
  ]) {
    const r = await bewerten({ client: fakeClient({ inhalt }), ...grund });
    assert.equal(r.status, "ok", `${name}: ${r.grund}`);
    assert.equal(r.ergebnis.bewertungen.length, KANDIDATEN.length, name);
  }
});

test("Claude: Kosten mit Ersatzmodell je Durchgang; Antwortprüfung kürzt", () => {
  const usage = { input_tokens: 0, output_tokens: 0, iterations: [
    { type: "message", model: "claude-sonnet-5-5", input_tokens: 10000, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    { type: "fallback_message", model: "claude-opus-5-5", input_tokens: 10000, output_tokens: 3000, cache_creation_input_tokens: 0, cache_read_input_tokens: 1000 },
  ] };
  assert.ok(Math.abs(kostenAus(usage, MODELL) - (0.02 + 0.001 + 0.04 + 0.06 + 0.0002)) < 1e-9);
  assert.ok(Math.abs(kostenAus({ input_tokens: 1e6, output_tokens: 0 }, MODELL) - 2) < 1e-9);
  const k = [{ id: "a" }];
  const r = pruefeAntwort({ zusammenfassung: "z".repeat(5000), bewertungen: [{ id: "a", urteil: "mittel", rang: 1.5, einschaetzung: "t".repeat(900), risiko: 3 }] }, k);
  assert.equal(r.zusammenfassung.length, 1200);
  assert.equal(r.bewertungen[0].einschaetzung.length, 500);
  assert.equal(r.bewertungen[0].risiko, "");
  assert.equal(r.bewertungen[0].rang, 999);
  assert.throws(() => pruefeAntwort({}, k), /bewertungen/);
  assert.throws(() => pruefeAntwort({ bewertungen: [{ id: "a", urteil: "super" }] }, k), /ohne ein einziges Urteil/);
});
