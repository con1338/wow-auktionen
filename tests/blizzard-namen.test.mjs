// Tests für scripts/blizzard-namen.mjs (Gegenstandsnamen von Blizzard) gegen ein nachgebautes fetch, ohne Netz:
// Namespace-Fallback, 404 mit Negativ-Cache, 429-Backoff, Grenze je Lauf, Such-API mit Seitenwechsel und dass
// ein Fehler beim Namensabruf die Scans nicht aufhält. Vorrang der Spielnamen: tests/worker.test.mjs.
//   npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchNames, fillNames, searchNamespace, germanName, qualityOf, apiFetch, saveMissing, timing, POST_CHUNK } from "../scripts/blizzard-namen.mjs";
import { main, zeiten } from "../scripts/blizzard-abruf.mjs";

// Pausen nicht abwarten, nur mitschreiben.
const sleeps = [];
timing.sleep = async (ms) => { sleeps.push(ms); };
zeiten.wiederholungMs = 0;
zeiten.neuAbrufMs = 0;
const TOKEN = "geheimer-access-token-789";
const NOW = 1796900000;

// Ein nachgebautes Blizzard: items[ns][id] = { name, quality }; Antworten für einzelne Aufrufe überschreibbar.
function blizzard(t, { items = {}, special = () => null } = {}) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const u = new URL(url);
    calls.push(u.pathname + u.search);
    assert.equal(init.headers?.Authorization, "Bearer " + TOKEN);
    const s = special(u, calls.length);
    if (s) return s;
    const ns = u.searchParams.get("namespace").replace(/-eu$/, "");
    const m = u.pathname.match(/^\/data\/wow\/item\/(\d+)$/);
    if (m) {
      const it = items[ns]?.[m[1]];
      return it ? Response.json({ id: Number(m[1]), name: it.name, quality: { type: it.quality } }) : new Response("{}", { status: 404 });
    }
    if (u.pathname === "/data/wow/search/item") {
      const [lo, hi] = u.searchParams.get("id").slice(1, -1).split(",").map(Number);
      const size = Number(u.searchParams.get("_pageSize"));
      const ids = Object.keys(items[ns] || {}).map(Number).filter((id) => id >= lo && id <= hi).sort((a, b) => a - b).slice(0, size);
      return Response.json({ page: 1, pageSize: ids.length, results: ids.map((id) => ({ data: { id, name: { de_DE: items[ns][id].name, en_GB: "x" }, quality: { type: items[ns][id].quality } } })) });
    }
    return new Response("{}", { status: 404 });
  });
  return calls;
}

test("names: German name and conUI quality numbers", () => {
  assert.equal(germanName({ en_US: "Linen Cloth", en_GB: "Linen Cloth", de_DE: "Leinenstoff" }), "Leinenstoff");
  assert.equal(germanName("Leinenstoff"), "Leinenstoff");
  assert.equal(germanName({ en_US: "Only English" }), "Only English");
  assert.equal(germanName(null), null);
  assert.deepEqual(["POOR", "COMMON", "UNCOMMON", "RARE", "EPIC", "LEGENDARY", "HEIRLOOM", "SOMETHING"].map((type) => qualityOf({ type })), [0, 1, 2, 3, 4, 5, 7, null]);
});

test("names: forever first, then classic1x; unknown ones go to the negative cache for 7 days", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "namen-"));
  const cachePath = join(dir, "cache.json");
  try {
    const calls = blizzard(t, { items: {
      "static-forever": { 2589: { name: "Leinenstoff", quality: "COMMON" } },
      "static-classic1x": { 2589: { name: "Leinenstoff (alt)", quality: "POOR" }, 6179: { name: "Freibeuter-Cape", quality: "UNCOMMON" } },
    } });
    const r = await fetchNames(TOKEN, "eu", [2589, 6179, 286995], { cachePath, now: NOW });
    assert.deepEqual(r.names.sort((a, b) => a[0] - b[0]), [[2589, "Leinenstoff", 1], [6179, "Freibeuter-Cape", 2]], "forever wins, classic1x fills");
    assert.deepEqual(r.notFound, [286995]);
    assert.equal(r.requests, 1 + 2 + 2);
    assert.ok(calls.every((c) => /locale=de_DE/.test(c)));
    assert.deepEqual(JSON.parse(readFileSync(cachePath, "utf8")), { v: 1, missing: { 286995: NOW } });
    // Innerhalb von 7 Tagen nicht noch einmal fragen, danach schon.
    const before = calls.length;
    const again = await fetchNames(TOKEN, "eu", [286995], { cachePath, now: NOW + 6 * 86400 });
    assert.deepEqual([again.skipped, again.requests, calls.length], [1, 0, before]);
    const later = await fetchNames(TOKEN, "eu", [286995], { cachePath, now: NOW + 8 * 86400 });
    assert.deepEqual([later.skipped, later.requests], [0, 2]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Antwortet der Reihe nach mit den gegebenen Status (und Kopfzeilen); danach 200 mit einem Namen.
function sequence(t, steps) {
  let n = 0;
  t.mock.method(globalThis, "fetch", async () => {
    const step = steps[n++];
    if (!step) return Response.json({ id: 5, name: "Fünf", quality: { type: "RARE" } });
    return new Response("{}", { status: step.status, headers: step.headers || {} });
  });
  return () => n;
}
const URL5 = "https://eu.api.blizzard.com/data/wow/item/5?namespace=static-forever-eu";

test("apiFetch: backoff doubles, Retry-After is used and capped at 30 s", async (t) => {
  sleeps.length = 0;
  sequence(t, [{ status: 503 }, { status: 429 }, { status: 502 }]);
  assert.equal((await apiFetch(URL5, TOKEN)).status, 200);
  assert.deepEqual(sleeps, [1000, 2000, 4000]);
  t.mock.restoreAll();
  sleeps.length = 0;
  sequence(t, [{ status: 429, headers: { "Retry-After": "5" } }, { status: 503, headers: { "Retry-After": "120" } }]);
  assert.equal((await apiFetch(URL5, TOKEN)).status, 200);
  assert.deepEqual(sleeps, [5000, 30000], "Retry-After 5 s, and 120 s capped to 30 s");
});

test("apiFetch: at most 4 tries, 4xx once, the token is in no message", async (t) => {
  const always = sequence(t, Array(50).fill({ status: 503 }));
  await assert.rejects(apiFetch(URL5, TOKEN), /item\/5: HTTP 503/);
  assert.equal(always(), 4, "not endless");
  t.mock.restoreAll();
  const once = sequence(t, [{ status: 403 }]);
  await assert.rejects(apiFetch(URL5, TOKEN), (err) => /HTTP 403/.test(err.message) && !err.message.includes(TOKEN));
  assert.equal(once(), 1);
});

test("apiFetch: a hanging connection times out and counts as retryable", async (t) => {
  const before = timing.timeoutMs;
  timing.timeoutMs = 20;
  let calls = 0;
  t.mock.method(globalThis, "fetch", (url, init) => {
    calls++;
    return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
  });
  // AbortSignal.timeout hält den Prozess nicht am Leben; hier hängt sonst nichts an der Ereignisschleife.
  const keep = setInterval(() => {}, 1000);
  try {
    await assert.rejects(apiFetch(URL5, TOKEN), /keine Antwort nach 0\.02 s/);
    assert.equal(calls, 4);
  } finally {
    clearInterval(keep);
    timing.timeoutMs = before;
  }
});

test("names: one ID that keeps failing is skipped and reported, the others still count; not in the negative cache", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "namen-"));
  const cachePath = join(dir, "cache.json");
  try {
    blizzard(t, { items: { "static-forever": { 2: { name: "Zwei", quality: "COMMON" } } },
      special: (u) => (u.pathname === "/data/wow/item/1" ? new Response("{}", { status: 503 }) : null) });
    const r = await fetchNames(TOKEN, "eu", [1, 2], { cachePath, now: NOW });
    assert.deepEqual(r.names, [[2, "Zwei", 1]]);
    assert.deepEqual(r.failed, [1]);
    assert.match(r.warnings.join(), /ID 1: .*HTTP 503/);
    assert.deepEqual(JSON.parse(readFileSync(cachePath, "utf8")).missing, {}, "a 5xx is not a 404");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("names: the negative cache is written atomically; a leftover .neu file is replaced, a broken one only reported", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "namen-"));
  const cachePath = join(dir, "cache.json");
  try {
    // Übrig gebliebene .neu-Datei: wird ersetzt.
    writeFileSync(cachePath + ".neu", "alt und halb");
    saveMissing(cachePath, { 7: NOW });
    assert.deepEqual(JSON.parse(readFileSync(cachePath, "utf8")), { v: 1, missing: { 7: NOW } });
    assert.ok(!existsSync(cachePath + ".neu"));
    // Eine .neu, die sich nicht beschreiben lässt (im Betrieb: von root, hier ein Verweis auf /proc/version),
    // wird vorher entfernt statt durch sie hindurch zu schreiben.
    symlinkSync("/proc/version", cachePath + ".neu");
    saveMissing(cachePath, { 8: NOW });
    assert.deepEqual(JSON.parse(readFileSync(cachePath, "utf8")), { v: 1, missing: { 8: NOW } });
    saveMissing(cachePath, { 7: NOW });
    // .neu lässt sich nicht ersetzen (hier: ein Ordner mit Inhalt): die alte Datei bleibt ganz, der Lauf geht weiter.
    mkdirSync(cachePath + ".neu");
    writeFileSync(join(cachePath + ".neu", "x"), "");
    blizzard(t, { items: { "static-forever": { 2: { name: "Zwei", quality: "COMMON" } } } });
    const r = await fetchNames(TOKEN, "eu", [2, 3], { cachePath, now: NOW + 10 * 86400 });
    assert.deepEqual(r.names, [[2, "Zwei", 1]], "names are kept");
    assert.match(r.warnings.join(), /Negativ-Cache/);
    assert.deepEqual(JSON.parse(readFileSync(cachePath, "utf8")), { v: 1, missing: { 7: NOW } }, "the old file is untouched, not half written");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("names: an hourly run takes at most maxIds and stops at the time budget", async (t) => {
  const items = { "static-forever": Object.fromEntries([1, 2, 3, 4, 5].map((id) => [id, { name: "G" + id, quality: "COMMON" }])) };
  const calls = blizzard(t, { items });
  const r = await fetchNames(TOKEN, "eu", [5, 4, 3, 2, 1], { maxIds: 2, now: NOW });
  assert.deepEqual(r.names.map((x) => x[0]).sort(), [1, 2], "the lowest two");
  assert.equal(calls.length, 2);
  const none = await fetchNames(TOKEN, "eu", [1, 2, 3], { budgetMs: -1, now: NOW });
  assert.deepEqual([none.names.length, none.timedOut], [0, true]);
});

test("names: the search walks the catalog by id, 1000 per page, jumping over gaps", async (t) => {
  // Katalog: 1..2500 lückenlos, dann erst wieder 50000..50010.
  const forever = {};
  for (let id = 1; id <= 2500; id++) forever[id] = { name: "G" + id, quality: "COMMON" };
  for (let id = 50000; id <= 50010; id++) forever[id] = { name: "H" + id, quality: "EPIC" };
  const calls = blizzard(t, { items: { "static-forever": forever } });
  const wanted = new Set([10, 999, 1000, 1001, 2400, 50005, 60000]);
  const r = await searchNamespace(TOKEN, "eu", "static-forever", wanted);
  assert.deepEqual([...r.found.keys()].sort((a, b) => a - b), [10, 999, 1000, 1001, 2400, 50005]);
  assert.deepEqual(r.found.get(50005), [50005, "H50005", 4]);
  // Seite 1 ab der ersten gesuchten ID: 10..1009 (voll). Dann gleich weiter bei der nächsten gesuchten ID
  // hinter 1009, also 2400: der Rest bis 2500 und 50000..50010 passt in eine Seite.
  assert.equal(r.requests, 2, calls.join("\n"));
  assert.match(calls[0], /id=\[10,60000\]/);
  assert.match(calls[1], /id=\[2400,60000\]/);
});

test("names: full fill uses the search in both namespaces, then single lookups for the rest", async (t) => {
  const calls = blizzard(t, { items: {
    "static-forever": { 100: { name: "A", quality: "COMMON" } },
    "static-classic1x": { 100: { name: "A alt", quality: "COMMON" }, 200: { name: "B", quality: "RARE" } },
  } });
  const r = await fetchNames(TOKEN, "eu", [100, 200, 300], { full: true, now: NOW });
  assert.deepEqual(r.names.sort((a, b) => a[0] - b[0]), [[100, "A", 1], [200, "B", 3]]);
  assert.deepEqual(r.notFound, [300]);
  assert.equal(calls.filter((c) => c.startsWith("/data/wow/search/item")).length, 2);
  assert.equal(calls.filter((c) => c.startsWith("/data/wow/item/300")).length, 2);
});

test("fetch script: scans are uploaded even if the names fail; --nur-namen only does names", async (t) => {
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/blizzard-117.json", import.meta.url), "utf8"));
  const uploads = [], posts = [];
  let namesFail = true;
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const u = new URL(url);
    if (u.hostname === "oauth.battle.net") return Response.json({ access_token: TOKEN });
    if (u.hostname === "127.0.0.1") {
      if (u.pathname === "/api/upload") { uploads.push(JSON.parse(init.body).house); return Response.json({ ok: true, written: { days: 1, items: 1 } }); }
      if (u.pathname === "/api/names" && init.method === "POST") { posts.push(JSON.parse(init.body).items); return Response.json({ ok: true, written: 1 }); }
      if (u.pathname === "/api/names") return namesFail ? new Response("{}", { status: 500 }) : Response.json({ ids: [2589] });
    }
    if (u.pathname.startsWith("/data/wow/item/")) return Response.json({ id: 2589, name: "Leinenstoff", quality: { type: "COMMON" } });
    const lm = { "Last-Modified": fixture.lastModified };
    if (u.pathname.endsWith("/commodities")) return Response.json({ auctions: fixture.commodities }, { headers: lm });
    return Response.json({ auctions: fixture.auctions }, { headers: lm });
  });
  const logs = [], errs = [];
  t.mock.method(console, "log", (...a) => logs.push(a.join(" ")));
  t.mock.method(console, "error", (...a) => errs.push(a.join(" ")));
  Object.assign(process.env, { BLIZZARD_CLIENT_ID: "id", BLIZZARD_CLIENT_SECRET: "s", AH_TOKEN: "x".repeat(24) });
  try {
    assert.equal(await main(["--upload", "http://127.0.0.1:1", "--haeuser", "117:Neutral"]), 0, errs.join("\n"));
    assert.deepEqual(uploads, ["Region-PvE - Neutral"], "the scan went up");
    assert.match(errs.join(), /Namen: .*HTTP 500.*nicht betroffen/);
    namesFail = false;
    uploads.length = 0;
    assert.equal(await main(["--upload", "http://127.0.0.1:1", "--nur-namen"]), 0, errs.join("\n"));
    assert.deepEqual(uploads, [], "no scan with --nur-namen");
    assert.deepEqual(posts.at(-1), [[2589, "Leinenstoff", 1]]);
    assert.match(logs.at(-1), /Namen: 1 ohne Namen, 1 gefunden/);
    assert.ok(![...logs, ...errs].join("").includes(TOKEN));
    // --ohne-namen fragt gar nicht.
    const before = posts.length;
    await main(["--upload", "http://127.0.0.1:1", "--haeuser", "117:Neutral", "--ohne-namen"]);
    assert.equal(posts.length, before);
  } finally {
    for (const k of ["BLIZZARD_CLIENT_ID", "BLIZZARD_CLIENT_SECRET", "AH_TOKEN"]) delete process.env[k];
  }
  assert.ok(!existsSync(join(process.cwd(), "undefined")));
});

test("fillNames: found names are posted even if the negative cache cannot be saved; more than 20,000 go in parts", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "namen-"));
  const cachePath = join(dir, "cache.json");
  mkdirSync(cachePath + ".neu");
  writeFileSync(join(cachePath + ".neu", "x"), "");
  const total = POST_CHUNK + 5;
  const forever = {};
  for (let id = 1; id <= total; id++) forever[id] = { name: "G" + id, quality: "COMMON" };
  const posts = [];
  const items = { "static-forever": forever };
  blizzard(t, { items, special: (u, n, init) => null });
  const blizzardFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const u = new URL(url);
    if (u.hostname === "127.0.0.1") {
      if (init.method === "POST") { posts.push(JSON.parse(init.body).items.length); return Response.json({ ok: true, written: JSON.parse(init.body).items.length }); }
      return Response.json({ ids: Object.keys(forever).map(Number).concat([999999]) });
    }
    return blizzardFetch(url, init);
  });
  try {
    const r = await fillNames({ serverUrl: "http://127.0.0.1:1", ahToken: "x".repeat(24), token: TOKEN, region: "eu", full: true, cachePath, now: NOW });
    assert.deepEqual(posts, [POST_CHUNK, 5], "two parts");
    assert.equal(r.written, total);
    assert.match(r.warnings.join(), /Negativ-Cache/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fillNames (full): search hits reach the server before the single lookups; the time budget ends the run", async (t) => {
  const order = [];
  const posted = [];
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const u = new URL(url);
    if (u.hostname === "127.0.0.1") {
      if (init.method === "POST") { order.push("post"); posted.push(...JSON.parse(init.body).items); return Response.json({ ok: true, written: JSON.parse(init.body).items.length }); }
      return Response.json({ ids: [100, 200, 300, 400] });
    }
    if (u.pathname === "/data/wow/search/item") {
      const ns = u.searchParams.get("namespace");
      const results = ns.startsWith("static-forever") ? [{ data: { id: 100, name: { de_DE: "Hundert" }, quality: { type: "RARE" } } }] : [];
      return Response.json({ results });
    }
    order.push("item");
    return new Response("{}", { status: 503 }); // Einzelabruf fällt dauerhaft aus
  });
  // Budget schon vorbei: nach der Suche keine Einzelabrufe mehr, die Treffer sind trotzdem beim Server.
  const r = await fillNames({ serverUrl: "http://127.0.0.1:1", ahToken: "x".repeat(24), token: TOKEN, region: "eu", full: true, budgetMs: -1, now: NOW });
  assert.deepEqual(posted, [[100, "Hundert", 3]]);
  assert.deepEqual([r.timedOut, r.open, r.written], [true, 3, 1]);
  assert.ok(!order.includes("item"));
  // Mit Budget: die Treffer gehen vor dem ersten Einzelabruf raus, die gescheiterten werden gemeldet.
  order.length = 0;
  posted.length = 0;
  const r2 = await fillNames({ serverUrl: "http://127.0.0.1:1", ahToken: "x".repeat(24), token: TOKEN, region: "eu", full: true, now: NOW });
  assert.equal(order[0], "post", order.join(","));
  assert.ok(order.indexOf("post") < order.indexOf("item"));
  assert.deepEqual(r2.failed.sort(), [200, 300, 400]);
  assert.deepEqual(posted, [[100, "Hundert", 3]], "posted once, not again at the end");
});
