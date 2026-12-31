// Tests für den Lauf der Musterauswertung (scripts/muster-analyse.mjs) gegen eine echte SQLite-Datenbank: die
// Beispieldaten (tests/fixtures/make-muster.mjs) kommen über /api/upload hinein wie vom Abruf, dann Auswahl der
// Gegenstände, ein Lauf ohne Claude, einer mit nachgebautem Client, trocken, Monatsbudget, Aufräumen, Bericht,
// GET /api/muster und der Aufruf von der Kommandozeile. Ohne Netz, ohne Schlüssel.
//   node --test tests/muster-analyse.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { D1 } from "../server/d1.mjs";
import worker, { SCHEMA, berlinDay } from "../src/worker.js";
import { analyse, waehleGegenstaende, waehleSpannen, fruehereUrteile, speichern, kostenBisher, bericht, geld, regelText, parseArgs, BEHALTEN_LAEUFE } from "../scripts/muster-analyse.mjs";
import { beispielScans, START } from "./fixtures/make-muster.mjs";

const DIR = mkdtempSync(join(tmpdir(), "muster-"));
const TOKEN = "test-token-0123456789-abcdefghij";
const PFAD = join(DIR, "auktionen.db");
// Jetzt, nicht die Zeit der Daten: /api/muster rechnet die Kosten der letzten 30 Tage ab der Uhr.
const JETZT = Math.max(START + 35 * 86400 + 3600, Math.floor(Date.now() / 1000));
let d1, env, db;

const api = (path, init = {}) => worker.fetch(new Request("https://x.test" + path, { ...init, headers: { Authorization: `Bearer ${TOKEN}`, ...init.headers } }), env);

before(async () => {
  d1 = new D1(PFAD);
  for (const sql of SCHEMA) await d1.prepare(sql).run();
  env = { DB: d1, AH_TOKEN: TOKEN };
  for (const { scan } of beispielScans()) {
    const res = await api("/api/upload", { method: "POST", body: JSON.stringify(scan) });
    assert.equal(res.status, 200, await res.text());
  }
  db = new DatabaseSync(PFAD);
});
after(() => {
  for (const k of kopien) k.close();
  db?.close();
  d1?.db.close();
  rmSync(DIR, { recursive: true, force: true });
});

// Eine Kopie der Datenbank, damit ein Lauf die Zählung der gespeicherten Läufe nicht verschiebt.
function kopie() {
  const ziel = join(DIR, `kopie-${kopie.n = (kopie.n ?? 0) + 1}.db`);
  db.prepare("VACUUM INTO ?").run(ziel);
  const k = new DatabaseSync(ziel);
  kopien.push(k);
  return k;
}
const kopien = [];
const HOUSES = () => db.prepare("SELECT id, key, kind FROM houses ORDER BY id").all();

function fakeClient({ kosten = { input_tokens: 10000, output_tokens: 3000 } } = {}) {
  const calls = [];
  return {
    calls,
    messages: { countTokens: async (p) => ({ input_tokens: Math.ceil(JSON.stringify(p.messages).length / 3) }) },
    beta: { messages: { stream: (p) => ({ async finalMessage() {
      calls.push(p);
      const daten = JSON.parse(p.messages[0].content.slice(p.messages[0].content.indexOf("{")));
      const bewertungen = daten.kandidaten.map((k, i) => ({ id: k.id, urteil: k.art === "wochentag" ? "schwach" : "stark",
        rang: daten.kandidaten.length - i, einschaetzung: `${k.gegenstand} wiederholt sich.`, risiko: "Wenig Tage." }));
      return { model: p.model, stop_reason: "end_turn", stop_details: null, usage: kosten,
        content: [{ type: "text", text: JSON.stringify({ zusammenfassung: "Vier Muster.", bewertungen }) }] };
    } }) } },
  };
}

test("waehleGegenstaende: die umsatzstärksten je Haus, zusammen für alle Häuser", () => {
  const bisTag = berlinDay(START + 34 * 86400), houses = HOUSES();
  assert.deepEqual([...waehleGegenstaende(db, { bisTag, houses })].sort(), [1001, 1002, 1003, 1004, 1005]);
  // Je Haus einer: Horde 1001 (5 g × 30 Angebote), neutral 1003 (der einzige).
  assert.deepEqual([...waehleGegenstaende(db, { bisTag, houses, maxJeHaus: 1 })].sort(), [1001, 1003]);
  // Ein Fenster ohne Tage wählt nichts.
  assert.equal(waehleGegenstaende(db, { bisTag: bisTag - 100, houses }).size, 0);
  // Nur die gewünschten Häuser zählen.
  assert.deepEqual([...waehleGegenstaende(db, { bisTag, houses: houses.filter((h) => h.kind === "Neutral") })], [1003]);
});

test("waehleSpannen: was in einem Haus dauerhaft billiger ist als im anderen, auch mit wenig Umsatz", () => {
  const bisTag = berlinDay(START + 34 * 86400), houses = HOUSES();
  assert.deepEqual([...waehleSpannen(db, { bisTag, houses })], [1003]); // neutral 2 g, Horde 3 g; die anderen gibt es nur einmal
  // Nach 5 % Gebühr bleiben 42,5 %, ohne sie wären es 50 %.
  assert.equal(waehleSpannen(db, { bisTag, houses, minEffekt: 0.4 }).size, 1);
  assert.equal(waehleSpannen(db, { bisTag, houses, minEffekt: 0.46 }).size, 0);
  assert.equal(waehleSpannen(db, { bisTag, houses: houses.slice(0, 1) }).size, 0); // ein Haus hat keine Spanne
});

test("analyse: ohne Claude, mit nachgebautem Client, trocken und mit erschöpftem Budget", async () => {
  const log = [];
  const ohne = await analyse({ db, jetzt: JETZT, ohneClaude: true, log: (t) => log.push(t) });
  assert.equal(ohne.lauf.status, "ohne-claude");
  assert.equal(ohne.lauf.id, 1);
  assert.equal(ohne.lauf.modell, null);
  const ids = ohne.muster.map((m) => m.id);
  // Die Horde lud zuerst hoch (Haus 1), das neutrale Haus danach (2).
  for (const id of ["wochentag-1-1001", "uhrzeit-1-1002", "haeuser-2-1003-Horde", "grenze-1-1004"]) {
    assert.ok(ids.includes(id), `${id} fehlt in ${ids}`);
  }
  assert.equal(ohne.lauf.scans, 35 * 24 * 2);
  assert.equal(ohne.lauf.info.tage, 35);
  assert.equal(ohne.muster.find((m) => m.id === "uhrzeit-1-1002").name, "Stundenerz");
  assert.deepEqual(ohne.lauf.info.haeuser.sort(), ["Horde", "Neutral"]);
  assert.equal(ohne.lauf.info.wochentagAb, undefined, "35 Tage reichen für Wochentage");
  assert.match(log.join("\n"), /1680 Scans, 35 Tage/);
  // Nur die Horde: keine Spannen, das neutrale Haus wird nicht gelesen.
  const horde = await analyse({ db, jetzt: JETZT, ohneClaude: true, trocken: true, haeuser: ["Horde"] });
  assert.equal(horde.lauf.scans, 35 * 24);
  assert.equal(horde.muster.some((m) => m.art === "haeuser"), false);
  await assert.rejects(analyse({ db, jetzt: JETZT, ohneClaude: true, trocken: true, haeuser: ["Alliance"] }), /Keins der Häuser Alliance/);
  // Kurze Fenster sagen, ab wann es Wochentage gibt.
  const kurz = await analyse({ db, jetzt: JETZT, ohneClaude: true, trocken: true, tage: 20 });
  assert.equal(kurz.lauf.info.wochentagAb, 28);

  const client = fakeClient();
  const mit = await analyse({ db, jetzt: JETZT, client });
  assert.equal(mit.lauf.status, "ok", mit.lauf.info.grund);
  assert.equal(mit.lauf.id, 2);
  assert.equal(mit.lauf.modell, "claude-sonnet-5-5");
  assert.equal(client.calls.length, 1);
  assert.ok(Math.abs(mit.lauf.kosten - 0.05) < 1e-9); // 10000 · 2 $ + 3000 · 10 $ je Million
  assert.equal(mit.lauf.zusammenfassung, "Vier Muster.");
  assert.equal(mit.lauf.info.versuche, 1);
  // Sortiert nach Claudes Rang (der Client dreht die Reihenfolge um).
  assert.deepEqual(mit.muster.map((m) => m.rang), [...mit.muster.map((m) => m.rang)].sort((a, b) => a - b));
  assert.equal(mit.muster[0].id, ohne.muster.at(-1).id);
  assert.ok(mit.muster.every((m) => /wiederholt sich/.test(m.erklaerung) && m.risiko && m.titel === null && m.handlung === null));
  assert.equal(mit.lauf.pruefen.length, 0);
  assert.ok(kostenBisher(db, JETZT) > 0.049);

  // Der nächste Lauf nennt Claude, was es früher über dasselbe Muster sagte (Lauf 1 hatte kein Urteil).
  const f = fruehereUrteile(db);
  assert.equal(f.laeufe, 2);
  assert.equal(f.gesehen.get("grenze-1-1004"), 2);
  assert.match(f.urteile.get("grenze-1-1004").join(), /^\d\d\.\d\d\. stark$/);
  const danach = fakeClient();
  await analyse({ db: kopie(), jetzt: JETZT, client: danach });
  const daten = JSON.parse(danach.calls[0].messages[0].content.replace(/^[^{]*/, ""));
  const gr = daten.kandidaten.find((k) => k.id === "grenze-1-1004");
  assert.match(gr.frueher.join(), /stark/);
  assert.equal(gr.gesehen, "2 von 2");
  assert.equal(gr.preise.kaufenBis_g, 2.4);
  assert.deepEqual(Object.keys(gr.erreicht), ["tage", "von", "stunden"]);
  assert.equal(gr.erreicht.von, 14);
  assert.equal("profil" in gr, false);

  const trocken = await analyse({ db, jetzt: JETZT, client: fakeClient(), trocken: true });
  assert.equal(trocken.lauf.status, "trocken");
  assert.equal(trocken.lauf.id, undefined);
  assert.ok(trocken.lauf.info.schlimmsterFall > 0 && trocken.lauf.info.schlimmsterFall <= 0.6);
  assert.equal(db.prepare("SELECT count(*) AS n FROM muster_laeufe").get().n, 2);

  const knapp = fakeClient();
  const budget = await analyse({ db, jetzt: JETZT, client: knapp, monatMax: 0.05 });
  assert.equal(budget.lauf.status, "budget");
  assert.equal(knapp.calls.length, 0);
  assert.equal(budget.lauf.kosten, 0);
  assert.equal(budget.lauf.id, 3);
  // Kein Zugang: der Fehler steht im Lauf, gespeichert wird trotzdem (mit den Kandidaten ohne Urteil).
  const kaputt = { messages: { countTokens: async () => { throw Object.assign(new Error("invalid x-api-key"), { status: 401 }); } } };
  const fehler = await analyse({ db, jetzt: JETZT, client: kaputt });
  assert.equal(fehler.lauf.status, "fehler");
  assert.match(fehler.lauf.info.grund, /HTTP 401/);
  assert.ok(fehler.muster.length > 0 && fehler.muster.every((m) => m.urteil === null));
});

test("GET /api/muster: neuester Lauf, ein bestimmter, je Gegenstand, unbekannter", async () => {
  const res = await api("/api/muster");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.lauf.id, 4);
  assert.deepEqual(body.laeufe.map((l) => l.id), [4, 3, 2, 1]);
  assert.ok(Math.abs(body.monat - 0.05) < 1e-9);
  const zwei = await (await api("/api/muster?lauf=2")).json();
  assert.equal(zwei.lauf.status, "ok");
  assert.deepEqual(zwei.lauf.pruefen, []);
  assert.equal(zwei.lauf.info.tage, 35);
  assert.equal(zwei.muster[0].rang, 1);
  assert.equal(typeof zwei.muster[0].daten.regel, "object");
  assert.ok(zwei.muster.some((m) => m.name === "Häuserleder"));
  // Die Preise von jetzt aus dem neuesten Scan jedes Hauses: [Preis, Stück, Angebote], nur für diese Gegenstände.
  assert.deepEqual(Object.keys(zwei.jetzt).sort(), ["Horde", "Neutral"]);
  assert.equal(zwei.jetzt.Horde.at, START + (35 * 24 - 1) * 3600);
  const letzter = beispielScans().filter((s) => s.house.kind === "Horde").at(-1).scan.items.find((r) => r[0] === 1003);
  assert.deepEqual(zwei.jetzt.Horde.preise[1003], letzter.slice(3, 6));
  assert.deepEqual(Object.keys(zwei.jetzt.Neutral.preise), ["1003"]);
  const item = await (await api("/api/muster?item=1003")).json();
  assert.deepEqual(item.muster.map((m) => [m.lauf, m.id]), [[4, "haeuser-2-1003-Horde"]]);
  assert.deepEqual([Object.keys(item.jetzt.Horde.preise), Object.keys(item.jetzt.Neutral.preise)], [["1003"], ["1003"]]);
  assert.deepEqual(await (await api("/api/muster?item=424242")).json(), { muster: [], jetzt: {} });
  // Preise nur aus den Häusern, in denen das Muster handelt: 1002 kennt nur die Horde.
  assert.deepEqual(Object.keys((await (await api("/api/muster?item=1002")).json()).jetzt), ["Horde"]);
  assert.equal((await api("/api/muster?lauf=999")).status, 404);
  // Ein Gegenstand, den nur ein älterer Lauf hatte, zeigt nichts: Alte Grenzen gehören nicht zu Preisen von jetzt.
  db.prepare("INSERT INTO muster (lauf, id, art, house, item, platz, daten) VALUES (3, 'alt', 'uhrzeit', 1, 777, 9, '{}')").run();
  assert.deepEqual((await (await api("/api/muster?item=777")).json()).muster, []);
  db.prepare("DELETE FROM muster WHERE item = 777").run();
  // Ohne Anmeldung nichts.
  assert.equal((await worker.fetch(new Request("https://x.test/api/muster"), env)).status, 401);
});

test("speichern: es bleiben die letzten Läufe", () => {
  const lauf = { at: JETZT, von: START, bis: JETZT, scans: 0, status: "keine", modell: null, kosten: 0, tokens_ein: null, tokens_aus: null,
    zusammenfassung: null, pruefen: [], info: {} };
  const muster = [{ id: "x", art: "uhrzeit", house: 2, item: 1, platz: 1, urteil: null, rang: null, titel: null, erklaerung: null, handlung: null, risiko: null, daten: {} }];
  // 62 Läufe von vor 40 Tagen, dann einer von jetzt: Von den alten bleiben die letzten 59.
  const vorher = kostenBisher(db, JETZT);
  assert.ok(vorher > 0.049);
  for (let i = 0; i < BEHALTEN_LAEUFE + 2; i++) speichern(db, { ...lauf, at: JETZT - 40 * 86400 }, muster);
  const id = speichern(db, lauf, muster);
  const ids = db.prepare("SELECT id FROM muster_laeufe ORDER BY id").all().map((r) => r.id);
  // Die ersten vier sind aus den letzten 31 Tagen: Sie bleiben, damit ihre Kosten im Monatsbudget zählen.
  assert.deepEqual(ids, [1, 2, 3, 4, ...Array.from({ length: BEHALTEN_LAEUFE }, (_, i) => id - BEHALTEN_LAEUFE + 1 + i)]);
  assert.equal(kostenBisher(db, JETZT), vorher);
  assert.equal(db.prepare("SELECT count(*) AS n FROM muster WHERE lauf NOT IN (SELECT id FROM muster_laeufe)").get().n, 0);
});

test("bericht, geld, regelText, parseArgs", async () => {
  assert.equal(geld(12345), "1g 23s 45c");
  assert.equal(geld(10000), "1g");
  assert.equal(geld(0), "0c");
  assert.equal(geld(-250), "−2s 50c");
  const ohne = await analyse({ db, jetzt: JETZT, ohneClaude: true, trocken: true });
  const text = bericht(ohne);
  assert.match(text, /^# Musterauswertung /);
  assert.match(text, /Backtest \(walk-forward\): \d+ Käufe/);
  assert.match(text, /Häuserleder \(1003\) · neutral kaufen, Horde verkaufen/);
  assert.match(text, /Menge: im Kaufhaus 80 Stück in 20 Angeboten[^;\n]*; im Verkaufshaus 100 Stück in 25 Angeboten, etwa 48 Stück je Tag weg/);
  assert.match(text, /Menge: 300 Stück in 40 Angeboten/, "Stundenerz: nur ein Haus");
  assert.match(text, /\d+ unter 10 % Vorteil, /);
  assert.match(text, /Grenze an \d+ von 14 Tagen erreicht, etwa 20 Stunden am Stück/);
  assert.match(text, /Ohne Claude/);
  const uz = ohne.muster.find((m) => m.art === "uhrzeit");
  assert.equal(regelText(uz), "Horde: 4–8 Uhr kaufen, 18–22 Uhr verkaufen");
  assert.match(regelText(ohne.muster.find((m) => m.art === "grenze")), /^Horde: bis 2g 40s kaufen, ab 2g 77s 9\dc verkaufen$/);
  // Alte Läufe (bis 12/2026) bleiben lesbar.
  assert.equal(regelText({ art: "uhrzeit", daten: { haus: "Horde", regel: { kaufStunde: 5, verkaufStunde: 20 } } }), "Horde: um 05 Uhr kaufen, um 20 Uhr verkaufen");
  assert.equal(regelText({ art: "einbruch", daten: { haus: "Horde", einbrueche: 13, regel: { unter: 0.7 } } }), "Horde: unter 70 % des Üblichen kaufen, nach 24–48 Stunden verkaufen (13 Einbrüche)");
  assert.equal(regelText({ art: "nachfrage", daten: { haus: "Horde", regel: { vonStunde: 18, bisStunde: 22, anteil: 0.8 } } }), "Horde: 80 % der Käufe zwischen 18 Uhr und 22 Uhr");

  const o = parseArgs([], {});
  assert.equal(o.db, "/var/lib/wow-auktionen/auktionen.db");
  assert.deepEqual([o.tage, o.maxJeHaus, o.maxKosten, o.monatMax, o.modell], [91, 200, 0.6, 10, "claude-sonnet-5-5"]);
  const p = parseArgs(["--db", "x.db", "--tage", "7", "--wenig-daten", "--trocken"], { MUSTER_MAX_KOSTEN: "0.2", MUSTER_MONAT_MAX: "kaputt" });
  assert.deepEqual([p.db, p.tage, p.wenigDaten, p.trocken, p.maxKosten, p.monatMax], ["x.db", 7, true, true, 0.2, 10]);
  assert.deepEqual(o.haeuser, ["Horde", "Neutral"]);
  assert.deepEqual(parseArgs([], { MUSTER_HAEUSER: "Alliance, Neutral" }).haeuser, ["Alliance", "Neutral"]);
  assert.deepEqual(parseArgs(["--haeuser", "Horde"], { MUSTER_HAEUSER: "Alliance" }).haeuser, ["Horde"]);
  assert.throws(() => parseArgs(["--haeuser", "Mond"], {}), /Mond \(erlaubt: Alliance, Horde, Neutral\)/);
  assert.throws(() => parseArgs(["--haeuser", ","], {}), /leer/);
  assert.throws(() => parseArgs(["--tage"], {}), /braucht einen Wert/);
  assert.throws(() => parseArgs(["--tage", "x"], {}), /Zahl/);
  assert.throws(() => parseArgs(["--egal"], {}), /Unbekannter/);
  assert.throws(() => parseArgs([], { MUSTER_MODELL: "gpt" }), /kein Preis/);
});

test("Kommandozeile: --trocken --ohne-claude schreibt Bericht und JSON und speichert nichts, --ohne-claude speichert einen Lauf", () => {
  const skript = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "muster-analyse.mjs");
  const env = { ...process.env, ANTHROPIC_API_KEY: "", MUSTER_TAGE: "91" };
  const lauf = (...args) => spawnSync(process.execPath, [skript, "--db", PFAD, ...args], { env, encoding: "utf8", timeout: 120000 });
  const vorher = db.prepare("SELECT count(*) AS n, max(id) AS id FROM muster_laeufe").get();
  const md = join(DIR, "bericht.md"), json = join(DIR, "lauf.json");
  let r = lauf("--trocken", "--ohne-claude", "--bericht", md, "--json", json);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(readFileSync(md, "utf8"), /^# Musterauswertung /);
  assert.ok(JSON.parse(readFileSync(json, "utf8")).muster.length > 0);
  assert.deepEqual(db.prepare("SELECT count(*) AS n, max(id) AS id FROM muster_laeufe").get(), vorher, "trocken: nichts gespeichert");
  r = lauf("--ohne-claude");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`Lauf ${vorher.id + 1} gespeichert`));
  r = lauf("--egal");
  assert.equal(r.status, 1, "ein falscher Schalter: Exitcode 1");
  assert.match(r.stderr, /Unbekannter Schalter --egal/);
});
