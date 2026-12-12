// Tests für die App-Logik (src/worker.js): die Prüfung eines Scans, der Berliner Tag, und ein Durchlauf gegen den
// Node-Server (server/server.mjs) mit einer frischen SQLite-Datenbank (Upload, doppelte Scans, Tageszeilen,
// Suche, Gegenstand, Scans, Anmeldung, Aufräumen). Ist PowerShell da (pwsh, auch unter Linux, oder Windows
// PowerShell), schickt danach der echte Uploader (uploader/ah-uploader.ps1 -Einmal) einen Scan aus einer
// nachgebauten EldoUI.lua und schreibt die Data.lua; sonst werden diese Tests übersprungen.
//   npm test
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import worker, { checkSnapshot, checkNames, berlinDay, readerTokens, parseReaderTokens } from "../src/worker.js";
import { umrechnen, hochladen } from "../scripts/blizzard-abruf.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// Ein eigener Ordner je Prozess (Datenbank, nachgebaute WoW-Ordner, config.json, state.json, Protokoll): Laufen
// Testdateien parallel, teilen sie nichts.
const TMP = mkdtempSync(join(tmpdir(), "wow-auktionen-test-"));
const TOKEN = "test-token-0123456789-abcdefghij";
// Lesezugänge für den Server: zwei gültige, davor ein kaputter Eintrag und einer mit zu kurzem Token.
const FRIEND = "freund-token-0123456789-abcdefghij", SECOND = "zweiter-token-0123456789-abcdefghij";
const READERS = `kaputt,Kurz:zu-kurz,Freund:${FRIEND},Zweiter:${SECOND}`;
let BASE = "";

// PowerShell für die Uploader-Tests: pwsh (Windows, Linux, macOS) oder Windows PowerShell; null, wenn keins da ist.
const PWSH = ["pwsh", "powershell.exe"].find((exe) => {
  const r = spawnSync(exe, ["-NoProfile", "-NonInteractive", "-Command", "exit 0"], { stdio: "ignore", timeout: 60000 });
  return !r.error && r.status === 0;
}) ?? null;
// Startet ein PowerShell-Skript asynchron: Der Server läuft in diesem Prozess, spawnSync blockierte ihn.
function runPwsh(file, args = []) {
  return new Promise((ok, fail) => {
    const p = spawn(PWSH, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    p.stdout.on("data", (d) => { stdout += d; });
    p.stderr.on("data", (d) => { stderr += d; });
    p.on("error", fail);
    p.on("close", (status) => ok({ status, stdout, stderr }));
  });
}

const snap = (house, kind, at, items, listings = items.length) => ({ v: 1, house, kind, at, listings, items });
const N = "Region-PvE - Neutral", H = "Region-PvE - Horde";
// 1.10.2026, 0:00 Uhr in Berlin (MESZ: 30.9. 22:00 UTC), weit genug in der Vergangenheit, dass auch
// D + 41 Tage kein Scan aus der Zukunft ist.
const D = Date.UTC(2026, 8, 30, 22) / 1000;
const DAY = berlinDay(D + 3600);

test("checkSnapshot: conUI's format passes, broken ones name the problem", () => {
  assert.equal(checkSnapshot(snap(N, "Neutral", D, [[2589, "Leinenstoff", 1, 40, 30, 3], [9999, null, null, 5, 0, 0]]), D), null);
  assert.match(checkSnapshot({ ...snap(N, "Neutral", D, []), v: 2 }, D), /Version/);
  assert.match(checkSnapshot(snap(N, "Gnome", D, []), D), /kind/);
  assert.match(checkSnapshot(snap(N, "Neutral", D + 3 * 86400, []), D), /Zeit/);
  assert.match(checkSnapshot(snap(N, "Neutral", D, [[1, "x", 1, 0, 1, 1]]), D), /Preis/);
  assert.match(checkSnapshot(snap(N, "Neutral", D, [[1, "x", 1, 5, 1]]), D), /6 Felder/);
  assert.match(checkSnapshot(snap(N, "Neutral", D, [[1.5, "x", 1, 5, 1, 1]]), D), /ID/);
  assert.equal(checkSnapshot(snap(N, "Neutral", D, [[19019, "Donnerzorn", 5, 3000000000, 1, 1]]), D), null);
  // Obergrenzen unter 2^53, weit über allem Echten.
  assert.match(checkSnapshot(snap(N, "Neutral", D, [], 1e17), D), /listings/);
  assert.match(checkSnapshot(snap(N, "Neutral", D, [[1, "x", 1, 5, 1e11, 1]]), D), /Stück/);
  assert.match(checkSnapshot(snap(N, "Neutral", D, [[1, "x", 1, 5, 1, 1e9]]), D), /Angebote/);
  assert.match(checkSnapshot(snap(N, "Neutral", D, [[1, "x", 1, 1e14, 1, 1]]), D), /Preis/);
  assert.equal(checkSnapshot(snap(N, "Neutral", D, [[1, "x", 1, 1e12, 1e9, 1e7]], 5e7), D), null);
});

test("checkNames: only [ID, name, quality] with sane values", () => {
  assert.equal(checkNames({ items: [[2589, "Leinenstoff", 1], [25, "x", null]] }), null);
  for (const [items, why] of [
    [[[0, "x", 1]], /ID/], [[[1.5, "x", 1]], /ID/], [[["7", "x", 1]], /ID/], [[[-3, "x", 1]], /ID/],
    [[[1, "", 1]], /Name/], [[[1, null, 1]], /Name/], [[[1, "x".repeat(201), 1]], /Name/],
    [[[1, "x", -1]], /Qualität/], [[[1, "x", 10]], /Qualität/], [[[1, "x", "3"]], /Qualität/], [[[1, "x", 2.5]], /Qualität/],
    [[[1, "x"]], /3 Felder/], [[{ id: 1 }], /3 Felder/],
  ]) assert.match(checkNames({ items }), why, JSON.stringify(items));
  assert.match(checkNames({}), /items/);
  assert.match(checkNames(null), /items/);
  assert.match(checkNames({ items: Array(100001).fill([1, "x", 1]) }), /items/);
});

test("berlinDay: the calendar day in Berlin, also in summer time", () => {
  assert.equal(berlinDay(D), berlinDay(D + 86399));
  assert.equal(berlinDay(D - 1) + 1, berlinDay(D));
  assert.equal(berlinDay(D), Date.UTC(2026, 9, 1) / 86400000);
  const winter = Date.UTC(2026, 11, 9, 23) / 1000; // 10.12. 0:00 Uhr in Berlin (MEZ)
  assert.equal(berlinDay(winter), Date.UTC(2026, 11, 10) / 86400000);
  assert.equal(berlinDay(winter - 1), Date.UTC(2026, 11, 9) / 86400000);
  const summer = Date.UTC(2026, 6, 14, 22) / 1000; // 15.07. 0:00 Uhr in Berlin (MESZ)
  assert.equal(berlinDay(summer), Date.UTC(2026, 6, 15) / 86400000);
  assert.equal(berlinDay(summer - 1), Date.UTC(2026, 6, 14) / 86400000);
});

test("uploader: tests/uploader.test.ps1 (SavedVariables, address, Data.lua check, atomic write, market data)", { skip: !PWSH && "no PowerShell (pwsh or powershell.exe)" }, async () => {
  const res = await runPwsh(join(ROOT, "tests", "uploader.test.ps1"));
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /0 failed/);
});

test("readerTokens: Name:Token by comma or line, broken entries left out", () => {
  assert.deepEqual(readerTokens(READERS).map((r) => r.name), ["Freund", "Zweiter"]);
  assert.deepEqual(readerTokens(` Anna : ${FRIEND} \r\n\n:${SECOND}\nBen:mit leerzeichen-0123456789-abc\nCarla:${SECOND}:x`),
    [{ name: "Anna", token: FRIEND }, { name: "Carla", token: SECOND + ":x" }]);
  assert.deepEqual(readerTokens(undefined), []);
  assert.deepEqual(readerTokens(`Voll:${TOKEN},Freund:${FRIEND}`, TOKEN).map((r) => r.name), ["Freund"], "never the AH_TOKEN");
  assert.deepEqual(parseReaderTokens(`${READERS}\nVoll:${TOKEN}\n ,Ben:mit leerzeichen-0123456789-abc`, TOKEN).skipped,
    { "ohne Name:Token": 1, "Token unter 20 Zeichen": 1, "gleich dem AH_TOKEN": 1, "Leerzeichen im Token": 1 });
  assert.deepEqual(readerTokens(""), []);
});

test("read access: no upload, and removing the token from LESE_TOKENS ends that login at once", async () => {
  const env = (readers) => ({ AH_TOKEN: TOKEN, LESE_TOKENS: readers, DB: null });
  const req = (path, headers = {}, body) => new Request("https://x.test" + path, { method: body ? "POST" : "GET", headers, body });
  const login = async (token, e) => worker.fetch(req("/api/login", { "Content-Type": "application/json" }, JSON.stringify({ token })), e);
  const both = env(`Freund:${FRIEND}\nZweiter:${SECOND}`);
  const res = await login(FRIEND, both);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).access, "read");
  const cookie = res.headers.get("set-cookie").split(";")[0];
  // Der Upload wird abgelehnt, bevor die Datenbank (hier keine) gefragt wird.
  const up = (headers, e) => worker.fetch(req("/api/upload", headers, "{}"), e);
  assert.equal((await up({ Cookie: cookie }, both)).status, 403);
  assert.equal((await up({ Authorization: "Bearer " + FRIEND }, both)).status, 403);
  // Eintrag gelöscht: dasselbe Cookie ist nicht mehr angemeldet, der andere Freund schon.
  const onlySecond = env(`Zweiter:${SECOND}`);
  assert.equal((await up({ Cookie: cookie }, onlySecond)).status, 401);
  assert.equal((await up({ Authorization: "Bearer " + FRIEND }, onlySecond)).status, 401);
  assert.equal((await login(FRIEND, onlySecond)).status, 403);
  const second = (await login(SECOND, onlySecond)).headers.get("set-cookie").split(";")[0];
  assert.equal((await up({ Cookie: second }, onlySecond)).status, 403, "still logged in, still no upload");
  // Ein Token, durch einen gleich langen ersetzt: die alte Anmeldung endet, die neue gilt.
  const NEW = SECOND.replace(/^z/, "Z");
  assert.equal(NEW.length, SECOND.length);
  const replaced = env(`Zweiter:${NEW}`);
  assert.equal((await up({ Cookie: second }, replaced)).status, 401);
  assert.equal((await up({ Authorization: "Bearer " + NEW }, replaced)).status, 403, "the new one is a read login");
  // Ein falscher Bearer fällt nicht auf ein gültiges Cookie zurück.
  assert.equal((await up({ Cookie: second, Authorization: "Bearer falsch-falsch-falsch-falsch" }, onlySecond)).status, 401);
  // Ohne LESE_TOKENS bleibt alles wie vorher: der AH_TOKEN meldet voll an, kein Lese-Cookie gilt.
  assert.equal((await up({ Cookie: second }, env(undefined))).status, 401);
  assert.equal((await up({ Cookie: second }, env(""))).status, 401);
  const full = await login(TOKEN, env(undefined));
  assert.equal((await full.json()).access, "full");
  // Das Cookie des vollen Zugangs ist dasselbe wie vor den Lesezugängen: bestehende Anmeldungen bleiben gültig.
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(TOKEN), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const old = Buffer.from(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("ah-sitzung-v1"))).toString("base64url");
  assert.equal(full.headers.get("set-cookie").split(";")[0], "ah_sitzung=" + old);
  assert.equal((await up({ Cookie: cookie }, env(undefined))).status, 401);
  assert.equal((await login(FRIEND, env(undefined))).status, 403);
});

test("read access: an entry equal to the AH_TOKEN is skipped, invalid entries are logged without tokens", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {}); // der Worker meldet unten den 500er ohne Datenbank
  const env = { AH_TOKEN: TOKEN, LESE_TOKENS: `Voll:${TOKEN}\nKurz:zu-kurz\nFreund:${FRIEND}`, DB: null };
  const req = (headers) => new Request("https://x.test/api/upload", { method: "POST", headers, body: "{}" });
  assert.equal((await worker.fetch(req({ Authorization: "Bearer " + FRIEND }), env)).status, 403);
  // Der AH_TOKEN bleibt voller Zugang, auch wenn er (fälschlich) in LESE_TOKENS steht: er kommt bis zur Datenbank.
  assert.equal((await worker.fetch(req({ Authorization: "Bearer " + TOKEN }), env)).status, 500);
  const login = await worker.fetch(new Request("https://x.test/api/login", { method: "POST", body: JSON.stringify({ token: TOKEN }) }), env);
  assert.equal((await login.json()).access, "full");
  // Einmal gemeldet, nur Anzahl und Grund.
  await worker.fetch(req({ Authorization: "Bearer " + FRIEND }), env);
  assert.equal(warn.mock.callCount(), 1);
  const text = warn.mock.calls[0].arguments.join(" ");
  assert.match(text, /LESE_TOKENS: 2 ungültige Einträge übergangen/);
  assert.match(text, /gleich dem AH_TOKEN/);
  assert.ok(!text.includes(TOKEN) && !text.includes("zu-kurz") && !text.includes(FRIEND), text);
});

test("read access: many entries cost one HMAC per check, not one per entry", async () => {
  const many = Array.from({ length: 100 }, (_, i) => `F${i}:${"x".repeat(20)}${String(i).padStart(4, "0")}`).join(",");
  const env = { AH_TOKEN: TOKEN, LESE_TOKENS: many + `,Letzter:${FRIEND}`, DB: null };
  const req = (token) => new Request("https://x.test/api/upload", { method: "POST", headers: { Authorization: "Bearer " + token }, body: "{}" });
  await worker.fetch(req(FRIEND), env); // füllt den Cache
  const started = performance.now();
  for (let i = 0; i < 20; i++) {
    assert.equal((await worker.fetch(req(FRIEND), env)).status, 403);
    assert.equal((await worker.fetch(req("falsch-falsch-falsch-falsch"), env)).status, 401);
  }
  const each = (performance.now() - started) / 40;
  assert.ok(each < 5, `${each.toFixed(2)} ms per request with 101 entries`);
});

test("without the AH_TOKEN secret the API stays closed", async () => {
  const res = await worker.fetch(new Request("https://x.test/api/status"), { DB: null });
  assert.equal(res.status, 503);
  const short = await worker.fetch(new Request("https://x.test/api/status", { headers: { Authorization: "Bearer kurz" } }), { AH_TOKEN: "kurz", DB: null });
  assert.equal(short.status, 503);
});

// ---------------------------------------------------------------------------
// Gegen den Node-Server
// ---------------------------------------------------------------------------
let nodeServer;
const DBDIR = join(TMP, "server");
before(async () => {
  const { buildServer } = await import("../server/server.mjs");
  rmSync(DBDIR, { recursive: true, force: true });
  mkdirSync(DBDIR, { recursive: true });
  // KEEP_SCAN_DAYS 30 statt der Vorgabe 183: so prüft ein Test mit Scans über gut einen Monat das Aufräumen.
  nodeServer = buildServer({ db: join(DBDIR, "test.db"), workerEnv: { AH_TOKEN: TOKEN, LESE_TOKENS: READERS, KEEP_SCAN_DAYS: "30" } });
  await new Promise((r) => nodeServer.listen(0, "127.0.0.1", r));
  BASE = `http://127.0.0.1:${nodeServer.address().port}`;
});

after(async () => {
  nodeServer.closeAllConnections();
  await new Promise((r) => nodeServer.close(r));
  rmSync(TMP, { recursive: true, force: true });
});

const auth = { Authorization: `Bearer ${TOKEN}` };
async function call(path, { method = "GET", body, headers = auth } = {}) {
  const res = await fetch(BASE + path, { method, headers: { ...headers, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* kein JSON */ }
  return { status: res.status, data, text, headers: res.headers };
}
const upload = (s) => call("/api/upload", { method: "POST", body: s });

test("server: closed without the token, wrong token, broken scans", async () => {
  assert.equal((await call("/api/status", { headers: {} })).status, 401);
  assert.equal((await call("/api/status", { headers: { Authorization: "Bearer falsch-falsch-falsch-falsch" } })).status, 401);
  assert.equal((await call("/api/upload", { method: "POST", body: "{kaputt", headers: auth })).status, 400);
  const v2 = await upload({ ...snap(N, "Neutral", D, []), v: 2 });
  assert.equal(v2.status, 400);
  assert.match(v2.data.error, /Version/);
  // Die Seiten selbst sind offen (sie enthalten keine Daten).
  const page = await fetch(BASE + "/");
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Auktionshaus/);
});

test("server: scans, days, search, item, both houses", async () => {
  const t10 = D + 10 * 3600, t14 = D + 14 * 3600, t18 = D + 18 * 3600, t08 = D + 8 * 3600;
  let r = await upload(snap(N, "Neutral", t10, [[2589, "Leinenstoff", 1, 40, 30, 3], [9999, null, null, 500, 1, 1]], 4));
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.items, 2);
  assert.equal(r.data.written.days, 2);
  assert.equal(r.data.day, DAY);
  const neutral = r.data.house;

  r = await upload(snap(N, "Neutral", t10, [[2589, "Leinenstoff", 1, 40, 30, 3]]));
  assert.equal(r.data.duplicate, true, "the same scan twice is stored once");
  assert.deepEqual([r.data.written.days, r.data.written.items], [0, 0], "and its rows again change nothing");

  // Später am Tag: günstiger, dann teurer. low bleibt das Tagestief, last folgt dem neuesten Scan.
  r = await upload(snap(N, "Neutral", t14, [[2589, "Leinenstoff", 1, 35, 20, 2], [9999, "Seltsam", 3, 500, 1, 1]]));
  assert.equal(r.data.written.days, 1, "an unchanged row is not written again");
  assert.equal(r.data.written.items, 1, "only the new name is written");
  await upload(snap(N, "Neutral", t18, [[2589, "Leinenstoff", 1, 45, 25, 4]]));
  // Ein älterer Scan desselben Tages, später geschickt: senkt das Tief, ändert last nicht.
  await upload(snap(N, "Neutral", t08, [[2589, "Leinenstoff", 1, 30, 99, 9]]));
  r = await upload(snap(H, "Horde", t14, [[2589, "Leinenstoff", 1, 60, 5, 1], [19019, "Donnerzorn", 5, 3000000000, 1, 1]]));
  const horde = r.data.house;
  assert.notEqual(horde, neutral);
  await upload(snap(N, "Neutral", t10 + 86400, [[2589, "Leinenstoff", 1, 50, 10, 2]]));

  const item = await call("/api/item/2589");
  assert.equal(item.status, 200, item.text);
  assert.equal(item.data.item.name, "Leinenstoff");
  const days = item.data.days.map(([house, day, low, last, units, offers, seen]) => ({ house, day, low, last, units, offers, seen }));
  const nToday = days.find((d) => d.house === neutral && d.day === DAY);
  assert.deepEqual([nToday.low, nToday.last, nToday.units, nToday.offers, nToday.seen], [30, 45, 25, 4, t18]);
  assert.equal(days.find((d) => d.house === horde && d.day === DAY).low, 60);
  assert.equal(days.find((d) => d.house === neutral && d.day === DAY + 1).last, 50);
  assert.equal(days.length, 3);

  const presentIn = (data, id) => data.houses.find((h) => h.id === id).present;
  assert.equal(presentIn(item.data, neutral), 1, "in the newest neutral scan");
  const odd = await call("/api/item/9999");
  assert.equal(odd.data.item.name, "Seltsam");
  assert.equal(odd.data.item.quality, 3);
  assert.equal(presentIn(odd.data, neutral), 0, "not in the newest neutral scan");
  assert.equal(presentIn(odd.data, horde), 0, "never in a horde scan");
  const big = await call("/api/item/19019");
  assert.equal(big.data.days[0][2], 3000000000, "prices above 2^31 stay whole");
  assert.equal((await call("/api/item/4242")).status, 404);

  // Alle bekannten Namen, für Zeilen eines Scans ohne Namen.
  const known = await call("/api/names");
  assert.equal(known.status, 200, known.text);
  assert.deepEqual(known.data.items.find((r) => r[0] === 2589), [2589, "Leinenstoff", 1]);
  assert.deepEqual(known.data.items.find((r) => r[0] === 9999), [9999, "Seltsam", 3], "a name a later scan brought");
  assert.ok(known.data.items.every((r) => typeof r[1] === "string"), "only items with a name");
  assert.equal((await call("/api/names", { headers: {} })).status, 401);

  const found = await call("/api/search?q=leinen");
  assert.deepEqual(found.data.items.map((i) => i.id), [2589]);
  assert.deepEqual((await call("/api/search?q=19019")).data.items.map((i) => i.name), ["Donnerzorn"]);
  assert.deepEqual((await call("/api/search?q=%25")).data.items, [], "% is a letter, not a wildcard");

  const st = await call("/api/status");
  assert.equal(st.data.houses.length, 2);
  const n = st.data.houses.find((h) => h.id === neutral);
  assert.equal(n.at, t10 + 86400);
  assert.equal(n.kind, "Neutral");
  assert.equal(st.data.scans.length, 6);

  const latest = await call(`/api/scan?house=${neutral}`);
  assert.equal(latest.data.at, t10 + 86400);
  assert.equal(latest.headers.get("X-Scan-At"), String(t10 + 86400));
  const older = await call(`/api/scan?house=${neutral}&before=${t14 + 60}`);
  assert.equal(older.data.at, t14, "the newest scan at or before the time");
  assert.equal((await call(`/api/scan?house=${neutral}&before=${D}`)).status, 404);
});

test("server: login in the browser with the token, logout", async () => {
  const wrong = await call("/api/login", { method: "POST", body: { token: "falsch" }, headers: {} });
  assert.equal(wrong.status, 403);
  const ok = await call("/api/login", { method: "POST", body: { token: TOKEN }, headers: {} });
  assert.equal(ok.status, 200);
  const cookie = ok.headers.get("set-cookie");
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  const session = cookie.split(";")[0];
  assert.equal((await call("/api/status", { headers: { Cookie: session } })).status, 200);
  assert.equal((await call("/api/status", { headers: { Cookie: session.replace(/.$/, "x") } })).status, 401);
  const out = await call("/api/logout", { method: "POST", headers: {} });
  assert.match(out.headers.get("set-cookie"), /Max-Age=0/);
});

test("server: friends with a read token read everything and upload nothing", async () => {
  const ok = await call("/api/login", { method: "POST", body: { token: FRIEND }, headers: {} });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.data.access, "read");
  const cookie = { Cookie: ok.headers.get("set-cookie").split(";")[0] };
  const st = await call("/api/status", { headers: cookie });
  assert.equal(st.status, 200);
  assert.equal(st.data.access, "read");
  assert.equal((await call("/api/item/2589", { headers: cookie })).status, 200);
  assert.equal((await call("/api/search?q=leinen", { headers: cookie })).status, 200);
  const scan = snap(N, "Neutral", D + 20 * 86400, [[2589, "Leinenstoff", 1, 1, 1, 1]]);
  const byCookie = await call("/api/upload", { method: "POST", body: scan, headers: cookie });
  assert.equal(byCookie.status, 403);
  assert.match(byCookie.data.error, /Lesezugang/);
  assert.equal((await call("/api/upload", { method: "POST", body: scan, headers: { Authorization: `Bearer ${FRIEND}` } })).status, 403);
  assert.equal((await call("/api/status", { headers: { Authorization: `Bearer ${SECOND}` } })).data.access, "read", "the broken entries do not disturb the others");
  assert.equal((await call("/api/login", { method: "POST", body: { token: "zu-kurz" }, headers: {} })).status, 403);
  // Der AH_TOKEN und sein Cookie bleiben voller Zugang.
  assert.equal((await call("/api/status")).data.access, "full");
  const full = await call("/api/login", { method: "POST", body: { token: TOKEN }, headers: {} });
  assert.equal(full.data.access, "full");
  assert.equal((await call("/api/status", { headers: { Cookie: full.headers.get("set-cookie").split(";")[0] } })).data.access, "full");
  assert.equal((await call("/api/scan?house=1", { headers: cookie })).status, 200);
});

test("server: scans older than KEEP_SCAN_DAYS (here 30) leave, the days stay", async () => {
  const later = D + 32 * 86400;
  const r = await upload(snap(N, "Neutral", later, [[2589, "Leinenstoff", 1, 70, 3, 1]]));
  assert.ok(r.data.written.removedScans >= 4, JSON.stringify(r.data));
  const st = await call("/api/status");
  const neutralScans = st.data.scans.filter((s) => s.house === r.data.house);
  assert.deepEqual(neutralScans.map((s) => s.at), [later]);
  const item = await call("/api/item/2589");
  assert.equal(item.data.days.filter((d) => d[0] === r.data.house).length, 3, "the daily rows stay");
});

test("server: a full-size scan (7,000 items) in one upload", async () => {
  const items = [];
  for (let i = 0; i < 7000; i++) items.push([100000 + i, "Gegenstand mit einem längeren Namen " + i, i % 6, 1000 + i * 7, 1 + (i % 40), 1 + (i % 5)]);
  const at = D + 40 * 86400;
  const started = Date.now();
  const r = await upload(snap(H, "Horde", at, items, 25000));
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.written.days, 7000);
  assert.ok(Date.now() - started < 15000, "took " + (Date.now() - started) + " ms");
  const again = await upload(snap(H, "Horde", at + 900, items, 25000));
  assert.equal(again.data.written.days, 0, "a second scan without changes writes no day rows");
  assert.equal(again.data.written.items, 0);
  // Die Tageszeile bleibt beim ersten Scan stehen, der Gegenstand gilt trotzdem als im neuesten Scan.
  const one = await call("/api/item/100005");
  const horde = one.data.houses.find((h) => h.kind === "Horde");
  assert.deepEqual([horde.at, horde.present, one.data.days.at(-1)[6]], [at + 900, 1, at]);
});

test("server: a scan from the Blizzard API (scripts/blizzard-abruf.mjs) goes in like a game scan", async () => {
  const fixture = JSON.parse(readFileSync(join(ROOT, "tests", "fixtures", "blizzard-117.json"), "utf8"));
  const house = "Region-API - Neutral", at = D + 42 * 86400;
  const scan = umrechnen({ auctions: fixture.auctions, commodities: fixture.commodities, house, kind: "Neutral", at });
  const r = await hochladen(BASE, TOKEN, scan);
  assert.deepEqual([r.ok, r.items, r.written.days], [true, 17, 17]);
  const item = await call("/api/item/1080");
  assert.equal(item.data.item.name, null, "no name from the API, none invented");
  assert.deepEqual(item.data.days[0].slice(2, 6), [1435, 1435, 78, 6]);
  // Ein zusätzliches Feld (z. B. für die Herkunft des Scans) lässt der heutige Worker durch und speichert es mit.
  const extra = await upload({ ...scan, at: at + 3600, src: "api" });
  assert.equal(extra.status, 200, extra.text);
  const stored = await call(`/api/scan?house=${r.house}`);
  assert.equal(stored.data.src, "api");
  await assert.rejects(hochladen(BASE, "falsch-falsch-falsch-falsch", scan), /HTTP 401/);
  // Die Zeitvermerke beider Stände und der Neuabruf bleiben im gespeicherten Scan-Text erhalten.
  const marked = umrechnen({ auctions: fixture.auctions, commodities: fixture.commodities, house, kind: "Neutral", at: at + 7200,
    atItems: at + 7199, atCommodities: at + 7200, refetched: true });
  assert.equal((await hochladen(BASE, TOKEN, marked)).ok, true);
  const back = await call(`/api/scan?house=${r.house}`);
  assert.deepEqual([back.data.at, back.data.at_items, back.data.at_commodities, back.data.refetched, back.data.src], [at + 7200, at + 7199, at + 7200, true, "api"]);
  assert.equal(back.text, JSON.stringify(marked), "stored byte for byte");
});

test("server: names from Blizzard fill only gaps, game names win, nothing is written twice", async () => {
  // Nach dem API-Scan oben hat 1080 keinen Namen, 2589 (Leinenstoff) einen aus einem Spiel-Scan.
  const missing = await call("/api/names?missing=1");
  assert.equal(missing.status, 200);
  assert.ok(missing.data.ids.includes(1080) && !missing.data.ids.includes(2589), JSON.stringify(missing.data).slice(0, 200));
  const post = (items, headers = auth) => call("/api/names", { method: "POST", body: { items }, headers });
  // Nur mit vollem Zugang.
  const friend = await call("/api/login", { method: "POST", body: { token: FRIEND }, headers: {} });
  const cookie = { Cookie: friend.headers.get("set-cookie").split(";")[0] };
  assert.equal((await post([[1080, "x", 1]], cookie)).status, 403);
  assert.equal((await post([[1080, "x", 1]], { Authorization: `Bearer ${FRIEND}` })).status, 403);
  assert.equal((await post([[1080, "", 1]])).status, 400);
  assert.equal((await post([[1080, "x", 12]])).status, 400);
  // Füllt die Lücke, lässt den Spielnamen stehen.
  let r = await post([[1080, "Schwarzes Kristallglas", 2], [2589, "Leinenstoff (API)", 3]]);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.data.items, r.data.written], [2, 1]);
  assert.equal((await call("/api/item/1080")).data.item.name, "Schwarzes Kristallglas");
  assert.deepEqual([(await call("/api/item/2589")).data.item.name, (await call("/api/item/2589")).data.item.quality], ["Leinenstoff", 1], "the game name wins");
  // Spielname ohne Qualität: die API ergänzt nur die Qualität, der Name bleibt.
  await upload(snap("Region-API - Neutral", "Neutral", D + 42 * 86400 + 7300, [[4711, "Spielname", null, 100, 1, 1]]));
  r = await post([[4711, "API-Name", 2]]);
  assert.equal(r.data.written, 1);
  const it = (await call("/api/item/4711")).data.item;
  assert.deepEqual([it.name, it.quality], ["Spielname", 2]);
  // Eine ID, die kein Scan kennt, legt dieser Weg nicht an.
  r = await post([[987654, "Gibt es nicht", 1]]);
  assert.equal(r.data.written, 0);
  assert.equal((await call("/api/item/987654")).status, 404);
  // Dieselben Namen noch einmal: keine Zeile geschrieben.
  r = await post([[1080, "Schwarzes Kristallglas", 2], [2589, "Leinenstoff (API)", 3]]);
  assert.equal(r.data.written, 0);
  assert.ok(!(await call("/api/names?missing=1")).data.ids.includes(1080));
  // Ein späterer Spiel-Scan mit Namen ersetzt den API-Namen.
  await upload(snap("Region-API - Neutral", "Neutral", D + 43 * 86400, [[1080, "Name aus dem Spiel", 1, 1400, 5, 1]]));
  assert.equal((await call("/api/item/1080")).data.item.name, "Name aus dem Spiel");
  // Ein API-Scan ohne Namen löscht keinen.
  await upload(snap("Region-API - Neutral", "Neutral", D + 43 * 86400 + 3600, [[1080, null, null, 1400, 5, 1]]));
  assert.equal((await call("/api/item/1080")).data.item.name, "Name aus dem Spiel");
});

test("server: the addon data (Data.lua) for full and read access, 304 with the ETag", async () => {
  const res = await fetch(BASE + "/api/addon-data", { headers: auth });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /^-- EldoUI_MarketData 1 md1-14-\d+\n/);
  assert.match(text, /\{ key = "Region-PvE - Neutral", at = \d+, day = \d+, items = \d+, data = \[\[\n/);
  assert.match(text, /\n-- end\n$/);
  const etag = res.headers.get("etag");
  assert.equal((await fetch(BASE + "/api/addon-data", { headers: { ...auth, "If-None-Match": etag } })).status, 304);
  assert.equal((await fetch(BASE + "/api/addon-data", { headers: { Authorization: `Bearer ${SECOND}` } })).status, 200);
  assert.equal((await fetch(BASE + "/api/addon-data")).status, 401);
});

test("server: the uploader sends a scan from an EldoUI.lua and writes Data.lua over conUI's placeholder", { skip: !PWSH && "no PowerShell (pwsh or powershell.exe)" }, async () => {
  const wow = join(TMP, "wow");
  const saved = join(wow, "WTF", "Account", "TESTKONTO", "SavedVariables");
  mkdirSync(saved, { recursive: true });
  const at = D + 41 * 86400;
  const json = JSON.stringify(snap(N, "Neutral", at, [[2589, "Leinenstoff", 1, 41, 12, 2], [3820, 'Würgetang "groß"', 1, 75, 1, 1]]));
  const lua = (s) => '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n") + '"';
  // Dazu ein Scan, den die Seite ablehnt (Qualität 12): einmal gemeldet, dann nicht jede Minute neu geschickt.
  const bad = JSON.stringify(snap(H, "Horde", at, [[2589, "Leinenstoff", 12, 41, 12, 2]]));
  writeFileSync(join(saved, "EldoUI.lua"), ["EldoUIDB = {", "}", "EldoUIAuctionExport = {", `["${N}"] = ${lua(json)},`,
    `["${H}"] = ${lua(bad)},`, "}", ""].join("\r\n"), "utf8");
  const config = join(TMP, "config.json");
  writeFileSync(config, JSON.stringify({ url: BASE, token: TOKEN, wow }));
  const state = join(TMP, "state.json"), log = join(TMP, "uploader.log");
  rmSync(state, { force: true });
  // conUI liefert den Ordner mit dem Platzhalter.
  const market = join(wow, "Interface", "AddOns", "EldoUI_MarketData");
  mkdirSync(market, { recursive: true });
  const dataLua = join(market, "Data.lua");
  writeFileSync(dataLua, "-- EldoUI_MarketData 1 placeholder\nEldoUI_MarketData = nil\n-- end\n");
  const run = (cfg = config) => runPwsh(join(ROOT, "uploader", "ah-uploader.ps1"), ["-Einmal", "-Konfig", cfg, "-Zustand", state, "-Protokoll", log]);
  let res = await run();
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /2 Gegenst/);
  assert.match(res.stdout, /Horde: Scan abgelehnt, wird nicht erneut geschickt: .*Qualit/);
  const item = await call("/api/item/3820");
  assert.equal(item.data.item.name, 'Würgetang "groß"');
  // Data.lua: der Platzhalter ist ersetzt, und zwar genau durch das, was der Server liefert (mit Hinweisen, die der
  // Uploader ohne "hinweise": false anfragt; ohne Musterlauf dieselbe Datei, nur mit dem ETag auf -h0).
  assert.match(res.stdout, /Data\.lua geschrieben/);
  const served = await fetch(BASE + "/api/addon-data?hints=1", { headers: auth });
  const written = readFileSync(dataLua, "utf8");
  assert.equal(written, await served.text());
  assert.ok(written.startsWith(`-- EldoUI_MarketData 1 ${served.headers.get("etag").replace(/"/g, "")}\n`));
  assert.ok(!existsSync(dataLua + ".neu"));
  res = await run();
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.doesNotMatch(res.stdout, /geschickt/, "a sent scan is not sent again (and Data.lua is unchanged: 304)");
  assert.doesNotMatch(res.stdout, /abgelehnt/, "a rejected scan is not sent again");
  // Ein Freund mit Lese-Token: der Upload gibt 403 mit der Meldung des Workers, der Scan gilt als erledigt; die
  // Marktdaten holt er trotzdem.
  const friendConfig = join(TMP, "config-freund.json"), friendState = join(TMP, "state-freund.json");
  writeFileSync(friendConfig, JSON.stringify({ url: BASE, token: FRIEND, wow }));
  rmSync(friendState, { force: true });
  rmSync(dataLua);
  const friendRun = () => runPwsh(join(ROOT, "uploader", "ah-uploader.ps1"), ["-Einmal", "-Konfig", friendConfig, "-Zustand", friendState, "-Protokoll", log]);
  res = await friendRun();
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /Lesezugang/);
  assert.equal(readFileSync(dataLua, "utf8"), written);
  res = await friendRun();
  assert.doesNotMatch(res.stdout, /Lesezugang/, "not again");
  // http zu einem fremden Rechner: abgelehnt, bevor etwas geschickt wird.
  writeFileSync(friendConfig, JSON.stringify({ url: "http://auktionen.example.org", token: FRIEND, wow }));
  res = await friendRun();
  assert.notEqual(res.status, 0);
  assert.match(res.stdout + res.stderr, /https/);
  // Nichts Persönliches: das Protokoll und die Anfrage nennen den Kontoordner nicht.
  assert.ok(existsSync(log));
  assert.doesNotMatch(readFileSync(log, "utf8"), /TESTKONTO/);
});

test("server: the uploader against a stand-in (firewall 403, redirect, oversized market data)", { skip: !PWSH && "no PowerShell (pwsh or powershell.exe)" }, async () => {
  // Ein nachgebauter Server: der Upload bekommt eine 403-Seite einer Firewall (nicht vom Server), die Marktdaten
  // erst eine Weiterleitung (wie Cloudflare Access ohne Bypass), dann 9 MB.
  let addon = "redirect";
  const hits = { upload: 0, addon: 0, login: 0 };
  const fake = createServer((req, res) => {
    if (req.url === "/api/upload") {
      hits.upload++;
      req.resume();
      return res.writeHead(403, { "Content-Type": "text/html" }).end("<html><body>Access denied</body></html>");
    }
    if (req.url.split("?")[0] === "/api/addon-data") {
      hits.addon++;
      if (addon === "redirect") return res.writeHead(302, { Location: `http://127.0.0.1:${fake.address().port}/login` }).end();
      res.writeHead(200, { "Content-Type": "text/plain" });
      const chunk = Buffer.alloc(1024 * 1024, "1");
      for (let i = 0; i < 9; i++) res.write(chunk);
      return res.end();
    }
    if (req.url.startsWith("/login")) {
      hits.login++;
      return res.writeHead(200, { "Content-Type": "text/plain" }).end("Anmeldeseite");
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  try {
    const dir = join(TMP, "fake");
    const wow = join(dir, "wow");
    const saved = join(wow, "WTF", "Account", "K", "SavedVariables");
    mkdirSync(saved, { recursive: true });
    const json = JSON.stringify(snap(N, "Neutral", D + 41 * 86400, [[2589, "Leinenstoff", 1, 41, 12, 2]]));
    writeFileSync(join(saved, "EldoUI.lua"), ["EldoUIAuctionExport = {", `["${N}"] = "${json.replace(/"/g, '\\"')}",`, "}", ""].join("\n"));
    const market = join(wow, "Interface", "AddOns", "EldoUI_MarketData");
    mkdirSync(market, { recursive: true });
    const placeholder = "-- EldoUI_MarketData 1 placeholder\nEldoUI_MarketData = nil\n-- end\n";
    writeFileSync(join(market, "Data.lua"), placeholder);
    const config = join(dir, "config.json"), state = join(dir, "state.json"), log = join(dir, "uploader.log");
    writeFileSync(config, JSON.stringify({ url: `http://127.0.0.1:${fake.address().port}`, token: TOKEN, wow }));
    const run = () => runPwsh(join(ROOT, "uploader", "ah-uploader.ps1"), ["-Einmal", "-Konfig", config, "-Zustand", state, "-Protokoll", log]);
    let res = await run();
    assert.equal(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stdout, /403, nicht von der App/);
    assert.doesNotMatch(res.stdout, /Lesezugang/);
    assert.ok(!existsSync(state) || !readFileSync(state, "utf8").includes("Region"), "the scan is not marked as sent");
    assert.match(res.stdout, /HTTP 302 \(Weiterleitung, nicht gefolgt/);
    assert.match(res.stdout, /neuer Versuch in 60 min/);
    assert.equal(hits.login, 0, "the redirect is not followed");
    assert.equal(readFileSync(join(market, "Data.lua"), "utf8"), placeholder);
    // Noch einmal: der Scan wird wieder versucht (bleibt offen); jetzt 9 MB Marktdaten, abgebrochen.
    addon = "big";
    res = await run();
    assert.equal(hits.upload, 2, "the scan is sent again");
    assert.match(res.stdout, /größer als 8 MB, Download abgebrochen/);
    assert.equal(readFileSync(join(market, "Data.lua"), "utf8"), placeholder);
    assert.ok(!existsSync(join(market, "Data.lua.neu")));
  } finally {
    fake.closeAllConnections();
    await new Promise((r) => fake.close(r));
  }
});
