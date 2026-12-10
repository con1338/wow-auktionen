// Tests für scripts/blizzard-abruf.mjs: die Umrechnung einer echten (gekürzten) API-Antwort in conUI's
// Format, die Auswahl der Häuser und ein Durchlauf von main() gegen ein nachgebautes fetch.
// Der Upload an den Worker wird in worker.test.mjs gegen wrangler dev geprüft.
//   npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { umrechnen, hausSchluessel, waehleHaeuser, main, HAUSTIER_KAEFIG } from "../scripts/blizzard-abruf.mjs";
import { checkSnapshot } from "../src/worker.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = JSON.parse(readFileSync(join(HERE, "fixtures", "blizzard-117.json"), "utf8"));
const AT = Math.floor(Date.parse(FIXTURE.lastModified) / 1000);

test("umrechnen: the trimmed answer of house 117 becomes conUI's rows", () => {
  const scan = umrechnen({ auctions: FIXTURE.auctions, commodities: FIXTURE.commodities, house: "Region-PvE - Neutral", kind: "Neutral", at: AT });
  assert.deepEqual(Object.keys(scan), ["v", "house", "kind", "at", "listings", "items"]);
  assert.equal(scan.at, AT);
  assert.equal(scan.listings, 31, "every auction read counts, also the left-out ones");
  const rows = Object.fromEntries(scan.items.map((r) => [r[0], r.slice(1)]));
  // Gegenstände: Varianten (Bonus-Listen) fallen unter eine ID, der niedrigste Sofortkauf zählt.
  assert.deepEqual(rows[727], [null, null, 400, 3, 3]);
  assert.deepEqual(rows[10573], [null, null, 129700, 1, 1], "with a bid: the buyout counts, not the bid");
  // Waren: niedrigster Stückpreis, Stück ist die Summe, Angebote die Zahl der Auktionen.
  assert.deepEqual(rows[1080], [null, null, 1435, 78, 6]);
  assert.deepEqual(rows[1179], [null, null, 98, 14, 3]);
  assert.deepEqual(rows[1478], [null, null, 99, 14, 4]);
  assert.equal(rows[1933], undefined, "a bid without buyout stays out");
  assert.equal(rows[HAUSTIER_KAEFIG], undefined, "caged pets stay out");
  assert.equal(scan.items.length, 17);
  const ids = scan.items.map((r) => r[0]);
  assert.deepEqual(ids, [...ids].sort((a, b) => a - b), "sorted by item ID");
  assert.equal(checkSnapshot(scan, AT), null, "the worker accepts it");
});

test("umrechnen: a stack among items is priced per unit, empty houses give an empty scan", () => {
  const scan = umrechnen({
    auctions: [{ id: 1, item: { id: 5 }, buyout: 1001, quantity: 4, time_left: "LONG" }, { id: 2, item: { id: 5 }, buyout: 300, quantity: 1 }],
    commodities: [{ id: 3, item: { id: 6 }, quantity: 0, unit_price: 10 }, { id: 4, item: { id: 7 }, quantity: 2, unit_price: 0 }],
    house: "x-y", kind: "Horde", at: AT,
  });
  assert.deepEqual(scan.items, [[5, null, null, 251, 5, 2]], "1001 / 4 rounded up; zero stacks and prices skipped");
  const leer = umrechnen({ house: hausSchluessel("HC", "Alliance"), kind: "Alliance", at: AT });
  assert.deepEqual([leer.listings, leer.items], [0, []]);
  assert.equal(checkSnapshot(leer, AT), null);
});

test("houses: conUI's keys, PvE by default, others configurable", () => {
  assert.equal(hausSchluessel("PvE", "Neutral"), "Region-PvE - Neutral");
  assert.deepEqual(waehleHaeuser("PvE"), { ruleset: 2, haeuser: [{ hausId: 111, kind: "Alliance" }, { hausId: 114, kind: "Horde" }, { hausId: 117, kind: "Neutral" }] });
  assert.equal(waehleHaeuser("RP-PvP").ruleset, 15);
  assert.deepEqual(waehleHaeuser("PvE", "117:Neutral").haeuser, [{ hausId: 117, kind: "Neutral" }]);
  assert.throws(() => waehleHaeuser("Classic"), /Regelsatz/);
  assert.throws(() => waehleHaeuser("PvE", "117:Gnome"), /haeuser/);
});

test("main: token, both endpoints, Last-Modified as time, one file per house, token never shown", async (t) => {
  const SECRET_TOKEN = "geheimer-access-token-123";
  const seen = [];
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const u = new URL(url);
    seen.push({ path: u.pathname, search: u.search, auth: init.headers?.Authorization });
    if (u.hostname === "oauth.battle.net") return Response.json({ access_token: SECRET_TOKEN, token_type: "bearer", expires_in: 86399 });
    const lm = { "Last-Modified": FIXTURE.lastModified };
    if (u.pathname.endsWith("/commodities")) return Response.json({ auctions: FIXTURE.commodities }, { headers: lm });
    return Response.json({ id: 117, auctions: FIXTURE.auctions }, { headers: lm });
  });
  const out = mkdtempSync(join(tmpdir(), "blizzard-abruf-"));
  const logs = [];
  t.mock.method(console, "log", (...a) => logs.push(a.join(" ")));
  t.mock.method(console, "error", (...a) => logs.push(a.join(" ")));
  process.env.BLIZZARD_CLIENT_ID = "id";
  process.env.BLIZZARD_CLIENT_SECRET = "secret";
  try {
    assert.equal(await main(["--out", out, "--haeuser", "117:Neutral"]), 0, logs.join("\n"));
    assert.deepEqual(readdirSync(out), ["Region-PvE_-_Neutral.json"]);
    const scan = JSON.parse(readFileSync(join(out, "Region-PvE_-_Neutral.json"), "utf8"));
    assert.equal(scan.house, "Region-PvE - Neutral");
    assert.equal(scan.at, AT);
    assert.equal(scan.items.length, 17);
    assert.equal(seen[0].auth, "Basic " + Buffer.from("id:secret").toString("base64"));
    assert.deepEqual(seen.slice(1).map((s) => s.path).sort(),
      ["/data/wow/ruleset/2/auctions/117", "/data/wow/ruleset/2/auctions/117/commodities"]);
    assert.ok(seen.slice(1).every((s) => s.search.includes("namespace=dynamic-forever-eu") && s.auth === "Bearer " + SECRET_TOKEN));
    assert.equal(logs.length, 1);
    assert.match(logs[0], /Region-PvE - Neutral \[117\]  2026-12-10T14:37:13Z  Auktionen 31  Items 17/);
    assert.ok(!logs.join("").includes(SECRET_TOKEN));
    assert.ok(!readFileSync(join(out, "Region-PvE_-_Neutral.json"), "utf8").includes(SECRET_TOKEN));
  } finally {
    rmSync(out, { recursive: true, force: true });
    delete process.env.BLIZZARD_CLIENT_ID;
    delete process.env.BLIZZARD_CLIENT_SECRET;
  }
});

test("main: without credentials or without AH_TOKEN for --upload it stops before any request", async (t) => {
  const calls = t.mock.method(globalThis, "fetch", async () => { throw new Error("kein Netz im Test"); });
  await assert.rejects(main(["--out", tmpdir()]), /BLIZZARD_CLIENT_ID/);
  delete process.env.AH_TOKEN;
  await assert.rejects(main(["--upload", "http://127.0.0.1:1"]), /AH_TOKEN/);
  assert.equal(calls.mock.callCount(), 0);
});
