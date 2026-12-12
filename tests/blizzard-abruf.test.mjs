// Tests für scripts/blizzard-abruf.mjs: die Umrechnung einer echten (gekürzten) API-Antwort in conUI's
// Format, die Auswahl der Häuser und ein Durchlauf von main() gegen ein nachgebautes fetch.
// Der Upload an den Server wird in worker.test.mjs geprüft.
//   npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { umrechnen, hausSchluessel, waehleHaeuser, main, HAUSTIER_KAEFIG, zeiten, auktionsStand, fluss, leseStand, schreibeStand,
  RESTZEIT, FLUSS_MAX_ABSTAND } from "../scripts/blizzard-abruf.mjs";
import { checkSnapshot } from "../src/worker.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = JSON.parse(readFileSync(join(HERE, "fixtures", "blizzard-117.json"), "utf8"));
const AT = Math.floor(Date.parse(FIXTURE.lastModified) / 1000);
// Keine echten Pausen in den Tests.
zeiten.wiederholungMs = 0;
zeiten.neuAbrufMs = 0;

test("umrechnen: the trimmed answer of house 117 becomes conUI's rows", () => {
  const scan = umrechnen({ auctions: FIXTURE.auctions, commodities: FIXTURE.commodities, house: "Region-PvE - Neutral", kind: "Neutral", at: AT });
  assert.deepEqual(Object.keys(scan), ["v", "src", "house", "kind", "at", "listings", "items"]);
  assert.equal(scan.src, "api");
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

test("umrechnen: a stack among items is priced per unit like conUI (floor, 0 left out)", () => {
  const scan = umrechnen({
    auctions: [{ id: 1, item: { id: 5 }, buyout: 1003, quantity: 4, time_left: "LONG" }, { id: 2, item: { id: 5 }, buyout: 300, quantity: 1 },
      { id: 5, item: { id: 8 }, buyout: 3, quantity: 4 }],
    commodities: [{ id: 3, item: { id: 6 }, quantity: 0, unit_price: 10 }, { id: 4, item: { id: 7 }, quantity: 2, unit_price: 0 }],
    house: "x-y", kind: "Horde", at: AT,
  });
  assert.deepEqual(scan.items, [[5, null, null, 250, 5, 2]], "floor(1003 / 4) = 250; 3 / 4 gives 0 and is left out, like zero stacks and prices");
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
    assert.match(logs[0], /Region-PvE - Neutral \[117\]  2026-12-10T14:37:13Z \(Gegenstände 14:37:13, Waren 14:37:13\)  Auktionen 31  Items 17/);
    assert.deepEqual([scan.at_items, scan.at_commodities, scan.refetched], [AT, AT, undefined], "both times, no refetch note");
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

// ---------------------------------------------------------------------------
// Fehlerpfade gegen ein nachgebautes fetch
// ---------------------------------------------------------------------------
const ACCESS = "geheimer-access-token-456";
const LM = FIXTURE.lastModified;
const LM_ALT = "Thu, 10 Dec 2026 13:37:13 GMT"; // eine Stunde älter

// Spielt Blizzard nach. antworten(pfad, n) gibt für den n-ten Aufruf eines Pfads { status, body, lm } zurück.
function blizzard(t, antworten) {
  const zaehler = {};
  const calls = t.mock.method(globalThis, "fetch", async (url) => {
    const u = new URL(url);
    if (u.hostname === "oauth.battle.net") return Response.json({ access_token: ACCESS, token_type: "bearer" });
    zaehler[u.pathname] = (zaehler[u.pathname] || 0) + 1;
    const a = antworten(u.pathname, zaehler[u.pathname]);
    const headers = a.lm ? { "Last-Modified": a.lm } : {};
    return a.status && a.status !== 200 ? new Response("{}", { status: a.status, headers }) : Response.json(a.body, { headers });
  });
  return { zaehler, calls };
}
const voll = (pfad) => ({ body: { auctions: pfad.endsWith("/commodities") ? FIXTURE.commodities : FIXTURE.auctions }, lm: LM });
const G = "/data/wow/ruleset/2/auctions/117", W = G + "/commodities";

async function lauf(t, argv) {
  const out = mkdtempSync(join(tmpdir(), "blizzard-abruf-"));
  const logs = [], errs = [];
  t.mock.method(console, "log", (...a) => logs.push(a.join(" ")));
  t.mock.method(console, "error", (...a) => errs.push(a.join(" ")));
  process.env.BLIZZARD_CLIENT_ID = "id";
  process.env.BLIZZARD_CLIENT_SECRET = "client-secret-789";
  try {
    let code, fehler = null;
    try { code = await main(["--out", out, "--haeuser", "117:Neutral", ...argv]); } catch (err) { fehler = err; }
    const dateien = readdirSync(out);
    const scans = dateien.map((d) => JSON.parse(readFileSync(join(out, d), "utf8")));
    return { code, fehler, logs, errs, dateien, scans };
  } finally {
    rmSync(out, { recursive: true, force: true });
    delete process.env.BLIZZARD_CLIENT_ID;
    delete process.env.BLIZZARD_CLIENT_SECRET;
  }
}
const nichtsGeheim = (r) => {
  const alles = [...r.logs, ...r.errs, r.fehler?.message ?? ""].join("\n");
  assert.ok(!alles.includes(ACCESS) && !alles.includes("client-secret-789"), alles);
};

test("errors: 5xx and 429 are tried 3 times, 4xx once; the token is in no message", async (t) => {
  for (const [status, versuche] of [[503, 3], [429, 3], [404, 1], [403, 1]]) {
    const { zaehler } = blizzard(t, (pfad) => (pfad === G ? { status } : voll(pfad)));
    const r = await lauf(t, []);
    assert.equal(r.code, 1);
    assert.equal(zaehler[G], versuche, `HTTP ${status}`);
    assert.deepEqual(r.dateien, [], "no scan");
    assert.match(r.errs.join(), new RegExp(`Haus 117 \\(Neutral\\): .*HTTP ${status}`));
    nichtsGeheim(r);
    t.mock.restoreAll();
  }
  // Einmal 503, dann 200: der zweite Versuch gilt.
  const { zaehler } = blizzard(t, (pfad, n) => (pfad === G && n === 1 ? { status: 503 } : voll(pfad)));
  const r = await lauf(t, []);
  assert.equal(r.code, 0, r.errs.join());
  assert.equal(zaehler[G], 2);
  assert.deepEqual(r.dateien, ["Region-PvE_-_Neutral.json"]);
});

test("errors: a failing token request names no secret", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response('{"error":"invalid_client"}', { status: 401 }));
  const r = await lauf(t, []);
  assert.match(r.fehler.message, /Token: HTTP 401/);
  nichtsGeheim(r);
});

test("errors: an empty or half house gives no scan and exit 1", async (t) => {
  for (const [name, antwort] of [
    ["no auctions field", (pfad) => (pfad === G ? { body: { id: 117 }, lm: LM } : voll(pfad))],
    ["empty items", (pfad) => (pfad === G ? { body: { auctions: [] }, lm: LM } : voll(pfad))],
    ["empty commodities", (pfad) => (pfad === W ? { body: { auctions: [] }, lm: LM } : voll(pfad))],
    ["both empty", () => ({ body: {}, lm: LM })],
  ]) {
    blizzard(t, antwort);
    const r = await lauf(t, []);
    assert.equal(r.code, 1, name);
    assert.deepEqual(r.dateien, [], name);
    assert.match(r.errs.join(), /keine Auktionen/, name);
    t.mock.restoreAll();
  }
});

test("errors: items and commodities from two states are fetched again, then left out", async (t) => {
  // Beim ersten Mal sind die Waren noch vom alten Stand, beim zweiten passt es.
  let b = blizzard(t, (pfad, n) => (pfad === W && n === 1 ? { ...voll(pfad), lm: LM_ALT } : voll(pfad)));
  let r = await lauf(t, []);
  assert.equal(r.code, 0, r.errs.join());
  assert.deepEqual([b.zaehler[G], b.zaehler[W]], [2, 2]);
  assert.equal(r.scans[0].at, AT, "the scan of the second, matching fetch");
  assert.deepEqual([r.scans[0].at_items, r.scans[0].at_commodities, r.scans[0].refetched], [AT, AT, true]);
  assert.match(r.logs.join(), /neu geholt/);
  t.mock.restoreAll();
  // Bleibt es so: kein Scan.
  b = blizzard(t, (pfad) => (pfad === W ? { ...voll(pfad), lm: LM_ALT } : voll(pfad)));
  r = await lauf(t, []);
  assert.equal(r.code, 1);
  assert.deepEqual(r.dateien, []);
  assert.match(r.errs.join(), /verschiedenen Ständen/);
  assert.deepEqual([b.zaehler[G], b.zaehler[W]], [2, 2]);
  t.mock.restoreAll();
  // Eine Sekunde Abstand (wie bei Blizzard gesehen) ist ein Stand.
  b = blizzard(t, (pfad) => (pfad === W ? { ...voll(pfad), lm: "Thu, 10 Dec 2026 14:37:14 GMT" } : voll(pfad)));
  r = await lauf(t, []);
  assert.equal(r.code, 0);
  assert.deepEqual([b.zaehler[G], b.zaehler[W]], [1, 1]);
  assert.match(r.logs.join(), /2026-12-10T14:37:14Z \(Gegenstände 14:37:13, Waren 14:37:14\)  Auktionen/, "the later of the two times");
  assert.doesNotMatch(r.logs.join(), /neu geholt/);
  assert.deepEqual([r.scans[0].at, r.scans[0].at_items, r.scans[0].at_commodities, "refetched" in r.scans[0]], [AT + 1, AT, AT + 1, false]);
});

test("--upload: a broken address stops before any download", async (t) => {
  const calls = t.mock.method(globalThis, "fetch", async () => { throw new Error("kein Netz im Test"); });
  process.env.AH_TOKEN = "x".repeat(24);
  try {
    for (const url of ["auktionen.example.org", "ftp://example.org"]) {
      await assert.rejects(main(["--upload", url]), /--upload: .*https:\/\//);
    }
  } finally {
    delete process.env.AH_TOKEN;
  }
  assert.equal(calls.mock.callCount(), 0);
});

test("timeouts: a hanging token request or scan download gives up after the time limit, with retries", async (t) => {
  const before = { ...zeiten };
  Object.assign(zeiten, { tokenTimeoutMs: 20, scanTimeoutMs: 20 });
  const keep = setInterval(() => {}, 1000); // AbortSignal.timeout hält den Prozess nicht am Leben
  const hang = (init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
  const calls = { token: 0, scan: 0 };
  let tokenHangs = true;
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const u = new URL(url);
    if (u.hostname === "oauth.battle.net") {
      calls.token++;
      return tokenHangs ? hang(init) : Response.json({ access_token: "a" });
    }
    calls.scan++;
    return hang(init);
  });
  const errs = [];
  t.mock.method(console, "error", (...a) => errs.push(a.join(" ")));
  t.mock.method(console, "log", () => {});
  Object.assign(process.env, { BLIZZARD_CLIENT_ID: "id", BLIZZARD_CLIENT_SECRET: "s" });
  const out = mkdtempSync(join(tmpdir(), "blizzard-abruf-"));
  try {
    await assert.rejects(main(["--out", out, "--haeuser", "117:Neutral"]), /Token: keine Antwort nach 0\.02 s/);
    assert.equal(calls.token, 3, "retried");
    tokenHangs = false;
    assert.equal(await main(["--out", out, "--haeuser", "117:Neutral"]), 1);
    assert.match(errs.join("\n"), /Haus 117 \(Neutral\): .*keine Antwort nach 0\.02 s/);
    assert.equal(calls.scan, 6, "both endpoints, 3 tries each");
    assert.deepEqual(readdirSync(out), []);
  } finally {
    clearInterval(keep);
    Object.assign(zeiten, before);
    rmSync(out, { recursive: true, force: true });
    delete process.env.BLIZZARD_CLIENT_ID;
    delete process.env.BLIZZARD_CLIENT_SECRET;
  }
});

// ---------------------------------------------------------------------------
// Verkaufs-Schätzer (flow)
// ---------------------------------------------------------------------------
test("auktionsStand: the auctions a scan counts, as [ID, item, units, time left]", () => {
  const stand = auktionsStand(FIXTURE.auctions, FIXTURE.commodities);
  assert.equal(stand.length / 4, 29, "15 items without the bid-only one and the caged pet, plus 16 commodities");
  const zeile = (id) => { for (let i = 0; i < stand.length; i += 4) if (stand[i] === id) return [...stand.subarray(i, i + 4)]; return null; };
  assert.deepEqual(zeile(547835757), [547835757, 727, 1, RESTZEIT.LONG]);
  assert.deepEqual(zeile(545767278), [545767278, 3937, 1, RESTZEIT.SHORT]);
  assert.deepEqual(zeile(534863456), [534863456, 1080, 19, RESTZEIT.LONG]);
  assert.deepEqual(zeile(550520392), [550520392, 1080, 49, RESTZEIT.MEDIUM]);
  assert.equal(zeile(539996064), null, "bid only");
  assert.equal(zeile(900000001), null, "caged pet");
});

test("fluss: gone counts LONG/VERY_LONG that vanished and smaller stacks, new counts new auctions", () => {
  const S = RESTZEIT.SHORT, M = RESTZEIT.MEDIUM, L = RESTZEIT.LONG, V = RESTZEIT.VERY_LONG;
  const vorher = Float64Array.from([
    1, 100, 1, L, // verschwindet: gekauft oder zurückgezogen
    2, 100, 1, V, // verschwindet
    3, 100, 1, S, // verschwindet, könnte abgelaufen sein: zählt nicht
    4, 200, 5, M, // verschwindet, könnte abgelaufen sein: zählt nicht
    5, 200, 20, M, // Teilkauf 20 → 12: 8 weg, auch bei MEDIUM
    6, 300, 3, L, // bleibt gleich
    2 ** 40, 400, 2, L, // eine ID über 2^32 bleibt
  ]);
  const jetzt = Float64Array.from([
    5, 200, 12, M,
    6, 300, 3, M,
    2 ** 40, 400, 2, L,
    7, 200, 4, V, // neu
    8, 500, 1, V, // neu, Gegenstand vorher nicht da
  ]);
  assert.deepEqual(fluss(vorher, jetzt), [[100, 2, 0], [200, 8, 4], [500, 0, 1]]);
  assert.deepEqual(fluss(jetzt, jetzt), [], "same state, no flow");
  assert.deepEqual(fluss(new Float64Array(0), jetzt), [[200, 0, 16], [300, 0, 3], [400, 0, 2], [500, 0, 1]]);
});

test("leseStand/schreibeStand: round trip; missing or broken files are no state", () => {
  const dir = mkdtempSync(join(tmpdir(), "blizzard-vorher-"));
  try {
    const datei = join(dir, "117.bin");
    assert.equal(leseStand(datei), null);
    const stand = auktionsStand(FIXTURE.auctions, FIXTURE.commodities);
    schreibeStand(datei, AT, stand);
    const gelesen = leseStand(datei);
    assert.equal(gelesen.at, AT);
    assert.deepEqual([...gelesen.stand], [...stand]);
    assert.deepEqual(readdirSync(dir), ["117.bin"], "no temp file left");
    writeFileSync(datei, "kein Stand, nur Text");
    assert.equal(leseStand(datei), null);
    writeFileSync(datei, Buffer.from(Float64Array.from([0x464c5531, AT, 5, 1, 2, 3, 4]).buffer));
    assert.equal(leseStand(datei), null, "count does not match the length");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("main --vorher: the second hour gets flow, a gap over 90 min or the same state gets none", async (t) => {
  const vorher = mkdtempSync(join(tmpdir(), "blizzard-vorher-"));
  const lm = (sekunden) => new Date((AT + sekunden) * 1000).toUTCString();
  // Eine Stunde später: 727 (LONG) gekauft, 3937 (SHORT) und der MEDIUM-Stapel 1080 × 49 abgelaufen oder gekauft
  // (unbekannt, zählt nicht), vom Stapel 1080 × 19 sind 4 gekauft, und 20 Stück 1080 sind neu.
  const spaeter = {
    auctions: FIXTURE.auctions.filter((a) => a.id !== 547835757 && a.id !== 545767278),
    commodities: [
      ...FIXTURE.commodities.filter((a) => a.id !== 550520392).map((a) => (a.id === 534863456 ? { ...a, quantity: 15 } : a)),
      { id: 551000001, item: { id: 1080 }, quantity: 20, unit_price: 1400, time_left: "VERY_LONG" },
    ],
  };
  const stunde = (sekunden, daten = FIXTURE) => (pfad) =>
    ({ body: { auctions: pfad.endsWith("/commodities") ? daten.commodities : daten.auctions }, lm: lm(sekunden) });
  try {
    blizzard(t, stunde(0));
    let r = await lauf(t, ["--vorher", vorher]);
    assert.equal(r.code, 0, r.errs.join());
    assert.equal(r.scans[0].flow, undefined, "first state: nothing to compare with");
    assert.match(r.logs.join(), /Fluss: erster Stand gemerkt/);
    assert.deepEqual(readdirSync(vorher), ["117.bin"]);
    t.mock.restoreAll();

    blizzard(t, stunde(3600, spaeter));
    r = await lauf(t, ["--vorher", vorher]);
    assert.equal(r.code, 0, r.errs.join());
    assert.deepEqual(r.scans[0].flow, { since: AT, items: [[727, 1, 0], [1080, 4, 20]] });
    assert.match(r.logs.join(), /Fluss: 5 Stück weg, 20 neu/);
    assert.equal(checkSnapshot(r.scans[0], AT + 3600), null, "the worker accepts a scan with flow");
    t.mock.restoreAll();

    blizzard(t, stunde(3600, spaeter));
    r = await lauf(t, ["--vorher", vorher]);
    assert.equal(r.scans[0].flow, undefined);
    assert.match(r.logs.join(), /Fluss: derselbe Stand wie zuletzt/);
    t.mock.restoreAll();

    blizzard(t, stunde(3600 + FLUSS_MAX_ABSTAND + 60));
    r = await lauf(t, ["--vorher", vorher]);
    assert.equal(r.code, 0);
    assert.equal(r.scans[0].flow, undefined, "a LONG auction could have expired in that time");
    assert.match(r.logs.join(), /Fluss: letzter Stand 91 min alt, diesmal keiner/);
    assert.equal(leseStand(join(vorher, "117.bin")).at, AT + 3600 + FLUSS_MAX_ABSTAND + 60, "the new state is kept for the next hour");
    t.mock.restoreAll();

    // Ohne --vorher (und ohne ABRUF_VORHER) bleibt alles wie bisher.
    blizzard(t, stunde(7 * 3600));
    r = await lauf(t, []);
    assert.equal(r.scans[0].flow, undefined);
    assert.doesNotMatch(r.logs.join(), /Fluss/);
  } finally {
    rmSync(vorher, { recursive: true, force: true });
  }
});

test("main --vorher: a state folder that cannot be written costs only the flow", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "blizzard-vorher-"));
  const datei = join(dir, "eine-datei");
  writeFileSync(datei, "x");
  try {
    blizzard(t, voll);
    const r = await lauf(t, ["--vorher", datei]);
    assert.equal(r.code, 0, r.errs.join());
    assert.deepEqual(r.dateien, ["Region-PvE_-_Neutral.json"], "the scan is there");
    assert.match(r.logs.join(), /Fluss: .*\(der Scan ist davon nicht betroffen\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
