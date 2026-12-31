// Tests für die Muster-Seite (public/app.js) ohne Browser: das Skript läuft in einer vm mit nachgebautem DOM und fester
// Uhr. Geprüft wird, was die Seite über „jetzt“, Gewinn und fehlende Urteile sagt.
//   node --test tests/muster-seite.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";

const CODE = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
// Donnerstag, 31.12.2026, 10:00 Uhr in Berlin.
const NUN = Date.UTC(2026, 11, 31, 9) / 1000;

function ladeSeite(antwort, nun = NUN) {
  const el = () => ({ innerHTML: "", textContent: "", hidden: true, value: "", dataset: {}, style: {}, classList: { add() {}, remove() {}, toggle() {} },
    addEventListener() {}, setAttribute() {}, focus() {}, querySelector: () => el(), querySelectorAll: () => [] });
  const view = el();
  class Uhr extends Date { constructor(...a) { super(...(a.length ? a : [nun * 1000])); } static now() { return nun * 1000; } }
  const speicher = { getItem: () => null, setItem() {}, removeItem() {} };
  const ctx = vm.createContext({ document: { querySelector: (s) => (s === "#view" ? view : el()), querySelectorAll: () => [], addEventListener() {}, title: "" },
    window: { addEventListener() {}, scrollTo() {} }, location: { hash: "#/", href: "http://127.0.0.1/", pathname: "/" }, localStorage: speicher, sessionStorage: speicher,
    console, Intl, URL, Date: Uhr, setTimeout, clearTimeout, fetch: async () => ({ status: 200, ok: true, json: async () => antwort }) });
  vm.runInContext(CODE + "\n;globalThis.__x = { pageMuster, itemMuster, mitPreisen, musterZeile };", ctx);
  return { view, el, ...ctx.__x };
}
const text = (html) => html.replace(/<option[^>]*>[^<]*<\/option>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const seite = async (antwort) => {
  const s = ladeSeite(antwort);
  await new Promise((r) => setTimeout(r, 20)); // app.js zeigt beim Laden von selbst eine Ansicht; die soll fertig sein
  await s.pageMuster();
  return s.view.innerHTML;
};

const BT = { handel: 12, quote: 0.9, schnittRendite: 0.3, schnittGewinn: 5000, zuletzt: { handel: 3, schnittRendite: 0.2 } };
const daten = (x) => ({ haus: "Horde", tage: 22, menge: 5, gewinn: 5000, backtest: BT, liquiditaet: { stueck: 50, angebote: 1, wegProTag: 40 }, ...x });
const HAEUSER = { id: "h", art: "haeuser", item: 1, name: "Leder", urteil: "stark", rang: 1, daten: daten({ haus: "Neutral", traegt: 1, regel: { kaufHaus: "Neutral", verkaufHaus: "Horde" },
  preise: { kaufen: 20000, kaufenBis: 25900, verkaufen: 30000, ueblich: 20000 }, liquiditaetVerkauf: { stueck: 50, angebote: 20, wegProTag: 40 } }) };
const GRENZE = { id: "g", art: "grenze", item: 2, name: "Kraut", urteil: "mittel", rang: 2, daten: daten({ regel: { quantil: 0.1, maxTage: 7, verkaufAb: 27792 }, haltenTage: 1.2,
  preise: { kaufen: 24000, kaufenBis: 24000, verkaufen: 40000, ueblich: 40000 }, erreicht: { tage: 1, von: 14, stunden: 20, zuletzt: [[NUN - 90000, NUN - 20000, 23000]] } }) };
const UHRZEIT = { id: "u", art: "uhrzeit", item: 3, name: "Erz", urteil: null, rang: null, daten: daten({ regel: { kaufStunde: 4, kaufBis: 8, verkaufStunde: 18, verkaufBis: 22 },
  preise: { kaufen: 17000, kaufenBis: 20700, verkaufen: 24000, ueblich: 20000 } }) };
const lauf = (x = {}) => ({ id: 5, at: NUN - 3 * 3600, von: NUN - 22 * 86400, bis: NUN - 3 * 3600, scans: 976, status: "ok", modell: "claude-sonnet-5-5", kosten: 0.1, zusammenfassung: "Kurz.", pruefen: [], info: { tage: 22, monatMax: 10 }, ...x });
const antwort = (muster, { l = lauf(), scanAt = NUN - 1500, preise = { 1: [30500, 9, 9], 2: [24000, 9, 9], 3: [20000, 9, 9] }, neutral = { 1: [20000, 9, 9] }, laeufe } = {}) => ({
  laeufe: laeufe ?? [{ id: l.id, at: l.at, status: l.status, muster: muster.length }], monat: 0.5, lauf: l, muster,
  jetzt: { Horde: { at: scanAt, preise }, Neutral: { at: scanAt, preise: neutral } } });

test("jetzt möglich: Häuser und Grenze nach dem Preis, Uhrzeit nur zur Zeit oder zum Preis dieser Zeit", () => {
  const { mitPreisen } = ladeSeite({}), um = (stunde) => ladeSeite({}, NUN + (stunde - 10) * 3600).mitPreisen;
  const j = (h, n = {}) => ({ Horde: { at: NUN, preise: h }, Neutral: { at: NUN, preise: n } });
  // Häuser: Beide Preise von jetzt zählen, der Gewinn ist der von jetzt.
  const h = mitPreisen(HAEUSER, j({ 1: [28000] }, { 1: [20000] }));
  assert.deepEqual([h.geht, h.gewinn, h.einkauf], [true, Math.round(27999 * 0.95 - 20000), 20000]);
  assert.equal(mitPreisen(HAEUSER, j({ 1: [22000] }, { 1: [20000] })).geht, false, "bei der Horde gerade zu billig");
  assert.equal(mitPreisen(HAEUSER, j({}, { 1: [20000] })).geht, false, "bei der Horde keins da");
  // Genau die Kaufgrenze geht, ein Kupfer mehr nicht; der Gewinn springt dabei nicht über den des Tests.
  const g = [24000, 24001].map((p) => mitPreisen(GRENZE, j({ 2: [p] })));
  assert.deepEqual(g.map((x) => [x.geht, x.gewinn]), [[true, 5000], [false, 5000]]);
  // Uhrzeit: um 10 Uhr liegt der übliche Preis unter der Kaufgrenze, das allein reicht nicht.
  assert.equal(mitPreisen(UHRZEIT, j({ 3: [20000] })).geht, false);
  assert.equal(mitPreisen(UHRZEIT, j({ 3: [16900] })).geht, true, "so billig wie sonst von 4 bis 8 Uhr");
  assert.equal(um(5)(UHRZEIT, j({ 3: [20000] })).geht, true, "in der Zeit gilt die Kaufgrenze");
  assert.equal(um(5)(UHRZEIT, j({ 3: [20800] })).geht, false);
  assert.equal(mitPreisen(UHRZEIT, null).geht, false);
});

test("die Zeile sagt, wofür der Gewinn gilt, und die Grenze nennt den Verkaufspreis des Tests", () => {
  const { mitPreisen, musterZeile } = ladeSeite({});
  const zeile = (m, j = null) => text(musterZeile(mitPreisen(m, j))).replace(/ (?=[gsc] )/g, "");
  assert.match(zeile(HAEUSER), /bis 2g 59s .*um 3g Bleibt je Stück etwa 50s beim Kauf für 2g/);
  assert.match(zeile(GRENZE), /ab 2g 77s 92c üblich 4g Bleibt je Stück etwa 50s im Schnitt des Tests/);
  assert.match(zeile(GRENZE), /Liegt er bei mindestens 2g 77s 92c , verkaufe/);
  assert.match(zeile(GRENZE), /an 1 Tag so billig, meist etwa 20 Stunden am Stück\. Verkauft war es im Test nach etwa einem Tag/);
  assert.match(zeile(GRENZE), /Umsatz 1 Angebot, etwa 40 Stück/);
  assert.match(zeile(UHRZEIT), /Erz nicht beurteilt/);
  assert.doesNotMatch(zeile(HAEUSER), /jetzt|gerade keins da/, "ohne aktuelle Preise nichts über jetzt");
  // Namen und Claudes Texte sind nur Text.
  const boese = "<img src=x onerror=1>";
  assert.doesNotMatch(musterZeile(mitPreisen({ ...HAEUSER, name: boese, erklaerung: boese, risiko: boese }, null)), /<img/);
});

test("Muster-Seite: fehlende Urteile, alte Daten, frühere und leere Läufe werden gesagt", async () => {
  let t = text(await seite(antwort([HAEUSER, GRENZE, UHRZEIT])));
  assert.match(t, /Claude hat 2 von 3 Mustern beurteilt/);
  assert.match(t, /Jetzt möglich \(2\)/);
  assert.match(t, /Merkliste für später Feste Uhrzeiten/);
  t = text(await seite(antwort([HAEUSER, GRENZE])));
  assert.doesNotMatch(t, /beurteilt\.|nicht beurteilt|früheren Lauf|Stunden alt/);
  const offen = [HAEUSER, GRENZE].map((m) => ({ ...m, urteil: null }));
  t = text(await seite(antwort(offen, { l: lauf({ status: "ohne-claude", modell: null }) })));
  assert.match(t, /Diesen Lauf hat Claude nicht beurteilt \(ohne Claude gestartet\)/);
  t = text(await seite(antwort(offen, { l: lauf({ status: "fehler", info: { tage: 22, monatMax: 10, grund: "HTTP 529: <b>voll</b>", kostenGeschaetzt: true } }) })));
  assert.match(t, /nicht beurteilt \(HTTP 529: &lt;b&gt;voll&lt;\/b&gt;\)/);
  assert.match(t, /höchstens 0,100 \$ für diesen Lauf/);
  // Der Scan ist ein paar Stunden alt: Hinweis. Über einen Tag: nichts mehr über jetzt.
  t = text(await seite(antwort([HAEUSER], { scanAt: NUN - 5 * 3600 })));
  assert.match(t, /Jetzt möglich \(1\).*Dieser Scan ist 5 Stunden alt/);
  t = text(await seite(antwort([HAEUSER], { scanAt: NUN - 3 * 86400 })));
  assert.match(t, /Der letzte Scan ist 3 Tage alt/);
  assert.doesNotMatch(t, /Jetzt möglich|✓/);
  t = text(await seite(antwort([HAEUSER], { l: lauf({ at: NUN - 20 * 86400 }), laeufe: [{ id: 9, at: NUN - 3600, status: "ok", muster: 3 }, { id: 5, at: NUN - 20 * 86400, status: "ok", muster: 1 }] })));
  assert.match(t, /Du siehst einen früheren Lauf\. Zum neuesten/);
  assert.match(t, /Diese Auswertung ist 20 Tage alt/);
  assert.doesNotMatch(t, /Jetzt möglich|✓/);
  t = text(await seite(antwort([], { l: lauf({ status: "keine", modell: null, zusammenfassung: null }) })));
  assert.match(t, /fand sich kein Muster/);
});

test("Muster-Seite: Läufe nach den alten Regeln bleiben lesbar", async () => {
  const alt = (id, art, regel, x = {}) => ({ id, art, item: 4, name: "Traumblatt", urteil: "mittel", rang: 1, titel: null, ...x, daten: { haus: "Horde", preis: 3000, tage: 20, einbrueche: 13, regel, backtest: { handel: 10, gewonnen: 7, schnittGewinn: 500 }, liquiditaet: {} } });
  const t = text(await seite(antwort([alt("a", "einbruch", { unter: 0.7, verkaufNachStunden: [24, 48] }), alt("b", "uhrzeit", { kaufStunde: 5, verkaufStunde: 20 }, { urteil: "rauschen" })], { l: lauf({ pruefen: ["Einstellgebühr <prüfen>"] }) })));
  assert.match(t, /unter 70 % des Üblichen kaufen, nach 24–48 Stunden verkaufen \(13 Einbrüche\)/);
  assert.match(t, /1 als Zufall aussortiert/);
  assert.match(t, /Weitere Prüfungen Einstellgebühr &lt;prüfen&gt;/);
});
