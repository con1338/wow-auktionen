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
  vm.runInContext(CODE + "\n;globalThis.__x = { pageMuster, itemMuster, mitPreisen, musterZeile, ort: location };", ctx);
  return { view, el, ...ctx.__x };
}
const text = (html) => html.replace(/<option[^>]*>[^<]*<\/option>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const seite = async (antwort, hash = "#/muster") => {
  const s = ladeSeite(antwort);
  s.ort.hash = hash;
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

const PLATZ = { art: "kreaturen", zone: "Winterquell", grenzt: null, lage: "Norden", x: 67, y: 36, kills: 130, knapp: false, anzahl: 20, kreaturen: [{ npc: 10, name: "Sturm <b>", min: 50, max: 52, neutral: false }],
  jeStunde: 30.4, gold: 285000, gesamt: 412345, stunden: 1.3,
  bedingt: [{ item: 7, name: "E'ko", jeStunde: 12, gold: 60000, haus: "Horde", hinweis: "Nur mit <Behälter>." }], dazu: [{ item: 9, name: "Staub", jeStunde: 4.5, gold: 100, haus: "Horde" }], glueck: [{ item: 8, name: "Formel", jeStunde: 0.25, preis: 900000, haus: "Horde", wegProTag: 2 }] };
const RUNDE = { art: "bergbau", zone: "Azshara", grenzt: "Winterquell", lage: "Mitte", punkte: [[36, 66], [44, 60]], minuten: 7, vorkommen: [{ name: "Thoriumvorkommen", jeStunde: 20 }], jeStunde: 5, gold: 50000, gesamt: 300000, stunden: 8, bedingt: [], dazu: [], glueck: [] };
const FARM = (x = {}, d = {}) => ({ id: "farm-1-3", art: "farm", item: 3, name: "Luft", urteil: "stark", rang: 1, erklaerung: "Steht dicht.", handlung: "Mehrere holen.", risiko: "Abends voll.", ...x,
  daten: { haus: "Horde", preis: 10000, woche: 11000, netto: 9500, haendler: 400, absatz: 40, ort: 0, plaetze: [PLATZ, RUNDE], liquiditaet: { stueck: 500, angebote: 20, wegProTag: 200 }, ...d } });
const FARMLAUF = { status: "ok", zusammenfassung: "Zuerst die Luft.", charakter: "Paladin <60>", bergbau: 300, gegenstaende: 200, plaetze: 1000, stand: { conui: "con-8" } };
const mitFarm = (muster, farm = {}, l = {}) => antwort(muster, { l: lauf({ info: { tage: 22, monatMax: 10, farm: { ...FARMLAUF, ...farm } }, ...l }) });

test("Farmen: eigene Ansicht mit Ort, Beute und Gold je Stunde; die Muster bleiben davon frei", async () => {
  const html = await seite(mitFarm([HAEUSER, FARM(), FARM({ id: "farm-1-4", item: 4, name: "Erz", urteil: "rauschen", rang: 2 }, { ort: 1, haendler: 0, hinweis: "Nur mit Behälter." })]), "#/muster/farmen");
  let t = text(html).replace(/ (?=[gsc] )/g, "");
  assert.match(t, /Zuerst die Luft\./);
  assert.match(t, /gerechnet für: Paladin &lt;60&gt;, Bergbau 300\. .*In den Daten fehlen Vorkommen: ganz im Ödland/);
  assert.match(t, /Luft stark Farmen Winterquell Sturm &lt;b&gt; Verkaufen Horde um 1g jetzt 2g Je Stunde, alles zusammen etwa 41g davon 30 Stück für 29g 200 gehen am Tag weg/);
  assert.match(t, /Winterquell, im Norden \(Karte 67, 36\): Sturm &lt;b&gt; \(Stufe 50–52\)\. Dort stehen etwa 20, gerechnet ist mit 130 in der Stunde\./);
  assert.match(t, /Nach etwa 1,3 Stunden ist beisammen, was davon am Tag wohl Käufer findet\. Nicht mitgerechnet: 12 E.{1,5}ko je Stunde für etwa 6g ?\. Nur mit &lt;Behälter&gt;\./);
  assert.match(t, /Mit Glück, nicht mitgerechnet: Formel \(etwa einmal in 4 Stunden, wird selten gekauft\) für 90g/);
  assert.match(t, /Claude meint: Steht dicht\. Tipp: Mehrere holen\. Risiko: Abends voll\. Geht auch hier: Azshara \(an der Grenze zu: Winterquell\), vor allem in der Mitte: Bergbau, .*Stationen auf der Karte: 36, 66 → 44, 60\./);
  assert.match(t, /1 lohnt sich nicht Erz lohnt nicht Farmen Azshara Bergbau/);
  assert.match(t, /Hinweis: Nur mit Behälter\./);
  assert.match(t, /bis 40 Stück am Tag, den Rest zum Händlerpreis von 4s .*bis 40 Stück am Tag; ein Händler nimmt es nicht/);
  assert.doesNotMatch(t, /Leder stark|Jetzt möglich|Kaufgrenze/, "nichts von den Mustern");
  assert.doesNotMatch(t, /Droprate (von|ungeprüft|strittig)|Nachgeprüft sind/, "ein Lauf von früher weiß nichts über geprüfte Dropraten");
  assert.match(t, /Dropraten sind die unsicherste Zahl der Rechnung/);
  assert.doesNotMatch(t, /Bei jedem Platz mit Gegnern steht/);
  assert.match(html, /wowhead\.com\/classic\/de\/npc=10"/);
  assert.doesNotMatch(html, /<60>|Sturm <b>/);
  // Die Ansicht Handeln: nur Muster, und ein Lauf nur mit Farmvorschlägen sagt das.
  t = text(await seite(mitFarm([HAEUSER, FARM()])));
  assert.match(t, /Leder stark/);
  assert.doesNotMatch(t, /Winterquell|Zuerst die Luft|alten Regeln/);
  assert.match(text(await seite(mitFarm([FARM()], {}, { status: "keine" }))), /fand sich kein Muster/);
});

test("Farmen: jeder Platz sagt, wie sicher seine Droprate ist", async () => {
  const stand = { conui: "con-8", geprueft: { am: "2027-01-01", paare: 103, geaendert: 71, gezaehlt: 3, strittig: 51 } };
  const mit = async (geprueft) => text(await seite(mitFarm([FARM({}, { plaetze: [{ ...PLATZ, geprueft }, RUNDE] })], { stand }), "#/muster/farmen")).replace(/ (?=[gsc] )/g, "");
  let t = await mit(null);
  assert.match(t, /davon 30 Stück für 29g Droprate ungeprüft 200 gehen am Tag weg/);
  assert.match(t, /Droprate von Luft hier: ungeprüft, nur der Wert aus WoW Classic\. Auf WoW: Forever kann es deutlich weniger sein/);
  assert.match(t, /Nachgeprüft sind 103 Paare aus Gegner und Gegenstand \(Stand 01\.01\.2027\): 3 im Spiel selbst gezählt, 49 von zwei Zählungen bei Wowhead gedeckt .*, 51 strittig, .* Bei jedem Platz mit Gegnern steht/);
  assert.equal(t.match(/Droprate von/g).length, 1, "beim Bergbau steht nichts");
  t = await mit("strittig");
  assert.match(t, /für 29g Droprate strittig 200 gehen/);
  assert.match(t, /Droprate von Luft hier: strittig\. Zwei Zählungen von Spielern widersprechen sich; gerechnet ist die kleinere/);
  t = await mit("quelle");
  assert.match(t, /Droprate von Luft hier: geprüft\. Zwei Zählungen von Spielern stimmen überein\./);
  assert.match(t, /für 29g 200 gehen/, "in der Zeile steht nur, was unsicher ist");
  t = await mit("gezaehlt");
  assert.match(t, /Droprate von Luft hier: im Spiel selbst gezählt\./);
  assert.match(t, /für 29g 200 gehen/);
});

test("Farmen: ohne Urteil, ohne Vorschläge, alter Lauf ohne Farmen", async () => {
  let t = text(await seite(mitFarm([FARM({ urteil: null })], { status: "fehler", grund: "HTTP 529: <voll>", zusammenfassung: null }), "#/muster/farmen"));
  assert.match(t, /Diese Vorschläge hat Claude nicht beurteilt\. \(HTTP 529: &lt;voll&gt;\)/);
  assert.match(t, /Luft nicht beurteilt/);
  t = text(await seite(mitFarm([], { status: "keine", zusammenfassung: null }), "#/muster/farmen"));
  assert.match(t, /Gerade lohnt sich nichts/);
  assert.match(text(await seite(mitFarm([], { status: "keine", zusammenfassung: null, bergbau: 0 }), "#/muster/farmen")), /, ohne Bergbau\. .*Bergbau ist ausgeschaltet\./);
  t = text(await seite(mitFarm([], { status: "fehler", grund: "<kaputt>", zusammenfassung: null }), "#/muster/farmen"));
  assert.match(t, /Die Rechnung ist diesmal gescheitert \(&lt;kaputt&gt;\)/);
  assert.match(text(await seite(antwort([HAEUSER]), "#/muster/farmen")), /noch nichts zum Farmen gerechnet/);
});

test("Muster-Seite: Läufe nach den alten Regeln bleiben lesbar", async () => {
  const alt = (id, art, regel, x = {}) => ({ id, art, item: 4, name: "Traumblatt", urteil: "mittel", rang: 1, titel: null, ...x, daten: { haus: "Horde", preis: 3000, tage: 20, einbrueche: 13, regel, backtest: { handel: 10, gewonnen: 7, schnittGewinn: 500 }, liquiditaet: {} } });
  const t = text(await seite(antwort([alt("a", "einbruch", { unter: 0.7, verkaufNachStunden: [24, 48] }), alt("b", "uhrzeit", { kaufStunde: 5, verkaufStunde: 20 }, { urteil: "rauschen" })], { l: lauf({ pruefen: ["Einstellgebühr <prüfen>"] }) })));
  assert.match(t, /unter 70 % des Üblichen kaufen, nach 24–48 Stunden verkaufen \(13 Einbrüche\)/);
  assert.match(t, /1 als Zufall aussortiert/);
  assert.match(t, /Weitere Prüfungen Einstellgebühr &lt;prüfen&gt;/);
});
