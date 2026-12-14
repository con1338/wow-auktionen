// Tests für den Leistenplaner unter /planer/: der Server (nur mit Anmeldung, Seiten mit und ohne .html, Leiste zurück
// zum Auktionshaus, nichts außerhalb des Ordners), das Update-Skript (scripts/planer-update.mjs) gegen ein kleines
// Git-Repo, das wie das Planer-Repo baut, und im Browser die Anmeldung auf einem Planer-Link (Playwright, falls
// installiert).
//   npm test
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, readlinkSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import { buildServer, mitLeiste, PLANER_LEISTE, settings } from "../server/server.mjs";
import { update, planerSettings, liveCommit } from "../scripts/planer-update.mjs";

const TOKEN = "test-token-0123456789-abcdefghij", FRIEND = "freund-token-0123456789-abcdefghij";
const DIR = mkdtempSync(join(tmpdir(), "planer-"));
after(() => rmSync(DIR, { recursive: true, force: true }));

// Ein gebauter Planer wie dist/ des Planer-Repos.
const PL = join(DIR, "dist");
mkdirSync(join(PL, "Paladin"), { recursive: true });
writeFileSync(join(PL, "index.html"), '<!doctype html><html><head><title>Planer</title></head><body class="start"><a href="Paladin/leistenplaner.html">Paladin</a></body></html>');
writeFileSync(join(PL, "Paladin", "leistenplaner.html"), "<!doctype html><html><head></head><body>Paladin-Leistenplaner</body></html>");
writeFileSync(join(PL, "robots.txt"), "User-agent: *\nDisallow: /\n");
writeFileSync(join(PL, "_headers"), "/*\n  X-Test: ja\n");
writeFileSync(join(PL, ".git-geheim"), "geheim");
writeFileSync(join(DIR, "neben.txt"), "außerhalb");
// Ein Verweis im Build, der aus dem Planer hinauszeigt (etwa auf die Secrets des Servers).
symlinkSync(join(DIR, "neben.txt"), join(PL, "verweis.html"));
symlinkSync(DIR, join(PL, "ordner"));

let server, base, cookie;
before(async () => {
  server = buildServer({ db: join(DIR, "planer.db"), planerDir: PL, workerEnv: { AH_TOKEN: TOKEN, LESE_TOKENS: `Freund:${FRIEND}` } });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  const res = await fetch(base + "/api/login", { method: "POST", body: JSON.stringify({ token: TOKEN }) });
  cookie = res.headers.get("set-cookie").split(";")[0];
});
after(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

// Roh über node:http, damit Pfade wie /../ und %2e%2e unverändert ankommen.
function raw(path, { method = "GET", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(base + "/", { method, path, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    req.end();
  });
}
const withLogin = (extra = {}) => ({ headers: { Cookie: cookie, ...extra } });

test("planer: settings default to the folder the update script switches", () => {
  assert.equal(settings({}).planerDir, "/var/lib/wow-planer/aktuell");
  assert.equal(settings({ PLANER_DIR: "/srv/planer" }).planerDir, "/srv/planer");
  const p = planerSettings({});
  assert.deepEqual([p.root, p.repo, p.branch, p.key],
    ["/var/lib/wow-planer", "git@github.com:con1338/World-of-Warcraft.git", "main", "/var/lib/wow-planer/deploy-key"]);
});

test("planer: /planer redirects to /planer/ and keeps the query", async () => {
  const r = await raw("/planer?x=1");
  assert.equal(r.status, 301);
  assert.equal(r.headers.location, "/planer/?x=1");
});

test("planer: without login the auction page with the login form, status 401, nothing cached", async () => {
  for (const path of ["/planer/", "/planer/Paladin/leistenplaner.html", "/planer/gibt-es-nicht"]) {
    const r = await raw(path);
    assert.equal(r.status, 401, path);
    assert.match(r.text, /<script src="\/app\.js"><\/script>/, path);
    assert.doesNotMatch(r.text, /Paladin-Leistenplaner|wowah-leiste/, path);
    assert.equal(r.headers["cache-control"], "no-store");
    assert.equal(r.headers["x-robots-tag"], "noindex, nofollow", "headers from public/_headers");
  }
  const head = await raw("/planer/", { method: "HEAD" });
  assert.deepEqual([head.status, head.text], [401, ""]);
  // Ein ETag aus einer früheren Anmeldung hilft auch nicht.
  const etag = (await raw("/planer/", withLogin())).headers.etag;
  assert.equal((await raw("/planer/", { headers: { "If-None-Match": etag } })).status, 401);
  // Ein falsches Cookie oder ein falscher Token helfen nicht.
  assert.equal((await raw("/planer/", { headers: { Cookie: "ah_sitzung=falsch" } })).status, 401);
  assert.equal((await raw("/planer/", { headers: { Authorization: "Bearer falsch-falsch-falsch-falsch" } })).status, 401);
});

test("planer: with login the pages, with and without .html, each with the bar back to the auction house", async () => {
  const start = await raw("/planer/", withLogin());
  assert.equal(start.status, 200);
  assert.equal(start.headers["content-type"], "text/html; charset=utf-8");
  assert.equal(start.headers["cache-control"], "private, no-cache", "never in a shared cache");
  assert.ok(start.text.startsWith('<!doctype html><html><head><title>Planer</title></head><body class="start">' + PLANER_LEISTE));
  assert.equal(start.text.split(PLANER_LEISTE).length - 1, 1, "the bar once");
  for (const path of ["/planer/Paladin/leistenplaner.html", "/planer/Paladin/leistenplaner"]) {
    const r = await raw(path, withLogin());
    assert.equal(r.status, 200, path);
    assert.match(r.text, /<body><style>#wowah-leiste.*Paladin-Leistenplaner/s, path);
  }
  // Andere Dateien ohne Leiste.
  const robots = await raw("/planer/robots.txt", withLogin());
  assert.deepEqual([robots.status, robots.text, robots.headers["content-type"]], [200, "User-agent: *\nDisallow: /\n", "text/plain; charset=utf-8"]);
  // Lesezugang genügt, auch als Bearer.
  const friend = await fetch(base + "/api/login", { method: "POST", body: JSON.stringify({ token: FRIEND }) });
  const friendCookie = friend.headers.get("set-cookie").split(";")[0];
  assert.equal((await raw("/planer/", { headers: { Cookie: friendCookie } })).status, 200);
  assert.equal((await raw("/planer/", { headers: { Authorization: `Bearer ${FRIEND}` } })).status, 200);
});

test("planer: ETag and 304, HEAD without body, only GET and HEAD", async () => {
  const first = await raw("/planer/", withLogin());
  assert.match(first.headers.etag, /^"p[0-9a-f]+-[0-9a-f]+-[0-9a-f]{8}"$/, "pages: with a hash of the bar");
  assert.match((await raw("/planer/robots.txt", withLogin())).headers.etag, /^"p[0-9a-f]+-[0-9a-f]+"$/);
  const again = await raw("/planer/", withLogin({ "If-None-Match": first.headers.etag }));
  assert.deepEqual([again.status, again.text], [304, ""]);
  const head = await raw("/planer/", { method: "HEAD", ...withLogin() });
  assert.deepEqual([head.status, head.text, head.headers["content-length"]], [200, "", String(Buffer.byteLength(first.text))]);
  const post = await raw("/planer/", { method: "POST", ...withLogin() });
  assert.deepEqual([post.status, post.headers.allow], [405, "GET, HEAD"]);
});

test("planer: nothing outside the folder, no hidden files, no _headers", async () => {
  for (const path of ["/planer/_headers", "/planer/.git-geheim", "/planer/../neben.txt", "/planer/%2e%2e/neben.txt", "/planer/..%2fneben.txt",
    "/planer/Paladin/..%2f..%2fneben.txt", "/planer/%00", "/planer/%E0%A4%A", "/planer/gibt-es-nicht", "/planer/Paladin",
    "/planer/verweis.html", "/planer/verweis", "/planer/ordner/neben.txt"]) {
    const r = await raw(path, withLogin());
    assert.ok(r.status === 404 || (r.status === 200 && !r.text.includes("außerhalb")), `${path}: ${r.status}`);
    assert.doesNotMatch(r.text, /außerhalb|geheim|X-Test/, path);
    if (r.status === 404) assert.match(r.text, /Diese Seite gibt es im Planer nicht/, path);
  }
});

test("planer: not built yet (or no folder set) answers 503 after the login check", async () => {
  for (const planerDir of [join(DIR, "fehlt"), null]) {
    const s = buildServer({ db: join(DIR, "leer.db"), planerDir, workerEnv: { AH_TOKEN: TOKEN } });
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${s.address().port}/planer/`;
    assert.equal((await fetch(url)).status, 401, "login first");
    const r = await fetch(url, { headers: { Cookie: cookie } });
    assert.equal(r.status, 503);
    assert.match(await r.text(), /noch nicht gebaut/);
    s.closeAllConnections();
    await new Promise((r2) => s.close(r2));
  }
});

test("planer: the bar goes after the first <body>, a page without one stays as it is", () => {
  assert.equal(mitLeiste('<html><BODY data-x="1">a<body>'), `<html><BODY data-x="1">${PLANER_LEISTE}a<body>`);
  assert.equal(mitLeiste("<html><bodyx>"), "<html><bodyx>");
  assert.match(PLANER_LEISTE, /@media print\{#wowah-leiste\{display:none\}\}/, "not on the printed cheat sheet");
});

// ---------------------------------------------------------------------------
// Update-Skript gegen ein kleines Repo, das wie das Planer-Repo baut (tools/bauen.mjs → dist/)
// ---------------------------------------------------------------------------
const SRC = join(DIR, "quelle");
function git(args, cwd = SRC) {
  const r = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
function commit(message, files = {}, remove = []) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(SRC, name, ".."), { recursive: true });
    writeFileSync(join(SRC, name), text);
  }
  for (const name of remove) rmSync(join(SRC, name));
  git(["add", "-A"]);
  git(["commit", "-q", "-m", message]);
  return git(["rev-parse", "HEAD"]);
}
const BAUEN = `import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { execSync } from "node:child_process";
if (existsSync("kaputt")) { console.error("Prüfung: 1 Fehler"); process.exit(1); }
if (existsSync("absturz")) process.kill(process.pid, "SIGKILL");
mkdirSync("dist/Paladin", { recursive: true });
const sha = execSync("git rev-parse HEAD").toString().trim();
writeFileSync("dist/index.html", "<!doctype html><html><body><p id=stand>" + sha + "</p></body></html>");
writeFileSync("dist/Paladin/leistenplaner.html", "<!doctype html><html><body>Paladin</body></html>");
console.log("Build fertig: 2 Dateien in dist/");
`;

test("update script: builds, switches, skips an unchanged main, keeps the old version when the check fails", async () => {
  mkdirSync(SRC);
  git(["init", "-q", "-b", "main"]);
  const c1 = commit("eins", { "tools/bauen.mjs": BAUEN, "README.md": "Planer\n" });
  const root = join(DIR, "root"), cfg = { root, repo: SRC, branch: "main", key: join(root, "deploy-key") };
  const quiet = () => {};

  let r = update(cfg, quiet);
  assert.deepEqual([r.status, r.commit, r.vorher], ["neu", c1, null]);
  assert.equal(readlinkSync(join(root, "aktuell")), join("versionen", c1), "relative link");
  assert.match(readFileSync(join(root, "aktuell", "index.html"), "utf8"), new RegExp(c1));
  assert.equal(liveCommit(root), c1);

  // Der Server zeigt, worauf „aktuell“ zeigt, ohne Neustart.
  const s = buildServer({ db: join(DIR, "upd.db"), planerDir: join(root, "aktuell"), workerEnv: { AH_TOKEN: TOKEN } });
  await new Promise((res) => s.listen(0, "127.0.0.1", res));
  const page = async () => (await fetch(`http://127.0.0.1:${s.address().port}/planer/`, { headers: { Cookie: cookie } })).text();
  assert.match(await page(), new RegExp(c1));

  r = update(cfg, quiet);
  assert.deepEqual([r.status, r.commit], ["aktuell", c1], "nothing new on main");

  // Die Prüfung schlägt fehl: Online bleibt c1, derselbe Commit wird nicht noch einmal gebaut.
  const c2 = commit("kaputt", { kaputt: "1" });
  r = update(cfg, quiet);
  assert.deepEqual([r.status, r.commit, r.vorher, r.wiederholt], ["fehlgeschlagen", c2, c1, undefined]);
  assert.match(r.ausgabe, /Prüfung: 1 Fehler/);
  assert.equal(liveCommit(root), c1);
  assert.equal(readFileSync(join(root, "fehlgeschlagen"), "utf8").trim(), c2);
  r = update(cfg, quiet);
  assert.deepEqual([r.status, r.wiederholt], ["fehlgeschlagen", true]);
  assert.match(await page(), new RegExp(c1), "still the old version");

  // Der nächste Commit wird wieder gebaut; danach bleiben nur die neue und die vorige Version.
  const c3 = commit("heil", {}, ["kaputt"]);
  r = update(cfg, quiet);
  assert.deepEqual([r.status, r.commit, r.vorher], ["neu", c3, c1]);
  assert.equal(existsSync(join(root, "fehlgeschlagen")), false);
  assert.match(await page(), new RegExp(c3));
  // Was im Checkout liegen blieb (ein alter Build, eine fremde Datei), räumt git clean vor dem Build weg.
  const c4 = commit("vier", { "README.md": "Planer 4\n" });
  mkdirSync(join(root, "repo", "dist"), { recursive: true });
  writeFileSync(join(root, "repo", "dist", "alt.html"), "alt");
  writeFileSync(join(root, "repo", "muell.txt"), "muell");
  const logs = [];
  r = update(cfg, (m) => logs.push(m));
  assert.deepEqual([r.status, r.commit, r.vorher], ["neu", c4, c3]);
  assert.deepEqual(readdirSync(join(root, "versionen")).sort(), [c3, c4].sort());
  assert.equal(existsSync(join(root, "versionen", c4, "alt.html")), false);
  assert.equal(existsSync(join(root, "repo", "muell.txt")), false);
  assert.ok(!logs.some((m) => /klone/.test(m)), "without cloning again");

  // Ein abgebrochener Build (SIGKILL wie bei zu wenig Speicher) zählt nicht als durchgefallen.
  commit("absturz", { absturz: "1" });
  assert.throws(() => update(cfg, quiet), /abgebrochen \(SIGKILL\)/);
  assert.equal(existsSync(join(root, "fehlgeschlagen")), false);
  assert.equal(liveCommit(root), c4);

  // Eine liegengebliebene Sperrdatei von git (Neustart mitten im Holen): Der Checkout wird neu geklont.
  writeFileSync(join(root, "repo", ".git", "index.lock"), "");
  const c6 = commit("ohne absturz", {}, ["absturz"]);
  logs.length = 0;
  r = update(cfg, (m) => logs.push(m));
  assert.deepEqual([r.status, r.commit, r.vorher], ["neu", c6, c4]);
  assert.ok(logs.some((m) => /git checkout ist gescheitert.*klone den Checkout neu/.test(m)), logs.join("\n"));
  assert.match(await page(), new RegExp(c6));

  // Eine neue Adresse des Repos gilt ohne neues Klonen.
  const moved = join(DIR, "quelle-neu");
  spawnSync("git", ["clone", "-q", "--bare", SRC, moved]);
  rmSync(SRC, { recursive: true, force: true });
  r = update({ ...cfg, repo: moved }, quiet);
  assert.deepEqual([r.status, r.commit], ["aktuell", c6]);
  assert.equal(git(["remote", "get-url", "origin"], join(root, "repo")), moved);

  s.closeAllConnections();
  await new Promise((res) => s.close(res));
});

test("update script: a repository that cannot be reached throws and changes nothing", () => {
  const root = join(DIR, "root-fehlt");
  assert.throws(() => update({ root, repo: join(DIR, "gibt-es-nicht"), branch: "main", key: join(root, "deploy-key") }, () => {}), /git clone ist gescheitert/);
  assert.equal(liveCommit(root), null);
});

// ---------------------------------------------------------------------------
// Im Browser
// ---------------------------------------------------------------------------
let chromium = null;
try { ({ chromium } = createRequire(import.meta.url)("playwright")); } catch { /* ohne Playwright übersprungen */ }

test("page: a planer link asks for the login, then opens the planer with its #-part; the header has the tab", { skip: chromium ? false : "Playwright fehlt" }, async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(base + "/planer/Paladin/leistenplaner#heal/spick");
    await page.waitForSelector("#token");
    assert.match(await page.textContent("#login"), /Leistenplaner braucht dieselbe Anmeldung/);
    assert.equal(await page.getAttribute("nav a.on", "data-nav"), "planer");
    await page.fill("#token", TOKEN);
    await page.click("#login button");
    await page.waitForSelector("#wowah-leiste");
    assert.equal(new URL(page.url()).hash, "#heal/spick");
    assert.equal(new URL(page.url()).search, "", "?neu=… is gone again");
    assert.equal(await page.evaluate(() => sessionStorage.getItem("ah-planer-neu")), null, "the planer clears the guard");
    assert.match(await page.textContent("body"), /Paladin-Leistenplaner/);
    await page.click("#wowah-leiste a[href='/']");
    await page.waitForSelector("nav a[data-nav=planer]");
    assert.equal(await page.getAttribute("nav a[data-nav=planer]", "href"), "/planer/");
    await page.click("nav a[data-nav=planer]");
    await page.waitForSelector("body.start #wowah-leiste");
    // Ein Link von einer anderen Seite (hier localhost statt 127.0.0.1) schickt das Cookie (SameSite=Strict) nicht
    // mit: Der Server zeigt das Anmeldefeld, die Seite merkt die Anmeldung und lädt neu, dann kommt der Planer.
    const fresh = await browser.newContext();
    await fresh.addCookies([{ name: "ah_sitzung", value: cookie.split("=")[1], url: base, sameSite: "Strict" }]);
    const p2 = await fresh.newPage();
    const seen = [];
    p2.on("response", (r) => { if (r.url().includes("/planer/Paladin")) seen.push(r.status()); });
    await p2.goto(base.replace("127.0.0.1", "localhost") + "/");
    await p2.evaluate((url) => { location.href = url; }, base + "/planer/Paladin/leistenplaner#tank");
    await p2.waitForSelector("#wowah-leiste");
    assert.deepEqual(seen, [401, 200], "first without the cookie, then with it");
    assert.equal(new URL(p2.url()).hash, "#tank");
    assert.equal(new URL(p2.url()).search, "");

    // Schickt ein Browser das Cookie nie mit, lädt die Seite nicht endlos: einmal, dann ein Link auf dieselbe Stelle.
    const p3 = await fresh.newPage();
    const tries = [];
    const loginPage = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
    await p3.route((url) => url.pathname.startsWith("/planer/"), async (route, req) => {
      tries.push(req.url());
      await route.fulfill({ status: 401, contentType: "text/html; charset=utf-8", body: loginPage });
    });
    await p3.goto(base + "/planer/Paladin/leistenplaner#heal");
    await p3.waitForSelector("text=Der Planer lädt gerade nicht");
    assert.equal(tries.length, 2, tries.join("\n"));
    assert.match(await p3.getAttribute(".msg a", "href"), /^\/planer\/Paladin\/leistenplaner\?neu=\d+#heal$/);
    await fresh.close();
  } finally {
    await browser.close();
  }
});
