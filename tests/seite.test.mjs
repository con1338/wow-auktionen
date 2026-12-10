// Die Seite im Browser (Playwright, falls installiert) gegen den eigenen Node-Server mit drei Häusern:
// welche zwei Häuser „Beide Häuser“ und die Gegenstandsseite vergleichen, Standard Horde gegen Neutral,
// die Wahl bleibt im Browser; dazu der Hinweis auf den Lesezugang.
//   npm test
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../server/server.mjs";

let chromium = null;
try { ({ chromium } = createRequire(import.meta.url)("playwright")); } catch { /* ohne Playwright übersprungen */ }
const skip = chromium ? false : "Playwright fehlt";

const TOKEN = "test-token-0123456789-abcdefghij", FRIEND = "freund-token-0123456789-abcdefghij";
const DIR = mkdtempSync(join(tmpdir(), "seite-"));
let server, base, browser;

before(async () => {
  if (skip) return;
  server = buildServer({ db: join(DIR, "seite.db"), workerEnv: { AH_TOKEN: TOKEN, LESE_TOKENS: `Freund:${FRIEND}` } });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  const now = Math.floor(Date.now() / 1000);
  // Leinenstoff: Neutral 100, Horde 150, Allianz 50 Kupfer, gestern und heute.
  for (const [kind, price] of [["Neutral", 100], ["Horde", 150], ["Alliance", 50]]) {
    for (const at of [now - 86400, now - 60]) {
      const res = await fetch(base + "/api/upload", { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ v: 1, house: `Region-PvE - ${kind}`, kind, at, listings: 2, items: [[2589, "Leinenstoff", 1, price, 10, 2], [2592, "Wollstoff", 1, price * 2, 5, 1]] }) });
      assert.equal(res.status, 200);
    }
  }
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  if (server) {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  rmSync(DIR, { recursive: true, force: true });
});

async function loggedIn(token) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(base + "/");
  await page.fill("#token", token);
  await page.click("#login button");
  await page.waitForSelector("h1:has-text('Übersicht')");
  return { context, page };
}
const headers = (page, sel) => page.$$eval(`${sel} thead th`, (ths) => ths.map((th) => th.textContent.trim()));

test("page: the overview shows all three houses", { skip }, async () => {
  const { context, page } = await loggedIn(TOKEN);
  const titles = await page.$$eval(".grid:first-of-type .card h2", (hs) => hs.map((h) => h.textContent));
  assert.equal(titles.length, 3, titles.join());
  await context.close();
});

test("page: Beide Häuser compares Horde with Neutral by default, the choice stays", { skip }, async () => {
  const { context, page } = await loggedIn(TOKEN);
  await page.goto(base + "/#/vergleich");
  await page.waitForSelector("#cTable table");
  let cols = await headers(page, "#cTable");
  assert.ok(cols.some((c) => /Horde zu Neutral/.test(c)), cols.join(" | "));
  assert.ok(!cols.some((c) => /Allianz/.test(c)), "only the two chosen houses");
  // Leinenstoff: Horde 150 zu Neutral 100 = +50 %.
  assert.match(await page.textContent("#cTable tbody"), /\+50/);
  await page.selectOption("#pairB", "Region-PvE - Alliance");
  await page.waitForFunction(() => [...document.querySelectorAll("#cTable thead th")].some((th) => /Allianz zu Neutral/.test(th.textContent)));
  assert.match(await page.textContent("#cTable tbody"), /−50|-50/);
  // Neu geladen: dieselbe Wahl.
  await page.reload();
  await page.waitForSelector("#cTable table");
  cols = await headers(page, "#cTable");
  assert.ok(cols.some((c) => /Allianz zu Neutral/.test(c)), cols.join(" | "));
  // Dasselbe Haus zweimal: die beiden tauschen.
  await page.selectOption("#pairA", "Region-PvE - Alliance");
  await page.waitForFunction(() => [...document.querySelectorAll("#cTable thead th")].some((th) => /Neutral zu Allianz/.test(th.textContent)));
  await context.close();
});

test("page: the item page shows all houses, the difference for the chosen pair", { skip }, async () => {
  const { context, page } = await loggedIn(TOKEN);
  await page.goto(base + "/#/item/2589");
  await page.waitForSelector("#dayTable table");
  assert.equal(await page.$$eval(".grid .card h2", (hs) => hs.length), 3);
  let cols = await headers(page, "#dayTable");
  assert.ok(cols.some((c) => /Horde zu Neutral/.test(c)), cols.join(" | "));
  assert.equal(cols.filter((c) => /Tiefst/.test(c)).length, 3, "all three houses in the table");
  await page.selectOption("#pairA", "Region-PvE - Alliance");
  await page.waitForFunction(() => [...document.querySelectorAll("#dayTable thead th")].some((th) => /Horde zu Allianz/.test(th.textContent)));
  assert.match(await page.textContent("#dayTable tbody"), /\+200/);
  await context.close();
});

test("page: the read-access note follows the login", { skip }, async () => {
  const { context, page } = await loggedIn(FRIEND);
  assert.match(await page.textContent("footer"), /Mit Lesezugang angemeldet/);
  await context.clearCookies();
  await page.goto(base + "/#/vergleich");
  await page.waitForSelector("#token");
  assert.doesNotMatch(await page.textContent("footer"), /Lesezugang/);
  await context.close();
});

test("page: swapping on the item page uses the current pair and redraws the fields", { skip }, async () => {
  const { context, page } = await loggedIn(TOKEN);
  await page.goto(base + "/#/item/2589");
  await page.waitForSelector("#dayTable table");
  const diffHeader = () => page.$$eval("#dayTable thead th", (ths) => ths.map((th) => th.textContent.trim()).find((t) => / zu /.test(t)));
  await page.selectOption("#pairA", "Region-PvE - Alliance");
  await page.selectOption("#pairB", "Region-PvE - Neutral");
  assert.equal(await diffHeader(), "Neutral zu Allianz");
  // Dasselbe Haus wie im anderen Feld: tauschen, nicht „Neutral zu Neutral“.
  await page.selectOption("#pairA", "Region-PvE - Neutral");
  assert.equal(await diffHeader(), "Allianz zu Neutral");
  assert.deepEqual([await page.inputValue("#pairB"), await page.inputValue("#pairA")], ["Region-PvE - Alliance", "Region-PvE - Neutral"], "fields redrawn");
  assert.deepEqual(JSON.parse(await page.evaluate(() => localStorage.getItem("ah-vergleich"))), ["Region-PvE - Neutral", "Region-PvE - Alliance"]);
  await context.close();
});

test("page: a stored pair with the same house twice is ignored", { skip }, async () => {
  const { context, page } = await loggedIn(TOKEN);
  await page.evaluate(() => localStorage.setItem("ah-vergleich", JSON.stringify(["Region-PvE - Horde", "Region-PvE - Horde"])));
  await page.goto(base + "/#/vergleich");
  await page.waitForSelector("#cTable table");
  const cols = await headers(page, "#cTable");
  assert.ok(cols.some((c) => /Horde zu Neutral/.test(c)), cols.join(" | "));
  await context.close();
});

// Zuletzt, weil es ein viertes Haus anlegt.
test("page: a house key with HTML in it stays text in the pair fields", { skip }, async () => {
  const evil = `Region-"><img src=x onerror="window.__xss=1"> - Horde`;
  const res = await fetch(base + "/api/upload", { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ v: 1, house: evil, kind: "Horde", at: Math.floor(Date.now() / 1000) - 30, listings: 1, items: [[2589, "Leinenstoff", 1, 120, 1, 1]] }) });
  assert.equal(res.status, 200);
  const { context, page } = await loggedIn(TOKEN);
  await page.goto(base + "/#/vergleich");
  await page.waitForSelector("#cTable table");
  const values = await page.$$eval("#pairB option", (os) => os.map((o) => o.value));
  assert.ok(values.includes(evil), values.join(" | "));
  assert.equal(await page.$$eval("img", (imgs) => imgs.length), 0);
  assert.equal(await page.evaluate(() => window.__xss), undefined);
  await context.close();
});
