// Tests für die Addon-Daten (src/addon.js, GET /api/addon-data) nach dem Vertrag von conUI (Format 1,
// docs/wiki/auction-market-data.md im conUI-Repo): ein Prüfer für die Datei (Kopf- und Endzeile, Häuser, Zeilen,
// Zeichensatz, Hausschlüssel), angewendet auf die Beispieldatei des Vertrags, conUI's make_sample.py (3cfcc20, --items 6
// --seed 3 --at 1796900000: tests/fixtures/marketdata-sample.lua), eine Renderer-Ausgabe mit Randfällen
// und unsere Ausgabe aus der Datenbank; die Angriffs- und Formfehler-Dateien in tests/fixtures/marketdata-bad (dieselben
// prüft tests/uploader.test.ps1 gegen den Uploader) muss er ablehnen; die Tage in UTC (auch 22–24 Uhr UTC, wenn Berlin schon den nächsten Tag hat); Rechte,
// ETag/304 und Cache. Ohne Netz.
//   npm test
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "../server/d1.mjs";
import worker, { SCHEMA, berlinDay } from "../src/worker.js";
import { buildAddonData, renderAddonLua, itemLine, luaString, addonEtag, byteCompare, ADDON_KEY, hintLine } from "../src/addon.js";
import { renderFixture, hintsFixture, badFiles } from "./fixtures/make-marketdata.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const TOKEN = "test-token-0123456789-abcdefghij", FRIEND = "freund-token-0123456789-abcdefghij";
const DIR = mkdtempSync(join(tmpdir(), "addon-"));
after(() => rmSync(DIR, { recursive: true, force: true }));

// ---------------------------------------------------------------------------
// Prüfer nach dem Vertrag
// ---------------------------------------------------------------------------
// Gibt { etag, made, days, houses: [{ key, at, day, items, lines: [[id, price, units, offers, d...]] }] } zurück
// oder wirft mit dem Grund.
// strict: auch „d0 enthält den letzten Scan“ (d0 da und ≤ Preis, wenn es einen Preis gibt).
// Ein Buffer wird als latin1 gelesen (jedes Byte ein Zeichen), damit auch BOM und UTF-8 auffallen.
function checkContract(input, { strict = true } = {}) {
  const text = Buffer.isBuffer(input) ? input.toString("latin1") : input;
  assert.ok(text.endsWith("\n"), "ends with a line break");
  assert.match(text, /^[\t\n\x20-\x7e]*$/, "printable ASCII, tab and LF only (no BOM, no NUL, no CR)");
  const all = text.slice(0, -1).split("\n");
  const head = all[0].match(/^-- EldoUI_MarketData 1 ([A-Za-z0-9._-]+)$/);
  assert.ok(head, "first line: " + all[0]);
  assert.notEqual(head[1], "placeholder");
  assert.equal(all.at(-1), "-- end", "last line");
  const body = text.slice(text.indexOf("\nEldoUI_MarketData = {") + 1);
  const top = body.match(/^EldoUI_MarketData = \{\n\tversion = 1,\n\tmade = (\d+),\n\tdays = (\d+),\n\thouses = \{\n/);
  assert.ok(top, "table head");
  const days = Number(top[2]);
  assert.equal(days, 14);
  let rest = body.slice(top[0].length);
  const houses = [];
  for (;;) {
    const h = rest.match(/^\t\t\{ key = "([^"\\\n]*)", at = (0|[1-9]\d*), day = (0|[1-9]\d*), items = (0|[1-9]\d*), data = \[\[\n([0-9,\n]*)\]\] \},\n/);
    if (!h) break;
    const [, key, at, day, items, data] = h;
    assert.equal(Number(day), Math.floor(Number(at) / 86400), "day = floor(at / 86400)");
    if (houses.length) assert.ok(byteCompare(houses.at(-1).key, key) < 0, "houses sorted by key, each once");
    assert.match(key, ADDON_KEY, key);
    assert.ok(data === "" || data.endsWith("\n"), "each line ends with a line break");
    const lines = data === "" ? [] : data.slice(0, -1).split("\n");
    assert.equal(lines.length, Number(items), `items = ${items} for ${key}`);
    let last = 0;
    const parsed = lines.map((line) => {
      assert.match(line, /^[0-9]+,[0-9]*,[0-9]*,[0-9]*(,[0-9]*)*$/, line);
      assert.ok(line.length <= 200, "at most 200 characters");
      const f = line.split(",");
      for (const x of f) assert.match(x, /^(0|[1-9]\d*)?$/, "decimal without leading zeros: " + line);
      if (strict && f[1] !== "") assert.ok(f.length > 4 && f[4] !== "" && Number(f[4]) <= Number(f[1]), "d0 includes the last scan: " + line);
      assert.ok(f[1] !== "" || f.length > 4, "no line without price and without daily lows: " + line);
      assert.ok(f.length <= 4 + days, "at most `days` daily lows: " + line);
      assert.ok(f.length === 4 || f.at(-1) !== "", "no empty field at the end: " + line);
      assert.ok(f[1] !== "" || (f[2] === "" && f[3] === ""), "units and offers empty with an empty price: " + line);
      const id = Number(f[0]);
      assert.ok(id > last, "ids ascending and unique");
      assert.notEqual(id, 82800, "no caged pets");
      last = id;
      return f.map((x) => (x === "" ? null : Number(x)));
    });
    houses.push({ key, at: Number(at), day: Number(day), items: Number(items), lines: parsed });
    rest = rest.slice(h[0].length);
  }
  assert.ok(rest.startsWith("\t},\n"), "houses end");
  rest = rest.slice("\t},\n".length);
  // Freiwillig: der Hinweis-Block (?hints=1), je Haus Zeilen id,art,a,b,urteil,gewinn.
  let hints = null;
  if (rest.startsWith("\thints = {\n")) {
    hints = [];
    rest = rest.slice("\thints = {\n".length);
    for (;;) {
      const h = rest.match(/^\t\t\{ key = "([^"\\\n]*)", run = (0|[1-9]\d*), data = \[\[\n([0-9,\n]*)\]\] \},\n/);
      if (!h) break;
      const [, key, run, data] = h;
      assert.match(key, ADDON_KEY, key);
      if (hints.length) assert.ok(byteCompare(hints.at(-1).key, key) < 0, "hint houses sorted by key, each once");
      const lines = data === "" ? [] : data.slice(0, -1).split("\n");
      for (const line of lines) assert.match(line, /^[1-9]\d*,[1-5],(0|[1-9]\d*),(0|[1-9]\d*),[1-3],(0|[1-9]\d*)?$/, line);
      hints.push({ key, run: Number(run), lines: lines.map((l) => l.split(",").map((x) => (x === "" ? null : Number(x)))) });
      rest = rest.slice(h[0].length);
    }
    assert.ok(rest.startsWith("\t},\n"), "hints end");
    rest = rest.slice("\t},\n".length);
  }
  assert.equal(rest, "}\n-- end\n", "table end");
  return { etag: head[1], made: Number(top[1]), days, houses, hints };
}

test("contract check: the renderer fixture and conUI's sample pass, every file in marketdata-bad does not; the files match the generator", () => {
  const render = readFileSync(join(HERE, "fixtures", "marketdata-render.lua"));
  assert.equal(Buffer.compare(Buffer.from(renderFixture(), "latin1"), render), 0, "marketdata-render.lua is up to date");
  const r = checkContract(render);
  assert.deepEqual(r.houses.map((h) => h.items), [3, 0, 1]);
  assert.equal(r.hints, null);
  // Mit Hinweisen: dieselben Häuser byte für byte, danach der Block; das Haus ohne Hinweise fehlt darin.
  const hinted = readFileSync(join(HERE, "fixtures", "marketdata-hints.lua"));
  assert.equal(Buffer.compare(Buffer.from(hintsFixture(), "latin1"), hinted), 0, "marketdata-hints.lua is up to date");
  const rh = checkContract(hinted);
  assert.deepEqual(rh.houses, r.houses);
  assert.deepEqual(rh.hints.map((h) => [h.key, h.lines.length]), [["Mal'Ganis.EU - Alliance", 4], ["Region-PvE - Neutral", 1]]);
  assert.deepEqual(rh.hints[0].lines[1], [1, 5, 18, 22, 2, null]);
  assert.equal(hinted.toString("latin1").slice(0, hinted.indexOf("\thints = {")), render.toString("latin1").replace("md1-14-42", "md1-14-42-h7").replace(/\}\n-- end\n$/, ""));
  // conUI's make_sample.py (conUI 3cfcc20: d0 = min(d0, Preis), keine Kommentarzeile): strikt gültig.
  const sample = checkContract(readFileSync(join(HERE, "fixtures", "marketdata-sample.lua")));
  assert.deepEqual([sample.etag, sample.houses.length, sample.houses[0].items], ["sample-3", 3, 6]);
  const bad = badFiles();
  const dir = join(HERE, "fixtures", "marketdata-bad");
  assert.deepEqual(readdirSync(dir).sort(), Object.keys(bad).map((n) => n + ".lua").sort(), "node tests/fixtures/make-marketdata.mjs");
  for (const [name, bytes] of Object.entries(bad)) {
    assert.equal(Buffer.compare(readFileSync(join(dir, name + ".lua")), bytes), 0, name + ".lua is up to date");
    assert.throws(() => checkContract(bytes), undefined, name);
  }
  assert.ok(Object.keys(bad).length >= 25);
});

test("renderAddonLua: the contract's example (example.lua) byte for byte", () => {
  const fixture = readFileSync(join(HERE, "fixtures", "marketdata-example.lua"));
  const lua = renderAddonLua({ made: 1765400520, days: 14, houses: [
    { key: "Region-PvE - Horde", at: 1765400400, day: 20432, items: [
      { id: 2589, price: 120, units: 500, offers: 12, lows: [110, 130, null, 125] },
      { id: 2772, price: null, units: null, offers: null, lows: [null, 900, 950] },
      { id: 14047, price: 30000, units: 4, offers: 2, lows: [29000, 40000, 42000, 41000, 40000, 39000] },
    ] },
    { key: "Region-PvE - Neutral", at: 1765396800, day: 20432, items: [{ id: 2589, price: 150, units: 40, offers: 2, lows: [150, 160, 155] }] },
  ] }, "example");
  assert.equal(Buffer.compare(Buffer.from(lua, "utf8"), fixture), 0, "\n" + lua);
  checkContract(lua);
  checkContract(fixture);
});

// ---------------------------------------------------------------------------
// Daten
// ---------------------------------------------------------------------------
async function freshDb(name) {
  const db = new D1(join(DIR, name));
  await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
  return db;
}
const scanText = (house, kind, at, items) => JSON.stringify({ v: 1, house, kind, at, listings: items.length, items });
const insertScan = (db, house, key, kind, at, items) =>
  db.prepare("INSERT INTO scans (house, at, listings, items, data) VALUES (?1, ?2, ?3, ?4, ?5)").bind(house, at, items.length, items.length, scanText(key, kind, at, items)).run();
const insertDaily = (db, rows) => Promise.all(rows.map(([item, house, day, low]) =>
  db.prepare("INSERT INTO daily VALUES (?1, ?2, ?3, ?4, ?4, 1, 1, 1)").bind(item, house, day, low).run()));

// 2.10.2026 10:00 UTC (12:00 Berlin): der Berliner Tag und der UTC-Tag sind dieselbe Zahl.
const AT = Date.UTC(2026, 9, 2, 10) / 1000;
const DAY = Math.floor(AT / 86400);

async function sampleDb(name) {
  const db = await freshDb(name);
  await db.exec(`INSERT INTO houses (id, key, kind) VALUES (1, 'Region-PvE - Horde', 'Horde'), (2, 'Region-PvE - Neutral', 'Neutral'), (3, 'Region-PvE - Alliance', 'Alliance')`);
  // Horde: zwei Scans, der neuere zählt; mit Haustier und großer Zahl. Neutral: ein Scan. Allianz: keiner.
  await insertScan(db, 1, "Region-PvE - Horde", "Horde", AT - 86400, [[2589, null, null, 99, 1, 1]]);
  await insertScan(db, 1, "Region-PvE - Horde", "Horde", AT, [[2589, null, null, 40, 30, 3], [19019, null, null, 3e12, 1, 1], [82800, null, null, 5, 1, 1]]);
  await insertScan(db, 2, "Region-PvE - Neutral", "Neutral", AT - 3600, [[2589, null, null, 35, 5, 1]]);
  // daily: Horde 2589 heute, vorgestern und vor 20 Tagen (zu alt); 4711 nur in daily; 82800 (Haustier) in daily.
  await insertDaily(db, [[2589, 1, DAY, 40], [2589, 1, DAY - 2, 38], [2589, 1, DAY - 20, 10], [4711, 1, DAY - 1, 500], [82800, 1, DAY, 5], [2589, 2, DAY, 35]]);
  await db.exec("INSERT INTO items (id, name, quality) VALUES (2589, 'Leinenstoff', 1)");
  return db;
}

test("buildAddonData: latest scan per house, 14 UTC days, no houses without a scan, no pets", async () => {
  const db = await sampleDb("daten.db");
  const d = await buildAddonData(db, { now: AT + 60 });
  assert.deepEqual(d.houses.map((h) => [h.key, h.at, h.day]), [["Region-PvE - Horde", AT, DAY], ["Region-PvE - Neutral", AT - 3600, DAY]], "no Alliance (no scan)");
  const byId = Object.fromEntries(d.houses[0].items.map((it) => [it.id, it]));
  assert.deepEqual(Object.keys(byId).map(Number), [2589, 4711, 19019], "no 82800");
  assert.deepEqual([byId[2589].price, byId[2589].units, byId[2589].offers], [40, 30, 3], "from the newest scan");
  assert.deepEqual(byId[2589].lows.slice(0, 3), [40, null, 38]);
  assert.ok(!byId[2589].lows.includes(10), "older than 14 days left out");
  assert.equal(byId[19019].price, 3e12);
  assert.deepEqual(byId[19019].lows.slice(0, 2), [3e12, null], "no daily row: d0 is the scan's price");
  assert.deepEqual([byId[4711].price, byId[4711].lows[1]], [null, 500]);
  assert.equal(itemLine(byId[2589]), "2589,40,30,3,40,,38");
  assert.equal(itemLine(byId[4711]), "4711,,,,,500");
  assert.equal(itemLine(byId[19019]), "19019,3000000000000,1,1,3000000000000", "d0 includes the last scan");
  db.close();
});

test("days: between 22 and 24 h UTC (Berlin already on the next day) the newest Berlin row goes into d0, nothing after day", async () => {
  const db = await freshDb("tage.db");
  await db.exec("INSERT INTO houses (id, key, kind) VALUES (1, 'Region-PvE - Horde', 'Horde')");
  // 10.12.2026 23:30 UTC = 11.12. 00:30 Berlin.
  const at = Date.UTC(2026, 11, 10, 23, 30) / 1000;
  const utcDay = Math.floor(at / 86400);
  assert.equal(berlinDay(at), utcDay + 1, "Berlin is a day ahead");
  await insertScan(db, 1, "Region-PvE - Horde", "Horde", at, [[2589, null, null, 30, 5, 1]]);
  // Berliner Zeilen: 11.12. (der Scan von 23:30 UTC) 30, 10.12. 45, 9.12. 50. Eine Zeile zwei Tage voraus gibt es nicht
  // zu sehen (sie wäre nach day).
  await insertDaily(db, [[2589, 1, utcDay + 1, 30], [2589, 1, utcDay, 45], [2589, 1, utcDay - 1, 50], [2589, 1, utcDay + 2, 1]]);
  const d = await buildAddonData(db, { now: at + 60 });
  const h = d.houses[0];
  assert.equal(h.day, utcDay, "day is the UTC day of at");
  assert.equal(h.day, Math.floor(h.at / 86400));
  assert.deepEqual(h.items[0].lows.slice(0, 3), [30, 50, null], "d0 = min(Berlin 10.12. and 11.12.), d1 = 9.12.");
  assert.ok(!h.items[0].lows.includes(1), "nothing from after day");
  // Zur Kontrolle tagsüber: keine Verschiebung.
  const noon = Date.UTC(2026, 11, 10, 12) / 1000;
  assert.equal(berlinDay(noon), Math.floor(noon / 86400));
  db.close();
});

test("renderAddonLua: the file follows the contract (head, end, houses, lines, characters)", async () => {
  const db = await sampleDb("render.db");
  const tag = addonEtag(7);
  const lua = renderAddonLua(await buildAddonData(db, { now: AT + 60 }), tag);
  const r = checkContract(lua);
  assert.equal(lua.split("\n")[1], "EldoUI_MarketData = {", "no comment lines");
  assert.equal(r.etag, tag);
  assert.deepEqual([r.made, r.days], [AT + 60, 14]);
  assert.deepEqual(r.houses.map((h) => [h.key, h.items]), [["Region-PvE - Horde", 3], ["Region-PvE - Neutral", 1]]);
  assert.deepEqual(r.houses[0].lines[0], [2589, 40, 30, 3, 40, null, 38]);
  assert.doesNotMatch(lua, /Leinenstoff/, "no names");
  // Ein Schlüssel außerhalb von ADDON_KEY kommt nie in die Datei.
  assert.throws(() => renderAddonLua({ made: 1, days: 14, houses: [{ key: 'Region-"X" - Horde', at: 1, day: 0, items: [] }] }, "t"), /Hausschl/);
  assert.equal(luaString("Région"), '"R\\195\\169gion"', "ASCII only: UTF-8 bytes as \\ddd");
  assert.throws(() => renderAddonLua({ made: 1, days: 14, houses: [] }, '"md1"'), /Tag/);
  assert.equal(luaString("a\nb"), '"a\\010b"');
  // Leere Datenbank: eine gültige Datei ohne Häuser (aber nicht der Platzhalter).
  assert.deepEqual(checkContract(renderAddonLua({ made: 1, days: 14, houses: [] }, "leer")).houses, []);
  db.close();
});

// ---------------------------------------------------------------------------
// Endpunkt
// ---------------------------------------------------------------------------
test("GET /api/addon-data: full and read access (bearer and cookie), 401 without; ETag in the head and for 304; new scans only", async () => {
  const db = await sampleDb("endpunkt.db");
  const env = { AH_TOKEN: TOKEN, LESE_TOKENS: `Freund:${FRIEND}`, DB: db };
  const get = (headers = {}) => worker.fetch(new Request("https://x.test/api/addon-data", { headers }), env);
  assert.equal((await get()).status, 401);
  const full = await get({ Authorization: `Bearer ${TOKEN}` });
  assert.equal(full.status, 200);
  assert.match(full.headers.get("content-type"), /text\/plain/);
  const etag = full.headers.get("etag");
  const body = await full.text();
  assert.equal(`"${checkContract(body).etag}"`, etag, "the same ETag as in the first line");
  assert.equal((await get({ Authorization: `Bearer ${FRIEND}` })).status, 200, "read token as bearer");
  const login = await worker.fetch(new Request("https://x.test/api/login", { method: "POST", body: JSON.stringify({ token: FRIEND }) }), env);
  const viaCookie = await get({ Cookie: login.headers.get("set-cookie").split(";")[0] });
  assert.equal(viaCookie.status, 200, "read cookie");
  assert.equal(await viaCookie.text(), body, "same text from the cache");
  const not = await get({ Authorization: `Bearer ${TOKEN}`, "If-None-Match": etag });
  assert.deepEqual([not.status, await not.text()], [304, ""]);
  // Namen ändern die Datei nicht (sie steht ohne Namen).
  await db.exec("UPDATE items SET name = 'Anders' WHERE id = 2589");
  assert.equal((await get({ Authorization: `Bearer ${TOKEN}`, "If-None-Match": etag })).status, 304);
  // Ein neuer Scan schon.
  await insertScan(db, 3, "Region-PvE - Alliance", "Alliance", AT + 60, [[2589, null, null, 50, 2, 1]]);
  const scanned = await get({ Authorization: `Bearer ${TOKEN}`, "If-None-Match": etag });
  assert.equal(scanned.status, 200);
  assert.notEqual(scanned.headers.get("etag"), etag);
  const r = checkContract(await scanned.text());
  assert.deepEqual(r.houses.map((h) => h.key), ["Region-PvE - Alliance", "Region-PvE - Horde", "Region-PvE - Neutral"]);
  assert.deepEqual(r.houses[0].lines, [[2589, 50, 2, 1, 50]], "d0 includes the last scan");
  db.close();
});

test("hintLine: each kind of pattern as digits and commas; noise, unjudged and broken ones give none", () => {
  const m = (art, regel, extra = {}) => ({ art, item: 2589, urteil: "stark", daten: { regel, backtest: { schnittGewinn: 1234 }, ...extra } });
  assert.equal(hintLine(m("wochentag", { kaufTag: 1, verkaufTag: 5 })), "2589,1,2,6,1,1234");
  assert.equal(hintLine(m("uhrzeit", { kaufStunde: 5, verkaufStunde: 20 })), "2589,2,5,20,1,1234");
  assert.equal(hintLine(m("haeuser", { kaufHaus: "Neutral", verkaufHaus: "Horde" }, { traegt: 0.857 })), "2589,3,2,86,1,1234");
  assert.equal(hintLine(m("einbruch", { unter: 0.7, verkaufNachStunden: [24, 48] })), "2589,4,70,24,1,1234");
  // grenze (seit 12/2026) nutzt dieselbe Art: Grenze als Anteil am Üblichen, übliche Haltezeit in Stunden, in den Grenzen des Vertrags.
  const grenze = (preise, haltenTage, extra = {}) => hintLine(m("grenze", { maxTage: 7 }, { preise, haltenTage, ...extra }));
  assert.equal(grenze({ kaufenBis: 24000, ueblich: 40000 }, 1.5), "2589,4,60,36,1,1234");
  assert.equal(grenze({ kaufenBis: 24000, ueblich: 40000 }, 1.5, { gewinn: 900 }), "2589,4,60,36,1,1234", "profit is the mean of the past days, as the contract says");
  assert.equal(grenze({ kaufenBis: 50000, ueblich: 40000 }, 30), "2589,4,99,168,1,1234");
  assert.equal(grenze({ kaufenBis: 24000 }, 1), null);
  assert.equal(hintLine({ ...m("nachfrage", { vonStunde: 22, bisStunde: 2 }), urteil: "mittel", daten: { regel: { vonStunde: 22, bisStunde: 2 }, backtest: null } }), "2589,5,22,2,2,");
  assert.equal(hintLine({ ...m("uhrzeit", { kaufStunde: 5, verkaufStunde: 20 }), daten: { regel: { kaufStunde: 5, verkaufStunde: 20 }, backtest: { schnittGewinn: -50 } } }), "2589,2,5,20,1,");
  assert.equal(hintLine({ ...m("uhrzeit", { kaufStunde: 5, verkaufStunde: 20 }), urteil: "rauschen" }), null);
  assert.equal(hintLine({ ...m("uhrzeit", { kaufStunde: 5, verkaufStunde: 20 }), urteil: null }), null);
  assert.equal(hintLine(m("uhrzeit", { kaufStunde: "5; os.exit()", verkaufStunde: 20 })), null);
  assert.equal(hintLine(m("anders", {})), null);
  assert.equal(hintLine({ art: "farm", item: 2589, urteil: "stark", daten: { haus: "Horde", plaetze: [] } }), null, "Farmvorschläge sind keine Hinweise fürs Addon");
  assert.equal(hintLine({ ...m("uhrzeit", { kaufStunde: 5, verkaufStunde: 20 }), item: 82800 }), null);
});

test("GET /api/addon-data?hints=1: the newest judged run as a hints block; without the parameter the file stays as it was", async () => {
  const db = await sampleDb("hinweise.db");
  const env = { AH_TOKEN: TOKEN, DB: db };
  const get = (q = "", headers = {}) => worker.fetch(new Request("https://x.test/api/addon-data" + q, { headers: { Authorization: `Bearer ${TOKEN}`, ...headers } }), env);
  const plain = await (await get()).text();
  const now = Math.floor(Date.now() / 1000);
  const lauf = (at, status) => db.prepare("INSERT INTO muster_laeufe (at, von, bis, scans, status, kosten) VALUES (?1, 0, 0, 0, ?2, 0)").bind(at, status).run();
  const muster = (l, id, art, house, item, urteil, daten) => db.prepare(`INSERT INTO muster (lauf, id, art, house, item, platz, urteil, daten)
    VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?7)`).bind(l, id, art, house, item, urteil, JSON.stringify(daten)).run();
  // Lauf 1: zu alt. Lauf 2: ok. Lauf 3: ohne Claude (zählt nicht).
  await lauf(now - 20 * 86400, "ok");
  await muster(1, "uhrzeit-1-2589", "uhrzeit", 1, 2589, "stark", { regel: { kaufStunde: 1, verkaufStunde: 2 } });
  assert.equal((await get("?hints=1")).headers.get("etag"), `"${addonEtag(3)}-h0"`, "no run within 14 days");
  await lauf(now - 3600, "ok");
  await muster(2, "uhrzeit-1-2589", "uhrzeit", 1, 2589, "stark", { regel: { kaufStunde: 5, verkaufStunde: 20 }, backtest: { schnittGewinn: 600 } });
  await muster(2, "wochentag-1-2589", "wochentag", 1, 2589, "rauschen", { regel: { kaufTag: 0, verkaufTag: 5 } });
  await muster(2, "haeuser-2-2589-Horde", "haeuser", 2, 2589, "mittel", { regel: { kaufHaus: "Neutral", verkaufHaus: "Horde" }, traegt: 1, backtest: { schnittGewinn: 3 } });
  await muster(2, "uhrzeit-3-2589", "uhrzeit", 3, 2589, "stark", { regel: { kaufStunde: 5, verkaufStunde: 20 } }); // Allianz: kein Scan, nicht in der Datei
  await muster(2, "farm-1-2589", "farm", 1, 2589, "stark", { haus: "Horde", plaetze: [] }); // Farmen: nur auf der Seite
  await lauf(now - 60, "ohne-claude");
  await muster(3, "uhrzeit-1-4711", "uhrzeit", 1, 4711, null, { regel: { kaufStunde: 5, verkaufStunde: 20 } });
  const res = await get("?hints=1");
  const etag = res.headers.get("etag");
  assert.equal(etag, `"${addonEtag(3)}-h2"`);
  const text = await res.text();
  const r = checkContract(text);
  assert.equal(`"${r.etag}"`, etag);
  assert.deepEqual(r.hints.map((h) => [h.key, h.run, h.lines.map((l) => l.join(","))]), [
    ["Region-PvE - Horde", now - 3600, ["2589,2,5,20,1,600"]],
    ["Region-PvE - Neutral", now - 3600, ["2589,3,2,100,2,3"]],
  ]);
  assert.equal(text.slice(text.indexOf("\n"), text.indexOf("\thints = {")), plain.slice(plain.indexOf("\n"), plain.lastIndexOf("}\n-- end\n")), "the houses as without hints");
  // Ohne Parameter: dieselbe Datei wie vorher (der Cache hält beide).
  assert.equal(await (await get()).text(), plain);
  assert.equal((await get("?hints=1", { "If-None-Match": etag })).status, 304);
  // Ein neuer Lauf mit Urteil: neue Datei.
  await lauf(now, "ok");
  const neu = await get("?hints=1", { "If-None-Match": etag });
  assert.equal(neu.status, 200);
  assert.equal(checkContract(await neu.text()).hints, null, "run 4 has no patterns: no block");
  db.close();
});

test("GET /api/addon-data on an empty database: a valid file without houses", async () => {
  const db = await freshDb("leer.db");
  const res = await worker.fetch(new Request("https://x.test/api/addon-data", { headers: { Authorization: `Bearer ${TOKEN}` } }), { AH_TOKEN: TOKEN, DB: db });
  assert.equal(res.status, 200);
  assert.deepEqual(checkContract(await res.text()).houses, []);
  db.close();
});

test("buildAddonData: a house whose key does not fit ADDON_KEY is left out, the others stay", async () => {
  const db = await freshDb("schluessel.db");
  const bad = 'Region" .. os.exit() .. " - Horde';
  await db.prepare("INSERT INTO houses (id, key, kind) VALUES (1, ?1, 'Horde'), (2, 'Région - Horde', 'Horde'), (3, 'Region-PvE - Neutral', 'Neutral')").bind(bad).run();
  for (const [house, key] of [[1, bad], [2, "Région - Horde"], [3, "Region-PvE - Neutral"]]) await insertScan(db, house, key, "Horde", AT, [[2589, null, null, 40, 1, 1]]);
  const d = await buildAddonData(db, { now: AT });
  assert.deepEqual(d.houses.map((h) => h.key), ["Region-PvE - Neutral"]);
  checkContract(renderAddonLua(d, "t"));
  db.close();
});
