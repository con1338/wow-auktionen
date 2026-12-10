// Tests für die Addon-Daten (src/addon.js, GET /api/addon-data): Datenabfrage gegen eine kleine Datenbank
// (D1-Nachbildung), Rechte, ETag/304, Cache, große Zahlen, Häuser ohne Scan, Gegenstände ohne daily, und der
// (vorläufige) Lua-Renderer: Escaping und Stückelung. Ohne Netz.
//   npm test
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { D1 } from "../server/d1.mjs";
import worker, { SCHEMA, berlinDay } from "../src/worker.js";
import { buildAddonData, renderAddonLua, luaString, ITEMS_PER_CHUNK } from "../src/addon.js";

const TOKEN = "test-token-0123456789-abcdefghij", FRIEND = "freund-token-0123456789-abcdefghij";
const DIR = mkdtempSync(join(tmpdir(), "addon-"));
after(() => rmSync(DIR, { recursive: true, force: true }));

// 2.10.2026 12:00 Uhr Berlin
const AT = Date.UTC(2026, 9, 2, 10) / 1000;
const DAY = berlinDay(AT);

async function freshDb(name) {
  const db = new D1(join(DIR, name));
  await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
  return db;
}
const scanText = (house, kind, at, items) => JSON.stringify({ v: 1, house, kind, at, listings: items.length, items });

async function sampleDb(name) {
  const db = await freshDb(name);
  await db.exec(`INSERT INTO houses (id, key, kind) VALUES (1, 'Region-PvE - Horde', 'Horde'), (2, 'Region-PvE - Neutral', 'Neutral'), (3, 'Region-PvE - Alliance', 'Alliance')`);
  // Horde: zwei Scans, der neuere zählt. Neutral: ein Scan. Allianz: kein Scan.
  await db.prepare("INSERT INTO scans (house, at, listings, items, data) VALUES (1, ?1, 1, 1, ?2)").bind(AT - 86400, scanText("Region-PvE - Horde", "Horde", AT - 86400, [[2589, null, null, 99, 1, 1]])).run();
  await db.prepare("INSERT INTO scans (house, at, listings, items, data) VALUES (1, ?1, 2, 2, ?2)").bind(AT, scanText("Region-PvE - Horde", "Horde", AT, [[2589, null, null, 40, 30, 3], [19019, null, null, 3e12, 1, 1]])).run();
  await db.prepare("INSERT INTO scans (house, at, listings, items, data) VALUES (2, ?1, 1, 1, ?2)").bind(AT - 3600, scanText("Region-PvE - Neutral", "Neutral", AT - 3600, [[2589, null, null, 35, 5, 1]])).run();
  // daily: Horde 2589 an drei Tagen (einer zu alt für 14 Tage), 4711 nur in daily (nicht im letzten Scan); 19019 ohne daily.
  for (const [item, house, day, low] of [[2589, 1, DAY, 40], [2589, 1, DAY - 2, 38], [2589, 1, DAY - 20, 10], [4711, 1, DAY - 1, 500], [2589, 2, DAY, 35]]) {
    await db.prepare("INSERT INTO daily VALUES (?1, ?2, ?3, ?4, ?4, 1, 1, 1)").bind(item, house, day, low).run();
  }
  await db.exec("INSERT INTO items (id, name, quality) VALUES (2589, 'Leinenstoff', 1), (4711, NULL, NULL)");
  await db.prepare("INSERT INTO items (id, name, quality) VALUES (19019, ?1, 5)").bind('Donnerzorn "Segen"\n').run();
  return db;
}

test("buildAddonData: latest scan per house, daily lows of the last 14 days, houses without scan, items without daily", async () => {
  const db = await sampleDb("daten.db");
  const d = await buildAddonData(db, { days: 14, now: AT + 60 });
  assert.deepEqual([d.days, d.toDay, d.fromDay], [14, DAY, DAY - 13]);
  assert.deepEqual(d.houses.map((h) => [h.key, h.at]), [["Region-PvE - Neutral", AT - 3600], ["Region-PvE - Alliance", null], ["Region-PvE - Horde", AT]]);
  const horde = d.houses.find((h) => h.kind === "Horde");
  const byId = Object.fromEntries(horde.items.map((it) => [it.id, it]));
  assert.deepEqual([byId[2589].low, byId[2589].units, byId[2589].offers], [40, 30, 3], "from the newest scan, not the older one");
  const lows = Array(14).fill(null);
  lows[13] = 40;
  lows[11] = 38;
  assert.deepEqual(byId[2589].lows, lows, "day 20 days ago is left out");
  assert.equal(byId[19019].low, 3e12, "big numbers stay whole");
  assert.equal(byId[19019].lows, null, "no daily rows");
  assert.deepEqual([byId[4711].low, byId[4711].lows[12]], [null, 500], "only in daily: no current price");
  assert.deepEqual(d.houses.find((h) => h.kind === "Alliance").items, []);
  assert.deepEqual(d.names.get(19019), ['Donnerzorn "Segen"\n', 5]);
  assert.equal(d.names.has(4711), false);
  db.close();
});

// Ein kleiner Leser für die vorläufige Lua-Ausgabe: prüft jede Zeile gegen das Muster und liest die Werte.
function luaUnstring(s) {
  assert.match(s, /^"(?:[^"\\\n]|\\["\\nrt]|\\\d{3})*"$/, s);
  return s.slice(1, -1).replace(/\\(\d{3}|.)/g, (_, e) => (/^\d+$/.test(e) ? String.fromCharCode(Number(e)) : { n: "\n", r: "\r", t: "\t" }[e] ?? e));
}
function readLua(text) {
  const out = { houses: {}, names: {}, functions: [] };
  let house = null, fn = null;
  for (const line of text.split("\n")) {
    if (!line || line.startsWith("--") || line === "local D = EldoUI_MarketData" || line.startsWith("EldoUI_MarketData = {")) continue;
    let m;
    if ((m = line.match(/^D\.houses\[("(?:[^"\\]|\\.)*")\] = \{ kind = ("[A-Za-z]+"), at = (\d+|nil), items = \{\} \}$/))) {
      house = luaUnstring(m[1]);
      out.houses[house] = { at: m[3], items: {} };
    } else if (line === ";(function(t)") {
      fn = { numbers: new Set(), lines: 0 };
    } else if ((m = line.match(/^end\)\((D\.names|D\.houses\[("(?:[^"\\]|\\.)*")\]\.items)\)$/))) {
      out.functions.push(fn);
      fn = null;
    } else if ((m = line.match(/^t\[(\d+)\]=\{(\d+|nil),(\d+|nil),(\d+|nil),(nil|\{(?:(?:\d+|nil),)*(?:\d+|nil)\})\}$/))) {
      assert.ok(fn, "inside a function");
      fn.lines++;
      for (const n of line.match(/\d+/g)) fn.numbers.add(n);
      out.houses[house].items[m[1]] = m.slice(2).join(",");
    } else if ((m = line.match(/^t\[(\d+)\]=\{("(?:[^"\\\n]|\\.)*"),(\d+|nil)\}$/))) {
      assert.ok(fn, "inside a function");
      out.names[m[1]] = [luaUnstring(m[2]), m[3]];
    } else assert.fail("unexpected line: " + line);
  }
  assert.equal(fn, null, "all functions closed");
  return out;
}

test("renderAddonLua (provisional): strings escaped, every line well-formed, values as in the data", async () => {
  const db = await sampleDb("render.db");
  const lua = renderAddonLua(await buildAddonData(db, { days: 14, now: AT + 60 }));
  const r = readLua(lua);
  assert.equal(r.names[19019][0], 'Donnerzorn "Segen"\n');
  assert.equal(r.houses["Region-PvE - Horde"].items[19019], "3000000000000,1,1,nil");
  assert.equal(r.houses["Region-PvE - Horde"].at, String(AT));
  assert.equal(r.houses["Region-PvE - Alliance"].at, "nil");
  assert.match(r.houses["Region-PvE - Horde"].items[2589], /^40,30,3,\{nil,(nil,){10}38,nil,40\}$/);
  for (const [raw, back] of [["a\\b", "a\\b"], ["\u0001\u007f", "\u0001\u007f"], ["Würgetang \"groß\"\r\n\t", "Würgetang \"groß\"\r\n\t"], ["]]--[[", "]]--[["]]) {
    assert.equal(luaUnstring(luaString(raw)), back);
  }
  db.close();
});

test("renderAddonLua: items are split into functions so Lua's 2^18 constants per function are never reached", () => {
  const items = [];
  for (let i = 1; i <= ITEMS_PER_CHUNK * 2 + 5; i++) items.push({ id: i, low: 1000000 + i, units: i, offers: 1, lows: Array.from({ length: 14 }, (_, k) => 2000000 + i * 14 + k) });
  const lua = renderAddonLua({ generated: AT, days: 14, fromDay: DAY - 13, houses: [{ key: "Region-PvE - Horde", kind: "Horde", at: AT, items }], names: new Map() });
  const r = readLua(lua);
  assert.equal(r.functions.length, 3);
  assert.deepEqual(r.functions.map((f) => f.lines), [ITEMS_PER_CHUNK, ITEMS_PER_CHUNK, 5]);
  assert.ok(r.functions.every((f) => f.numbers.size < 2 ** 18 / 2), "well under the limit");
  assert.equal(Object.keys(r.houses["Region-PvE - Horde"].items).length, items.length);
});

test("GET /api/addon-data: full and read access (bearer and cookie), 401 without; ETag gives 304; cache follows new scans and names", async () => {
  const db = await sampleDb("endpunkt.db");
  const env = { AH_TOKEN: TOKEN, LESE_TOKENS: `Freund:${FRIEND}`, DB: db };
  const get = (headers = {}) => worker.fetch(new Request("https://x.test/api/addon-data", { headers }), env);
  assert.equal((await get()).status, 401);
  const full = await get({ Authorization: `Bearer ${TOKEN}` });
  assert.equal(full.status, 200);
  assert.match(full.headers.get("content-type"), /text\/plain/);
  const etag = full.headers.get("etag");
  const body = await full.text();
  assert.match(body, /^-- EldoUI_MarketData/);
  assert.equal((await get({ Authorization: `Bearer ${FRIEND}` })).status, 200, "read token as bearer");
  const login = await worker.fetch(new Request("https://x.test/api/login", { method: "POST", body: JSON.stringify({ token: FRIEND }) }), env);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const viaCookie = await get({ Cookie: cookie });
  assert.equal(viaCookie.status, 200, "read cookie");
  assert.equal(await viaCookie.text(), body, "same text from the cache");
  const not = await get({ Authorization: `Bearer ${TOKEN}`, "If-None-Match": etag });
  assert.deepEqual([not.status, await not.text()], [304, ""]);
  // Neuer Name: neuer ETag, neuer Inhalt.
  await db.exec("UPDATE items SET name = 'Gibt es' WHERE id = 4711");
  const named = await get({ Authorization: `Bearer ${TOKEN}`, "If-None-Match": etag });
  assert.equal(named.status, 200);
  assert.notEqual(named.headers.get("etag"), etag);
  assert.match(await named.text(), /t\[4711\]=\{"Gibt es",nil\}/);
  // Neuer Scan: neuer ETag.
  const etag2 = named.headers.get("etag");
  await db.prepare("INSERT INTO scans (house, at, listings, items, data) VALUES (3, ?1, 1, 1, ?2)").bind(AT + 60, scanText("Region-PvE - Alliance", "Alliance", AT + 60, [[2589, null, null, 50, 2, 1]])).run();
  const scanned = await get({ Authorization: `Bearer ${TOKEN}`, "If-None-Match": etag2 });
  assert.equal(scanned.status, 200);
  assert.match(await scanned.text(), /D\.houses\["Region-PvE - Alliance"\] = \{ kind = "Alliance", at = \d+, items = \{\} \}\n;\(function\(t\)\nt\[2589\]=\{50,2,1,nil\}/);
  db.close();
});

test("GET /api/addon-data on an empty database", async () => {
  const db = await freshDb("leer.db");
  const res = await worker.fetch(new Request("https://x.test/api/addon-data", { headers: { Authorization: `Bearer ${TOKEN}` } }), { AH_TOKEN: TOKEN, DB: db });
  assert.equal(res.status, 200);
  assert.deepEqual(readLua(await res.text()).houses, {});
  db.close();
});
