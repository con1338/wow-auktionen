// Tests für die Musterauswertung: der rechnende Teil (src/muster.js) an Beispieldaten mit eingebauten Mustern
// (tests/fixtures/make-muster.mjs) und der Claude-Teil (scripts/muster-claude.mjs) mit einem nachgebauten Client:
// Kostendeckel, Monatsbudget, Ablehnung, Prüfung der Antwort. Ohne Netz, ohne Schlüssel.
//   node --test tests/muster.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { Verlauf, kandidaten, marktTage, berlinZeit, median, uhrzeitKandidat, STANDARD } from "../src/muster.js";
import { bewerten, kostenAus, schlimmsterFall, passendeTokens, pruefeAntwort, SCHEMA, FALLBACK_BETA, MODELL } from "../scripts/muster-claude.mjs";
import { beispielScans, HORDE, NEUTRAL, START } from "./fixtures/make-muster.mjs";

const ITEMS = [1001, 1002, 1003, 1004, 1005];
function verlaeufe(optionen, extraItems = [], extraNeutral = []) {
  const vH = new Verlauf({ id: 2, ...HORDE }, [...ITEMS, ...extraItems]);
  const vN = new Verlauf({ id: 1, ...NEUTRAL }, [...ITEMS, ...extraNeutral]);
  for (const { house, scan } of beispielScans(optionen)) (house === HORDE ? vH : vN).add(scan);
  return [vH, vN];
}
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
  assert.deepEqual([uz.regel.kaufStunde, uz.regel.verkaufStunde], [5, 20]);
  const hs = c.get("haeuser-1-1003-Horde");
  assert.deepEqual(hs.regel, { kaufHaus: "Neutral", verkaufHaus: "Horde" });
  assert.equal(hs.traegt, 1);
  assert.ok(hs.liquiditaetVerkauf.stueck > 0);
  const eb = c.get("einbruch-2-1004");
  // Einbrüche an den Tagen 4, 9, …, 34; gehandelt nur sechs, nach dem an Tag 34 fehlt das Danach.
  assert.equal(eb.einbrueche, 7);
  assert.equal(eb.backtest.handel, 6);
  const nf = c.get("nachfrage-2-1001");
  assert.deepEqual([nf.regel.vonStunde, nf.regel.bisStunde], [18, 22]);
  assert.equal(nf.backtest, null);
  for (const x of [wt, uz, hs, eb]) {
    assert.equal(x.backtest.methode, "walk-forward");
    assert.ok(x.backtest.handel >= 3, `${x.id}: ${x.backtest.handel} Käufe`);
    assert.equal(x.backtest.gewonnen, x.backtest.handel, x.id);
    assert.ok(x.backtest.schnittGewinn > 0, x.id);
  }
  // Der Gewinn ist nach Gebühr: Häuser 2 g → 3 g bei 5 % (30000 − 1) · 0,95 − 20000 ≈ 8500 Kupfer.
  assert.ok(Math.abs(hs.backtest.schnittGewinn - 8500) < 400, String(hs.backtest.schnittGewinn));
  // Kein Kandidat aus dem Rauschen, keiner für die falsche Richtung (Horde → neutral, 15 % Gebühr).
  assert.equal([...c.keys()].filter((id) => id.endsWith("-1005")).length, 0, [...c.keys()].join(" "));
  assert.equal(c.has("haeuser-2-1003-Neutral"), false);
  // Ränge und ids
  assert.deepEqual(k.kandidaten.map((x) => x.platz), k.kandidaten.map((_, i) => i + 1));
  assert.ok(k.kandidaten.every((x, i) => i === 0 || k.kandidaten[i - 1].wert >= x.wert));
  assert.ok(k.weg.zuWenigEffekt > 0);
  assert.equal(k.gefunden, k.nachFilter + k.weg.zuWenigEffekt + k.weg.verlustImBacktest + k.weg.zuWenigGold + k.weg.duenneVerkaufsseite);
  assert.equal(k.weg.duenneVerkaufsseite, 0);
});

// Drei Spannen wie 1003 (neutral 2 g kaufen, bei der Horde 3 g verkaufen), nur das Verkaufshaus ist verschieden tief:
//   1007 tief:   bei der Horde 25 Angebote, 2 Stück weg je Stunde
//   1008 dünn:   bei der Horde 4 Angebote, nichts weg; dafür im neutralen Haus mehr Angebote und mehr Absatz als 1007,
//                so dass es nach dem Kaufhaus allein (wie bisher) vor 1007 stünde
//   1009 einzeln: bei der Horde 2 Angebote, nichts weg (mit flow: 1 Stück weg je Stunde, siehe unten)
function spannen(wegEinzeln = 0) {
  return ({ wackeln }) => ({
    neutral: [[1007, "Tiefleder", 1, wackeln(20000, 0.02), 80, 20], [1008, "Dünnleder", 1, wackeln(20000, 0.02), 200, 40],
      [1009, "Einzelleder", 1, wackeln(20000, 0.02), 80, 20]],
    horde: [[1007, "Tiefleder", 1, wackeln(30000, 0.02), 100, 25], [1008, "Dünnleder", 1, wackeln(30000, 0.02), 6, 4],
      [1009, "Einzelleder", 1, wackeln(30000, 0.02), 2, 2]],
    flussN: [[1007, 2, 2], [1008, 4, 4], [1009, 2, 2]],
    flussH: [[1007, 2, 2], [1008, 0, 0], [1009, wegEinzeln, wegEinzeln]],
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
    assert.ok(duenn.wert * 4 < tief.wert, `mitFluss ${mitFluss}: dünn ${duenn.wert}, tief ${tief.wert}`);
    assert.ok(duenn.platz > tief.platz);
    // 2 Angebote im Verkaufshaus ohne Absatz: weg, und gezählt.
    assert.equal(c.has("haeuser-1-1009-Horde"), false);
    assert.equal(k.weg.duenneVerkaufsseite, 1);
    assert.equal(k.gefunden, k.nachFilter + k.weg.zuWenigEffekt + k.weg.verlustImBacktest + k.weg.zuWenigGold + k.weg.duenneVerkaufsseite);
  }
  // Zeigt flow dort mindestens 3 Stück weg je Tag, bleibt sie trotz 2 Angeboten (sie werden schnell gekauft), mit
  // dem Absatz als Menge.
  const k = kandidaten(verlaeufe({ extra: spannen(1) }, SPANNEN, SPANNEN));
  const einzeln = nachId(k).get("haeuser-1-1009-Horde");
  assert.ok(einzeln, [...nachId(k).keys()].join(" "));
  assert.equal(einzeln.liquiditaetVerkauf.wegProTag, 24);
  assert.equal(k.weg.duenneVerkaufsseite, 0);
  // Die Schwelle lässt sich setzen.
  assert.equal(nachId(kandidaten(verlaeufe({ extra: spannen() }, SPANNEN, SPANNEN), { minVerkaufAngebote: 5 })).has("haeuser-1-1008-Horde"), false);
});

test("kandidaten: ein Muster, das kippt, endet als Verlust im Backtest und fällt weg", () => {
  // 1006: die ersten 20 Tage um 5 Uhr billig und um 20 Uhr teuer, danach genau umgekehrt.
  const zusatz = ({ tag, stunde, wackeln }) => {
    const billig = tag < 20 ? 5 : 20, teuer = tag < 20 ? 20 : 5;
    const f = stunde === billig ? 0.85 : stunde === teuer ? 1.2 : 1;
    return [[1006, "Kippstein", 1, wackeln(20000 * f, 0.01), 300, 40]];
  };
  const [vH, vN] = verlaeufe({ zusatz }, [1006]);
  // Walk-forward handelt nach der Regel der ersten Wochen weiter und verliert nach dem Kippen; ein Rückblick auf
  // alle Tage hätte nur noch eine flache Kurve gesehen.
  const roh = uhrzeitKandidat(vH, vH.reihen.get(1006), 0.05);
  assert.ok(roh.backtest.handel >= 20);
  assert.ok(roh.backtest.gewonnen < roh.backtest.handel * 0.7, JSON.stringify(roh.backtest));
  assert.ok(roh.backtest.schnittGewinn < 0);
  const k = kandidaten([vH, vN]);
  assert.equal(k.kandidaten.some((x) => x.id === "uhrzeit-2-1006"), false);
  assert.ok(k.weg.verlustImBacktest + k.weg.zuWenigEffekt > 0);
});

test("kandidaten: ohne flow keine Nachfrage, die Preis-Muster bleiben; wenige Tage: kein Wochentag", () => {
  const ohne = nachId(kandidaten(verlaeufe({ mitFluss: false })));
  assert.equal([...ohne.keys()].some((id) => id.startsWith("nachfrage")), false);
  assert.ok(ohne.has("uhrzeit-2-1002") && ohne.has("haeuser-1-1003-Horde"));
  assert.equal(ohne.get("uhrzeit-2-1002").liquiditaet.wegProTag, null);
  const kurz = nachId(kandidaten(verlaeufe({ tage: 10 })));
  assert.equal(kurz.has("wochentag-2-1001"), false); // braucht 14 Tage
  assert.ok(kurz.has("uhrzeit-2-1002"));
  // Mit --wenig-daten (kleinere Schwellen) kommt er, wenn auch mit wenigen Käufen.
  const wenig = nachId(kandidaten(verlaeufe({ tage: 10 }), { wochentagTage: 7 }));
  assert.ok(wenig.has("wochentag-2-1001"));
  // Lücken im Abruf: Stunden fehlen, gefunden wird trotzdem.
  const luecken = Array.from({ length: 200 }, (_, i) => i * 4 + 1);
  assert.ok(nachId(kandidaten(verlaeufe({ luecken }))).has("uhrzeit-2-1002"));
});

test("kandidaten: höchstens maxKandidaten, höchstens die Hälfte je Art", () => {
  const k = kandidaten(verlaeufe(), { maxKandidaten: 2 });
  assert.equal(k.kandidaten.length, 2);
  assert.notEqual(k.kandidaten[0].art, k.kandidaten[1].art);
  assert.equal(STANDARD.maxKandidaten, 40);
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
const NAMEN = new Map([[1001, "Wochentagskraut"], [1002, "Stundenerz"], [1003, "Häuserleder"], [1004, "Einbruchsstoff"]]);
const KONTEXT = { von: START, bis: START + 35 * 86400, tage: 35, haeuser: ["Horde", "Neutral"] };

function antwortFuer(kandidaten, extra = {}) {
  return {
    zusammenfassung: "Vier klare Muster in fünf Wochen.",
    bewertungen: [
      ...kandidaten.map((k, i) => ({ id: k.id, urteil: i < 2 ? "stark" : "rauschen", rang: i + 1, titel: `Titel ${k.item}`,
        erklaerung: "Erklärung.", handlung: "Handlung.", risiko: "Risiko." })),
      { id: "erfunden-1", urteil: "stark", rang: 1, titel: "x", erklaerung: "x", handlung: "x", risiko: "x" },
      { id: kandidaten[0].id, urteil: "schwach", rang: 9, titel: "doppelt", erklaerung: "", handlung: "", risiko: "" },
    ],
    pruefen: ["Einstellgebühr gegen den Händlerpreis rechnen"],
    ...extra,
  };
}

// Ein Client, der Aufrufe mitschreibt. tokensJe: gezählte Eingabe je Kandidat in der Nachricht.
function fakeClient({ tokensJe = 300, antwort, stop = "end_turn", usage, wirft } = {}) {
  const calls = { count: [], create: [] };
  const anzahl = (messages) => JSON.parse(messages[0].content.slice(messages[0].content.indexOf("{"))).kandidaten.length;
  return {
    calls,
    messages: {
      async countTokens(p) { calls.count.push(p); return { input_tokens: 1500 + tokensJe * anzahl(p.messages) }; },
    },
    beta: { messages: {
      async create(p) {
        calls.create.push(p);
        if (wirft) throw wirft;
        const gesendet = JSON.parse(p.messages[0].content.slice(p.messages[0].content.indexOf("{"))).kandidaten;
        const body = antwort ?? antwortFuer(gesendet);
        return {
          model: p.model, stop_reason: stop, stop_details: stop === "refusal" ? { type: "refusal", category: "cyber" } : null,
          content: [{ type: "thinking", thinking: "" }, { type: "text", text: typeof body === "string" ? body : JSON.stringify(body) }],
          usage: usage ?? { input_tokens: 12000, output_tokens: 4000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        };
      },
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
  assert.deepEqual(p.output_config.format, { type: "json_schema", schema: SCHEMA });
  assert.equal(p.thinking, undefined); // Sonnet 5.5 denkt von selbst (adaptiv); "disabled" wäre ein 400
  assert.ok(p.max_tokens <= 16000 && p.max_tokens >= 4000);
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
  assert.deepEqual(r.ergebnis.pruefen, ["Einstellgebühr gegen den Händlerpreis rechnen"]);
  // Was Claude liest: Gold statt Kupfer, Namen, keine Hausnummern-Rätsel.
  const daten = JSON.parse(p.messages[0].content.slice(p.messages[0].content.indexOf("{")));
  const hs = daten.kandidaten.find((k) => k.art === "haeuser");
  assert.equal(hs.gegenstand, "Häuserleder");
  assert.ok(hs.preis_g > 1 && hs.preis_g < 3, String(hs.preis_g));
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
  assert.equal(passendeTokens(0, 0.6, MODELL), 16000);
  assert.equal(passendeTokens(1e6, 0.6, MODELL), 0);
});

test("Claude: Ablehnung, abgeschnittene Antwort, kein JSON, API-Fehler", async () => {
  const abgelehnt = await bewerten({ client: fakeClient({ stop: "refusal" }), kandidaten: KANDIDATEN, kontext: KONTEXT, namen: NAMEN });
  assert.equal(abgelehnt.status, "abgelehnt");
  assert.match(abgelehnt.grund, /cyber/);
  assert.ok(abgelehnt.kosten > 0);
  const lang = await bewerten({ client: fakeClient({ stop: "max_tokens" }), kandidaten: KANDIDATEN, kontext: KONTEXT, namen: NAMEN });
  assert.equal(lang.status, "fehler");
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
});

test("Claude: Kosten mit Ersatzmodell je Durchgang; Antwortprüfung kürzt", () => {
  const usage = { input_tokens: 0, output_tokens: 0, iterations: [
    { type: "message", model: "claude-sonnet-5-5", input_tokens: 10000, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    { type: "fallback_message", model: "claude-opus-5-5", input_tokens: 10000, output_tokens: 3000, cache_creation_input_tokens: 0, cache_read_input_tokens: 1000 },
  ] };
  assert.ok(Math.abs(kostenAus(usage, MODELL) - (0.02 + 0.001 + 0.04 + 0.06 + 0.0002)) < 1e-9);
  assert.ok(Math.abs(kostenAus({ input_tokens: 1e6, output_tokens: 0 }, MODELL) - 2) < 1e-9);
  const k = [{ id: "a" }];
  const r = pruefeAntwort({ zusammenfassung: "z".repeat(5000), bewertungen: [{ id: "a", urteil: "mittel", rang: 1.5, titel: "t".repeat(500), erklaerung: 3, handlung: "h", risiko: "r" }],
    pruefen: Array(9).fill("p") }, k);
  assert.equal(r.zusammenfassung.length, 1200);
  assert.equal(r.bewertungen[0].titel.length, 120);
  assert.equal(r.bewertungen[0].erklaerung, "");
  assert.equal(r.bewertungen[0].rang, 999);
  assert.equal(r.pruefen.length, 5);
  assert.throws(() => pruefeAntwort({}, k), /bewertungen/);
  assert.equal(pruefeAntwort({ bewertungen: [{ id: "a", urteil: "super" }] }, k).bewertungen.length, 0);
});
