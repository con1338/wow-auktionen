// Tests für den Server: die Datenbank-Schicht (server/d1.mjs), die statischen Dateien mit den Headern
// aus public/_headers, die Body-Grenze, TRUST_PROXY und das Aufräumen (KEEP_SCAN_DAYS, KEEP_DAILY_DAYS).
// Die Fälle der App-Logik selbst laufen in tests/worker.test.mjs gegen diesen Server.
//   npm test
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { request as httpRequest } from "node:http";
import { fileURLToPath } from "node:url";
import { D1 } from "../server/d1.mjs";
import { buildServer, parseHeaders, settings } from "../server/server.mjs";
import worker, { berlinDay, daysOf, parseReaderTokens, SCHEMA } from "../src/worker.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TOKEN = "test-token-0123456789-abcdefghij";
const DIR = mkdtempSync(join(tmpdir(), "eigener-server-"));
after(() => rmSync(DIR, { recursive: true, force: true }));

test("database layer: bind, all, first, run, batch as one transaction", async () => {
  const db = new D1(join(DIR, "d1.db"));
  await db.exec("CREATE TABLE t (a INTEGER PRIMARY KEY, b TEXT, c INTEGER)");
  const ins = await db.prepare("INSERT INTO t (a, b, c) VALUES (?1, ?2, ?3)").bind(1, "x", 3000000000).run();
  assert.deepEqual([ins.success, ins.meta.changes, ins.meta.last_row_id], [true, 1, 1]);
  // Ganze Zahlen als INTEGER, nicht als REAL.
  assert.equal(await db.prepare("SELECT typeof(?1) AS t").bind(5).first("t"), "integer");
  assert.equal(await db.prepare("SELECT typeof(?1) AS t").bind(2.5).first("t"), "real");
  const all = await db.prepare("SELECT a, b, c FROM t WHERE a = ?1").bind(1).all();
  assert.deepEqual(all.results, [{ a: 1, b: "x", c: 3000000000 }]);
  assert.equal(Object.getPrototypeOf(all.results[0]), Object.prototype, "plain objects");
  assert.equal(await db.prepare("SELECT a FROM t WHERE a = 99").first(), null);
  assert.equal(await db.prepare("SELECT b FROM t").first("b"), "x");
  const done = await db.batch([
    db.prepare("INSERT INTO t (a, b) VALUES (2, 'y')"),
    db.prepare("UPDATE t SET b = 'z' WHERE a IN (1, 2)"),
    db.prepare("SELECT count(*) AS n FROM t"),
  ]);
  assert.deepEqual([done[0].meta.changes, done[1].meta.changes, done[2].results[0].n], [1, 2, 2]);
  // Schlägt ein Teil fehl, bleibt nichts vom Batch.
  await assert.rejects(db.batch([db.prepare("INSERT INTO t (a) VALUES (3)"), db.prepare("INSERT INTO t (a) VALUES (1)")]), /UNIQUE/);
  assert.equal(await db.prepare("SELECT count(*) AS n FROM t").first("n"), 2);
  assert.equal(await db.prepare("PRAGMA journal_mode").first("journal_mode"), "wal");
  db.close();
});

test("settings: defaults for the container, overridable by environment", () => {
  const s = settings({ AH_TOKEN: TOKEN });
  assert.deepEqual([s.host, s.port, s.dbPath, s.trustProxy, s.maxBody], ["127.0.0.1", 8787, "/var/lib/wow-auktionen/auktionen.db", false, 8 * 1024 * 1024]);
  assert.deepEqual([s.workerEnv.KEEP_SCAN_DAYS, s.workerEnv.KEEP_DAILY_DAYS], [undefined, undefined], "defaults in src/worker.js");
  const o = settings({ HOST: "0.0.0.0", PORT: "9000", DB_PATH: "/x.db", TRUST_PROXY: "1", MAX_BODY_MB: "2", KEEP_DAILY_DAYS: "30" });
  assert.deepEqual([o.host, o.port, o.dbPath, o.trustProxy, o.maxBody, o.workerEnv.KEEP_DAILY_DAYS], ["0.0.0.0", 9000, "/x.db", true, 2 * 1024 * 1024, "30"]);
  assert.equal(settings({ TRUST_PROXY: "true" }).trustProxy, false, "only exactly 1");
});

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
let server, base;
before(async () => {
  server = buildServer({ db: join(DIR, "http.db"), workerEnv: { AH_TOKEN: TOKEN }, trustProxy: true, maxBody: 64 * 1024 });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

// Roh über node:http, damit Pfade wie /../ unverändert ankommen.
function raw(path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(base + "/", { method, path, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

test("static: files with the headers from public/_headers, SPA fallback, no way out of public/", async () => {
  const rules = parseHeaders(readFileSync(join(ROOT, "public", "_headers"), "utf8"));
  assert.ok(rules.length && rules[0].headers.length >= 4);
  const index = readFileSync(join(ROOT, "public", "index.html"), "utf8");
  const page = await raw("/");
  assert.equal(page.status, 200);
  assert.equal(page.text, index);
  for (const [k, v] of rules[0].headers) assert.equal(page.headers[k.toLowerCase()], v, k);
  const css = await raw("/app.css");
  assert.match(css.headers["content-type"], /text\/css/);
  assert.equal(css.headers["x-frame-options"], "DENY");
  const js = await raw("/app.js");
  assert.match(js.headers["content-type"], /javascript/);
  // Unbekannte Pfade bekommen die Seite (die App liest den Pfad selbst), nie eine Datei außerhalb.
  for (const path of ["/irgendwo/tief", "/../../etc/passwd", "/%2e%2e/%2e%2e/etc/passwd", "/..%2f..%2fetc%2fpasswd", "/_headers", "/%00"]) {
    const r = await raw(path);
    assert.equal(r.status, 200, path);
    assert.equal(r.text, index, path);
  }
  const again = await raw("/app.css", { headers: { "If-None-Match": css.headers.etag } });
  assert.equal(again.status, 304);
  const head = await raw("/", { method: "HEAD" });
  assert.deepEqual([head.status, head.text, head.headers["content-length"]], [200, "", String(Buffer.byteLength(index))]);
  assert.equal((await raw("/", { method: "POST" })).status, 405);
  // Auch die API-Antworten tragen die Sicherheitsheader.
  const api = await raw("/api/status");
  assert.deepEqual([api.status, api.headers["x-content-type-options"]], [401, "nosniff"]);
});

test("body limit: larger requests get 413 before the worker sees them", async () => {
  const big = "x".repeat(70 * 1024);
  const declared = await raw("/api/upload", { method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Length": big.length }, body: big });
  assert.equal(declared.status, 413);
  const chunked = await raw("/api/upload", { method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Transfer-Encoding": "chunked" }, body: big });
  assert.equal(chunked.status, 413);
  const small = await raw("/api/upload", { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` }, body: "{kaputt" });
  assert.equal(small.status, 400, "small ones reach the worker");
});

test("TRUST_PROXY: X-Forwarded-Proto https gives the Secure cookie, only when trusted", async () => {
  const login = (headers) => raw("/api/login", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ token: TOKEN }) });
  const viaTunnel = await login({ "X-Forwarded-Proto": "https" });
  assert.equal(viaTunnel.status, 200);
  assert.match(viaTunnel.headers["set-cookie"][0], /; Secure$/);
  assert.doesNotMatch((await login({})).headers["set-cookie"][0], /Secure/);
  const plain = buildServer({ db: join(DIR, "plain.db"), workerEnv: { AH_TOKEN: TOKEN } });
  await new Promise((r) => plain.listen(0, "127.0.0.1", r));
  try {
    const res = await fetch(`http://127.0.0.1:${plain.address().port}/api/login`, {
      method: "POST", headers: { "X-Forwarded-Proto": "https" }, body: JSON.stringify({ token: TOKEN }) });
    assert.doesNotMatch(res.headers.get("set-cookie"), /Secure/, "without TRUST_PROXY the header counts for nothing");
  } finally {
    plain.closeAllConnections();
    await new Promise((r) => plain.close(r));
  }
});

// ---------------------------------------------------------------------------
// Aufräumen (direkt über worker.fetch mit der Datenbank-Schicht)
// ---------------------------------------------------------------------------
test("retention: without KEEP_SCAN_DAYS raw scans stay 183 days (the hourly history)", async () => {
  const db = new D1(join(DIR, "keep-default.db"));
  await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
  const env = { AH_TOKEN: TOKEN, DB: db };
  const now = Math.floor(Date.now() / 1000);
  const send = async (at) => {
    const res = await worker.fetch(new Request("https://x.test/api/upload", { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ v: 1, house: "Region-PvE - Neutral", kind: "Neutral", at, listings: 1, items: [[2589, "Leinenstoff", 1, 30, 5, 1]] }) }), env);
    assert.equal(res.status, 200);
    return (await res.json()).written;
  };
  await send(now - 184 * 86400);
  await send(now - 182 * 86400);
  await send(now - 40 * 86400);
  assert.equal((await send(now - 3600)).removedScans, 1, "only the scan from 184 days ago");
  assert.deepEqual((await db.prepare("SELECT at FROM scans ORDER BY at").all()).results.map((r) => r.at),
    [now - 182 * 86400, now - 40 * 86400, now - 3600]);
  // /api/status liest die neuesten Scans über den Index auf at, nicht die ganze Tabelle.
  const plan = (await db.prepare("EXPLAIN QUERY PLAN SELECT house, at, listings, items FROM scans ORDER BY at DESC LIMIT 200").all()).results;
  assert.ok(plan.some((r) => /USING INDEX scans_at/.test(r.detail)), JSON.stringify(plan));
  db.close();
});

test("retention: KEEP_SCAN_DAYS for raw scans, KEEP_DAILY_DAYS once per Berlin day", async () => {
  const db = new D1(join(DIR, "keep.db"));
  // Der Worker legt die Tabellen einmal je Prozess an (ein Server hat eine Datenbank); hier ist es die zweite.
  await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
  const env = (extra = {}) => ({ AH_TOKEN: TOKEN, DB: db, ...extra });
  const now = Math.floor(Date.now() / 1000);
  const today = berlinDay(now);
  const send = async (at, e, item = 2589) => {
    const res = await worker.fetch(new Request("https://x.test/api/upload", { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ v: 1, house: "Region-PvE - Horde", kind: "Horde", at, listings: 1, items: [[item, "Leinenstoff", 1, 30, 5, 1]] }) }), e);
    assert.equal(res.status, 200);
    return (await res.json()).written;
  };
  const count = async (sql) => (await db.prepare(sql).first("n"));
  // Scans hier 30 Tage, Tageszeilen ohne Angabe 183 Tage. „Heute“ ist beim Aufräumen höchstens der Tag des Scans + 1;
  // vor dem ersten Upload liegen Zeilen 184 und 183 Tage davor: die erste geht, die zweite bleibt.
  const t40 = Math.min(today, berlinDay(now - 40 * 86400) + 1);
  await db.prepare("INSERT INTO daily VALUES (777, 1, ?1, 1, 1, 1, 1, 1), (778, 1, ?2, 1, 1, 1, 1, 1)").bind(t40 - 184, t40 - 183).run();
  const scans30 = env({ KEEP_SCAN_DAYS: "30" });
  assert.equal((await send(now - 40 * 86400, scans30)).removedDays, 1);
  assert.equal(await count("SELECT count(*) AS n FROM daily WHERE item IN (777, 778)"), 1);
  await send(now - 10 * 86400, scans30);
  assert.equal((await send(now - 3600, scans30)).removedScans, 1, "older than 30 days before the newest");
  assert.equal(await count("SELECT count(*) AS n FROM scans"), 2);
  assert.equal(await count("SELECT count(*) AS n FROM daily"), 3);
  // KEEP_SCAN_DAYS=5: der Scan von vor 10 Tagen geht.
  assert.equal((await send(now - 1800, env({ KEEP_SCAN_DAYS: "5" }))).removedScans, 1);
  // KEEP_DAILY_DAYS=7: der erste Upload des Tages löscht die Tage vor today - 7, einmal. (Der Merkzettel von oben
  // gilt für den Tag vor 39 Tagen; der nächste Upload räumte also ohnehin auf. Hier ausdrücklich frisch.)
  await db.exec("DELETE FROM meta");
  const first = await send(now - 1200, env({ KEEP_DAILY_DAYS: "7" }));
  assert.equal(first.removedDays, 2, "the days 40 and 10 days ago (the row 183 days before went with the upload 10 days ago)");
  // Übrig sind die Uploads von vor 60, 30 und 20 Minuten (kurz nach Mitternacht in Berlin liegen sie auf zwei Tagen).
  assert.equal(await count("SELECT min(day) AS n FROM daily"), berlinDay(now - 3600));
  assert.equal(await count("SELECT value AS n FROM meta WHERE key = 'daily_cleaned'"), today);
  const second = await send(now - 20 * 86400, env({ KEEP_DAILY_DAYS: "7" }), 2590);
  assert.equal(second.removedDays, undefined, "not again on the same day");
  assert.equal(await count("SELECT count(*) AS n FROM daily WHERE item = 2590"), 1);
  // Am nächsten Tag (hier: Merkzettel auf gestern) wieder.
  await db.prepare("UPDATE meta SET value = ?1 WHERE key = 'daily_cleaned'").bind(today - 1).run();
  assert.equal((await send(now - 600, env({ KEEP_DAILY_DAYS: "7" }))).removedDays, 1);
  assert.equal(await count("SELECT count(*) AS n FROM daily WHERE item = 2590"), 0);
  db.close();
});

test("daysOf and long read tokens", () => {
  assert.deepEqual([daysOf("30", 1), daysOf(" 7 ", 1), daysOf("0", 9), daysOf("-3", 9), daysOf("abc", null), daysOf(undefined, null), daysOf("1.5", 2)],
    [30, 7, 9, 9, null, null, 2]);
  const long = "a".repeat(513);
  assert.deepEqual(parseReaderTokens(`Lang:${long},Ok:${"b".repeat(512)}`), { list: [{ name: "Ok", token: "b".repeat(512) }], skipped: { "Token über 512 Zeichen": 1 } });
});

// ---------------------------------------------------------------------------
// Zweite Prüfrunde: Speicher, Fehler, Pfade, Host, Zeitlimits, große Zahlen
// ---------------------------------------------------------------------------
test("upload without token: 401 at once, the body is never read; login has a small limit", async () => {
  const { connect } = await import("node:net");
  // Eigene Datenbank: der Worker legt die Tabellen nur einmal je Prozess an.
  const streamDb = new D1(join(DIR, "stream.db"));
  await streamDb.batch(SCHEMA.map((sql) => streamDb.prepare(sql)));
  const big = buildServer({ db: streamDb, workerEnv: { AH_TOKEN: TOKEN } });
  await new Promise((r) => big.listen(0, "127.0.0.1", r));
  try {
    // 7 MB angekündigt, aber nur 1 KB geschickt: Wer den Körper erst sammelt, wartet hier ewig.
    const answer = await new Promise((resolve, reject) => {
      const s = connect(big.address().port, "127.0.0.1", () => {
        s.write(`POST /api/upload HTTP/1.1\r\nHost: x\r\nContent-Length: ${7 * 1024 * 1024}\r\n\r\n` + "x".repeat(1024));
      });
      let text = "";
      s.on("data", (d) => { text += d; });
      s.on("close", () => resolve(text));
      s.on("error", reject);
      setTimeout(() => { s.destroy(); reject(new Error("keine Antwort, der Server wartet auf den Körper")); }, 3000);
    });
    assert.match(answer, /^HTTP\/1\.1 401/);
    assert.match(answer, /connection: close/i);
    // Mit Token geht ein Upload weiter normal durch (der Worker liest den Strom).
    const ok = await fetch(`http://127.0.0.1:${big.address().port}/api/upload`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ v: 1, house: "Region-PvE - Horde", kind: "Horde", at: 1796910000, listings: 1, items: [[2589, "x", 1, 5, 1, 1]] }) });
    assert.equal(ok.status, 200, await ok.text());
    // Die Anmeldung nimmt höchstens 16 KB.
    const login = await fetch(`http://127.0.0.1:${big.address().port}/api/login`, { method: "POST", body: JSON.stringify({ token: "x".repeat(20000) }) });
    assert.equal(login.status, 413);
  } finally {
    big.closeAllConnections();
    await new Promise((r) => big.close(r));
  }
});

test("static: a file that fails while reading does not stop the server", async () => {
  const { mkdirSync, writeFileSync, symlinkSync, copyFileSync } = await import("node:fs");
  const pub = join(DIR, "pub-kaputt");
  mkdirSync(pub, { recursive: true });
  copyFileSync(join(ROOT, "public", "index.html"), join(pub, "index.html"));
  writeFileSync(join(pub, "_headers"), "/*\n  X-Test: ja\n");
  // /proc/self/mem lässt sich öffnen, aber nicht ab Anfang lesen (EIO): ein Lesefehler mitten im Ausliefern.
  symlinkSync("/proc/self/mem", join(pub, "kaputt.txt"));
  const s = buildServer({ db: join(DIR, "kaputt.db"), publicDir: pub, workerEnv: { AH_TOKEN: TOKEN } });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const errors = [];
  const orig = console.error;
  console.error = (...a) => errors.push(a.join(" "));
  try {
    const url = `http://127.0.0.1:${s.address().port}`;
    const broken = await fetch(url + "/kaputt.txt");
    assert.equal(broken.status, 500, "a read error before the first byte gives 500, not a broken connection");
    assert.equal(broken.headers.get("x-test"), "ja");
    const after = await fetch(url + "/");
    assert.equal(after.status, 200, "still serving");
    assert.equal(after.headers.get("x-test"), "ja");
    assert.ok(errors.some((e) => /kaputt\.txt/.test(e)), errors.join("\n"));
  } finally {
    console.error = orig;
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});

test("static: deep and encoded ../ never leave public/", async () => {
  const index = readFileSync(join(ROOT, "public", "index.html"), "utf8");
  const deep = (part) => "/" + part.repeat(12) + "etc/passwd";
  for (const path of [deep("../"), deep("%2e%2e/"), deep("%2e%2e%2f"), deep("..%2f"), deep("%2E%2E%2F"), deep(".%2e/"), deep("..%5c"),
    deep("%252e%252e%252f"), "/public/" + "../".repeat(12) + "etc/passwd", "/" + "..%2f".repeat(12) + "proc/self/environ"]) {
    const r = await raw(path);
    assert.equal(r.status, 200, path);
    assert.equal(r.text, index, path);
    assert.doesNotMatch(r.text, /root:|AH_TOKEN/, path);
  }
});

test("host header: odd values do not break the API; time limits are set", async () => {
  for (const host of ["bad host<>", "a/b?c", "", "x".repeat(300)]) {
    const r = await raw("/api/status", { headers: { Host: host } });
    assert.equal(r.status, 401, JSON.stringify(host));
  }
  assert.ok(server.headersTimeout > 0 && server.headersTimeout <= 30_000, String(server.headersTimeout));
  assert.ok(server.requestTimeout > 0 && server.requestTimeout <= 120_000, String(server.requestTimeout));
});

test("database layer: integers beyond 2^53 are read as numbers, not a crash", async () => {
  const path = join(DIR, "gross.db");
  const db = new D1(path);
  await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
  await db.exec("INSERT INTO houses (id, key, kind) VALUES (1, 'Region-PvE - Horde', 'Horde')");
  await db.exec("INSERT INTO scans (house, at, listings, items, data) VALUES (1, 1796910000, 100000000000000000, 1, '{}')");
  assert.equal(await db.prepare("SELECT listings FROM scans").first("listings"), 1e17);
  const res = await worker.fetch(new Request("https://x.test/api/status", { headers: { Authorization: `Bearer ${TOKEN}` } }), { AH_TOKEN: TOKEN, DB: db });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).houses[0].listings, 1e17);
  db.close();
});

test("retention: exactly at the edge, and a clock running 400 days ahead deletes nothing recent", async (t) => {
  const db = new D1(join(DIR, "kante.db"));
  await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
  const env = { AH_TOKEN: TOKEN, DB: db, KEEP_DAILY_DAYS: "7" };
  const now = Math.floor(Date.now() / 1000);
  const today = berlinDay(now);
  const send = async (at, item = 1) => {
    const res = await worker.fetch(new Request("https://x.test/api/upload", { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ v: 1, house: "Region-PvE - Horde", kind: "Horde", at, listings: 1, items: [[item, null, null, 10, 1, 1]] }) }), env);
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()).written;
  };
  const days = async () => (await db.prepare("SELECT day FROM daily ORDER BY day").all()).results.map((r) => r.day);
  // Zeilen genau an der Grenze direkt anlegen: today - 8 geht, today - 7 bleibt.
  await db.exec("INSERT INTO houses (id, key, kind) VALUES (1, 'Region-PvE - Horde', 'Horde')");
  for (const d of [today - 9, today - 8, today - 7, today - 6]) {
    await db.prepare("INSERT INTO daily VALUES (?1, 1, ?2, 1, 1, 1, 1, 1)").bind(100 + d - today, d).run();
  }
  assert.equal((await send(now - 60)).removedDays, 2);
  assert.deepEqual((await days()).filter((d) => d < today), [today - 7, today - 6], "kept from today - 7 on");

  // Die Uhr geht 400 Tage vor: ein Upload mit echter Zeit löscht trotzdem nichts Neues.
  await db.exec("DELETE FROM meta");
  const real = Date.now;
  t.mock.method(Date, "now", () => real() + 400 * 86400 * 1000);
  await send(now - 30, 2);
  // „Heute“ ist dann höchstens der Tag des Scans + 1 (ein Scan von 23:59 darf nach Mitternacht kommen):
  // es fällt höchstens ein Tag mehr weg, nicht 400.
  assert.deepEqual((await days()).filter((d) => d < today), [today - 6], "nothing recent deleted");
  const marker = await db.prepare("SELECT value FROM meta WHERE key = 'daily_cleaned'").first("value");
  assert.ok(marker <= berlinDay(now) + 1, `marker ${marker} not in the far future`);
  t.mock.restoreAll();

  // Ein Merkzettel weit in der Zukunft (von so einer Uhr) gilt nicht: es wird wieder aufgeräumt.
  await db.prepare("UPDATE meta SET value = ?1 WHERE key = 'daily_cleaned'").bind(today + 50).run();
  await db.prepare("INSERT INTO daily VALUES (999, 1, ?1, 1, 1, 1, 1, 1)").bind(today - 30).run();
  assert.equal((await send(now - 20, 3)).removedDays, 1);
  assert.equal(await db.prepare("SELECT value FROM meta WHERE key = 'daily_cleaned'").first("value"), today);
  db.close();
});

test("body limit: an announced Content-Length over the limit gets 413 before any body arrives", async () => {
  const { connect } = await import("node:net");
  const answer = await new Promise((resolve, reject) => {
    const sock = connect(server.address().port, "127.0.0.1", () => {
      // Nur der Kopf, kein Körper: Ohne Vorprüfung wartete der Server hier auf die angekündigten Bytes.
      sock.write(`POST /api/upload HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Length: ${70 * 1024}\r\n\r\n`);
    });
    let text = "";
    sock.on("data", (d) => { text += d; });
    sock.on("close", () => resolve(text));
    sock.on("error", reject);
    setTimeout(() => { sock.destroy(); reject(new Error("keine Antwort ohne Körper")); }, 2000);
  });
  assert.match(answer, /^HTTP\/1\.1 413/);
});

test("body limit: valid JSON with padding over the limit gives 413 and writes nothing (upload and names)", async () => {
  const { connect } = await import("node:net");
  const db = new D1(join(DIR, "grenze.db"));
  await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
  await db.exec("INSERT INTO houses (id, key, kind) VALUES (1, 'Region-PvE - Horde', 'Horde')");
  await db.exec("INSERT INTO items (id, name, quality) VALUES (4242, NULL, NULL)");
  const s = buildServer({ db, workerEnv: { AH_TOKEN: TOKEN }, maxBody: 4096 });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const warn = console.warn, error = console.error, logs = [];
  console.warn = console.error = (...a) => logs.push(a.map(String).join(" "));
  // Chunked (ohne Content-Length), damit die Vorprüfung nicht greift: erst gültiges JSON, dann Leerzeichen.
  const send = (path, json) => new Promise((resolve, reject) => {
    const sock = connect(s.address().port, "127.0.0.1", () => {
      sock.write(`POST ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${TOKEN}\r\nTransfer-Encoding: chunked\r\n\r\n`);
      for (const part of [json, " ".repeat(3000), " ".repeat(3000)]) sock.write(Buffer.byteLength(part).toString(16) + "\r\n" + part + "\r\n");
      sock.write("0\r\n\r\n");
    });
    let text = "";
    sock.on("data", (d) => { text += d; });
    sock.on("close", () => resolve(text));
    sock.on("error", () => resolve(text));
    setTimeout(() => { sock.destroy(); reject(new Error("keine Antwort")); }, 3000);
  });
  try {
    const scan = JSON.stringify({ v: 1, house: "Region-PvE - Horde", kind: "Horde", at: 1796910000, listings: 1, items: [[4242, "x", 1, 5, 1, 1]] });
    assert.match(await send("/api/upload", scan), /^HTTP\/1\.1 413/);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM scans").first("n"), 0, "no scan written");
    assert.equal(await db.prepare("SELECT count(*) AS n FROM daily").first("n"), 0);
    assert.match(await send("/api/names", JSON.stringify({ items: [[4242, "Darf nicht", 1]] })), /^HTTP\/1\.1 413/);
    assert.equal(await db.prepare("SELECT name FROM items WHERE id = 4242").first("name"), null, "no name written");
    // Im Journal je Anfrage eine Zeile ohne Stacktrace.
    assert.ok(logs.length >= 2 && logs.every((l) => !/\n\s+at /.test(l)), logs.join("\n---\n"));
  } finally {
    console.warn = warn;
    console.error = error;
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
    db.close();
  }
});

test("static: an empty file gets 200 with Content-Type, ETag and the headers from _headers", async () => {
  const { mkdirSync, writeFileSync, copyFileSync } = await import("node:fs");
  const pub = join(DIR, "pub-leer");
  mkdirSync(pub, { recursive: true });
  copyFileSync(join(ROOT, "public", "index.html"), join(pub, "index.html"));
  writeFileSync(join(pub, "_headers"), "/*\n  X-Test: ja\n");
  writeFileSync(join(pub, "leer.txt"), "");
  const s = buildServer({ db: join(DIR, "leer.db"), publicDir: pub, workerEnv: { AH_TOKEN: TOKEN } });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  try {
    const r = await fetch(`http://127.0.0.1:${s.address().port}/leer.txt`);
    assert.equal(r.status, 200);
    assert.equal(await r.text(), "");
    assert.match(r.headers.get("content-type"), /text\/plain/);
    assert.ok(r.headers.get("etag"));
    assert.equal(r.headers.get("x-test"), "ja");
    assert.equal(r.headers.get("content-length"), "0");
  } finally {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});
