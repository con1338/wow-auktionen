// Tests für den eigenen Server: die D1-Nachbildung (server/d1.mjs), die statischen Dateien mit den Headern
// aus public/_headers, die Body-Grenze, TRUST_PROXY und das Aufräumen (KEEP_SCAN_DAYS, KEEP_DAILY_DAYS).
// Die Worker-Fälle selbst laufen in tests/server.test.mjs gegen diesen Server.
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

test("D1 copy: bind, all, first, run, batch as one transaction", async () => {
  const db = new D1(join(DIR, "d1.db"));
  await db.exec("CREATE TABLE t (a INTEGER PRIMARY KEY, b TEXT, c INTEGER)");
  const ins = await db.prepare("INSERT INTO t (a, b, c) VALUES (?1, ?2, ?3)").bind(1, "x", 3000000000).run();
  assert.deepEqual([ins.success, ins.meta.changes, ins.meta.last_row_id], [true, 1, 1]);
  // Ganze Zahlen wie bei D1 als INTEGER, nicht als REAL.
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
  assert.deepEqual([s.workerEnv.KEEP_SCAN_DAYS, s.workerEnv.KEEP_DAILY_DAYS], ["30", "183"]);
  const o = settings({ HOST: "0.0.0.0", PORT: "9000", DB_PATH: "/x.db", TRUST_PROXY: "1", MAX_BODY_MB: "2", KEEP_DAILY_DAYS: "30" });
  assert.deepEqual([o.host, o.port, o.dbPath, o.trustProxy, o.maxBody, o.workerEnv.KEEP_DAILY_DAYS], ["0.0.0.0", 9000, "/x.db", true, 2 * 1024 * 1024, "30"]);
  assert.equal(settings({ TRUST_PROXY: "true" }).trustProxy, false, "only exactly 1");
});

test("addon data: on by default on the own server, ADDON_DATA=0 turns it off", async () => {
  assert.equal(settings({}).workerEnv.ADDON_DATA, "1");
  assert.equal(settings({ ADDON_DATA: "0" }).workerEnv.ADDON_DATA, "0");
  const path = join(DIR, "addon-index.db");
  for (const [workerEnv, status] of [[{ AH_TOKEN: TOKEN }, 200], [{ AH_TOKEN: TOKEN, ADDON_DATA: "0" }, 501]]) {
    const s = buildServer({ db: path, workerEnv });
    await new Promise((ok) => s.listen(0, "127.0.0.1", ok));
    try {
      const res = await fetch(`http://127.0.0.1:${s.address().port}/api/addon-data`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      assert.equal(res.status, status);
    } finally {
      await new Promise((ok) => s.close(ok));
    }
  }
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
// Aufräumen (direkt über worker.fetch mit der Nachbildung)
// ---------------------------------------------------------------------------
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
  // Ohne KEEP_DAILY_DAYS (Cloudflare-Standard) bleibt alles, Scans 30 Tage.
  assert.equal((await send(now - 40 * 86400, env())).removedDays, undefined);
  await send(now - 10 * 86400, env());
  assert.equal((await send(now - 3600, env())).removedScans, 1, "older than 30 days before the newest");
  assert.equal(await count("SELECT count(*) AS n FROM scans"), 2);
  assert.equal(await count("SELECT count(*) AS n FROM daily"), 3);
  // KEEP_SCAN_DAYS=5: der Scan von vor 10 Tagen geht.
  assert.equal((await send(now - 1800, env({ KEEP_SCAN_DAYS: "5" }))).removedScans, 1);
  // KEEP_DAILY_DAYS=7: der erste Upload des Tages löscht die Tage vor today - 7, einmal.
  const first = await send(now - 1200, env({ KEEP_DAILY_DAYS: "7" }));
  assert.equal(first.removedDays, 2, "the days 40 and 10 days ago");
  assert.equal(await count("SELECT min(day) AS n FROM daily"), today - (berlinDay(now - 1200) === today ? 0 : 1));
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

test("D1 export: scripts/d1-import.mjs plays it into SQLite, the server answers from it", async () => {
  const { importDump } = await import("../scripts/d1-import.mjs");
  // Aufbau wie „wrangler d1 export“ (gesehen mit wrangler 4.172.1), gekürzt.
  const scan = JSON.stringify({ v: 1, house: "Region-PvE - Horde", kind: "Horde", at: 1796910000, listings: 1, items: [[2589, "Leinenstoff", 1, 25, 40, 3]] });
  const dump = [
    "PRAGMA defer_foreign_keys=TRUE;",
    ...SCHEMA.map((sql) => sql.replace("IF NOT EXISTS ", "").replace(/\s+/g, " ") + ";"),
    `INSERT INTO "houses" ("id","key","kind") VALUES(1,'Region-PvE - Horde','Horde');`,
    `INSERT INTO "items" ("id","name","quality") VALUES(2589,'Leinenstoff',1);`,
    `INSERT INTO "items" ("id","name","quality") VALUES(3820,'Würgetang ''groß''',NULL);`,
    `INSERT INTO "scans" ("id","house","at","listings","items","data") VALUES(1,1,1796910000,1,1,'${scan.replace(/'/g, "''")}');`,
    `INSERT INTO "daily" ("item","house","day","low","last","units","offers","seen") VALUES(2589,1,20797,25,25,40,3,1796910000);`,
    // Interne Tabellen von D1, auch über mehrere Zeilen und hinter einem Kommentar: fallen ganz weg.
    `-- intern\nCREATE TABLE _cf_KV (\n  key TEXT PRIMARY KEY,\n  value BLOB\n);`,
    `INSERT INTO "_cf_KV" ("key","value") VALUES('x','y');`,
  ].join("\n");
  const path = join(DIR, "import.db");
  const r = await importDump(dump, path);
  assert.deepEqual(r.counts, { houses: 1, items: 2, scans: 1, daily: 1, meta: 0 });
  assert.equal(r.integrity, "ok");
  const { DatabaseSync } = await import("node:sqlite");
  const raw = new DatabaseSync(path);
  assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE '_cf_%'").get().n, 0, "no _cf_ table");
  raw.close();
  await assert.rejects(importDump(dump, path), /enthält schon Daten/, "never over existing data");
  const s = buildServer({ db: path, workerEnv: { AH_TOKEN: TOKEN } });
  await new Promise((ok) => s.listen(0, "127.0.0.1", ok));
  try {
    const get = async (p) => (await fetch(`http://127.0.0.1:${s.address().port}${p}`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
    assert.deepEqual((await get("/api/item/2589")).days, [[1, 20797, 25, 25, 40, 3, 1796910000]]);
    assert.equal((await get("/api/search?q=groß")).items[0].name, "Würgetang 'groß'");
    assert.equal((await get("/api/scan?house=1")).items[0][1], "Leinenstoff");
  } finally {
    s.closeAllConnections();
    await new Promise((ok) => s.close(ok));
  }
});

test("d1-import: one transaction; a cut-off file or a broken statement leaves the database as it was", async () => {
  const { importDump } = await import("../scripts/d1-import.mjs");
  const head = [...SCHEMA.map((sql) => sql.replace("IF NOT EXISTS ", "") + ";"),
    `INSERT INTO "houses" ("id","key","kind") VALUES(1,'Region-PvE - Horde','Horde');`,
    `INSERT INTO "daily" ("item","house","day","low","last","units","offers","seen") VALUES(2589,1,20797,25,25,40,3,1796910000);`].join("\n");
  const count = async (path) => {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(path);
    try {
      const has = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'daily'").get().n;
      return has ? db.prepare("SELECT count(*) AS n FROM daily").get().n : 0;
    } finally { db.close(); }
  };
  // Mitten in einer Anweisung abgeschnitten (z. B. abgebrochene Übertragung).
  const cut = join(DIR, "cut.db");
  await assert.rejects(importDump(head + `\nINSERT INTO "items" ("id","name","quality") VALUES(2589,'Leinen`, cut), /mitten in einer Anweisung/);
  assert.equal(await count(cut), 0, "nothing from before the cut");
  // Ein Fehler hinter gültigen Zeilen: auch die davor nicht.
  const broken = join(DIR, "broken.db");
  await assert.rejects(importDump(head + `\nINSERT INTO "daily" VALUES(1);`, broken));
  assert.equal(await count(broken), 0, "all or nothing");
  // Danach geht dieselbe Datei sauber hinein.
  assert.equal((await importDump(head, broken)).counts.daily, 1);
});

test("d1-import: the command line takes the file with or without --db (before or after), DB_PATH as default", async () => {
  const { spawnSync } = await import("node:child_process");
  const { writeFileSync } = await import("node:fs");
  const file = join(DIR, "cli.sql");
  writeFileSync(file, [...SCHEMA.map((sql) => sql + ";"), `INSERT INTO "houses" ("id","key","kind") VALUES(1,'Region-PvE - Horde','Horde');`].join("\n"));
  const run = (args, env = {}) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(ROOT, "scripts", "d1-import.mjs"), ...args],
    { encoding: "utf8", env: { ...process.env, DB_PATH: "", ...env } });
  const cases = [
    [[file], { DB_PATH: join(DIR, "cli-env.db") }, "cli-env.db"],
    [[file, "--db", join(DIR, "cli-after.db")], {}, "cli-after.db"],
    [["--db", join(DIR, "cli-before.db"), file], {}, "cli-before.db"],
  ];
  for (const [args, env, db] of cases) {
    const r = run(args, env);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, new RegExp(db.replace(".", "\\.") + ": \\d+ Anweisungen eingespielt"));
    assert.match(r.stdout, /houses\s+1 Zeilen/);
    assert.match(r.stdout, /Prüfung: ok/);
  }
  assert.equal(run([]).status, 2);
  assert.equal(run([file, "--db"]).status, 2);
  assert.equal(run([file, "zweite.sql"]).status, 2);
  const missing = run([join(DIR, "gibt-es-nicht.sql"), "--db", join(DIR, "x.db")]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /gibt es nicht/);
  const { parseArgs, DEFAULT_DB } = await import("../scripts/d1-import.mjs");
  assert.deepEqual(parseArgs(["d1.sql"], {}), { file: "d1.sql", db: DEFAULT_DB });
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

test("D1 copy: integers beyond 2^53 are read as numbers, not a crash", async () => {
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

test("d1-import: after the names from Blizzard, the export merges into items (game names win, NULL keeps)", async () => {
  const { importDump } = await import("../scripts/d1-import.mjs");
  const path = join(DIR, "nach-namen.db");
  const db = new D1(path);
  await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
  await db.exec("INSERT INTO items (id, name, quality) VALUES (2589, 'Leinenstoff (API)', 1), (1080, 'Kristallglas', 2)");
  db.close();
  const dump = [...SCHEMA.map((sql) => sql.replace("IF NOT EXISTS ", "") + ";"),
    `INSERT INTO "items" ("id","name","quality") VALUES(2589,'Leinenstoff',1);`,
    `INSERT INTO "items" ("id","name","quality") VALUES(1080,NULL,NULL);`,
    `INSERT INTO "items" ("id","name","quality") VALUES(3820,'Würgetang',1);`,
    `INSERT INTO "houses" ("id","key","kind") VALUES(1,'Region-PvE - Horde','Horde');`,
    `INSERT INTO "scans" ("id","house","at","listings","items","data") VALUES(1,1,1796910000,1,1,'{}');`,
    `INSERT INTO "daily" ("item","house","day","low","last","units","offers","seen") VALUES(2589,1,20797,25,25,40,3,1796910000);`].join("\n");
  const r = await importDump(dump, path);
  assert.equal(r.counts.items, 3);
  const { DatabaseSync } = await import("node:sqlite");
  const raw = new DatabaseSync(path);
  assert.deepEqual(raw.prepare("SELECT id, name, quality FROM items ORDER BY id").all().map((x) => [x.id, x.name, x.quality]),
    [[1080, "Kristallglas", 2], [2589, "Leinenstoff", 1], [3820, "Würgetang", 1]]);
  raw.close();
});

test("d1-import: a file cut exactly at a line ending is caught (tables missing or empty), nothing is kept", async () => {
  const { importDump } = await import("../scripts/d1-import.mjs");
  const lines = [...SCHEMA.map((sql) => sql.replace("IF NOT EXISTS ", "").replace(/\s+/g, " ") + ";"),
    `INSERT INTO "houses" ("id","key","kind") VALUES(1,'Region-PvE - Horde','Horde');`,
    `INSERT INTO "items" ("id","name","quality") VALUES(2589,'Leinenstoff',1);`,
    `INSERT INTO "scans" ("id","house","at","listings","items","data") VALUES(1,1,1796910000,1,1,'{}');`,
    `INSERT INTO "daily" ("item","house","day","low","last","units","offers","seen") VALUES(2589,1,20797,25,25,40,3,1796910000);`];
  // Im echten Export folgen auf jedes CREATE TABLE direkt seine Zeilen (houses, items, scans, daily, meta).
  // Die Fälle unten schneiden nach den Zeilen von items bzw. scans ab.
  const schema = lines.slice(0, SCHEMA.length);
  const cases = [
    [[schema[0], schema[1], lines[SCHEMA.length], lines[SCHEMA.length + 1]], /Tabelle scans fehlt/],
    [[...schema, lines[SCHEMA.length], lines[SCHEMA.length + 1]], /items hat Zeilen, scans keine/],
    [[...schema, ...lines.slice(SCHEMA.length, SCHEMA.length + 3)], /scans hat Zeilen, daily keine/],
  ];
  for (const [i, [part, why]] of cases.entries()) {
    const path = join(DIR, `kurz-${i}.db`);
    await assert.rejects(importDump(part.join("\n") + "\n", path), why);
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(path);
    assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get().n, 0, "rolled back, not even the tables");
    raw.close();
  }
  const ok = await importDump(lines.join("\n"), join(DIR, "kurz-ok.db"));
  assert.deepEqual(ok.counts, { houses: 1, items: 1, scans: 1, daily: 1, meta: 0 });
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
