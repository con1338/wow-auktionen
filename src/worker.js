// Die App-Logik der Auktionshaus-Seite: ein fetch-Handler (Request → Response) für /api/*. Er läuft im
// Node-Server (server/server.mjs), der auch die Seiten aus public/ ausliefert; env.DB ist die Datenbank-Schicht
// über SQLite (server/d1.mjs). Die Seiten selbst enthalten keine Daten.
//   POST /api/upload   ein Vollscan von conUI (Authorization: Bearer <AH_TOKEN>), vom Uploader auf dem PC
//   POST /api/login    Anmeldung im Browser mit demselben Token oder einem Lese-Token, setzt ein Cookie (ein Jahr)
//   POST /api/logout
//   GET  /api/status   die Häuser mit ihrem letzten Scan und die Scans der letzten Wochen
//   GET  /api/search?q=Leinen
//   GET  /api/names           alle bekannten Namen [[ID, Name, Qualität], ...]
//   GET  /api/names?missing=1 die IDs ohne Namen {"ids": [...]} (für den Namensabruf von Blizzard)
//   POST /api/names           Namen von Blizzards API {"items": [[ID, Name, Qualität], ...]}, nur mit AH_TOKEN;
//                             füllt nur Lücken, Namen aus Spiel-Scans gehen vor
//   GET  /api/addon-data      die fertige Data.lua fürs Addon EldoUI_MarketData, Format 1 nach dem Vertrag von conUI
//                             (ETag, 304; src/addon.js)
//   GET  /api/item/2589
//   GET  /api/scan?house=1[&before=<Unix-Zeit>]   der ganze Scan als JSON, wie conUI ihn schrieb
//
// Zugänge: AH_TOKEN darf alles. Die optionale Variable LESE_TOKENS ("Name:Token", getrennt durch Komma oder
// Zeilenumbruch) gibt Freunden einen Lesezugang: alle GET-Endpunkte, aber kein Upload. Das Cookie eines
// Lesezugangs hängt an dessen Token; wer seinen Eintrag aus LESE_TOKENS löscht, ist sofort abgemeldet.
//
// Daten: pro Scan eine Zeile in scans (der Text, KEEP_SCAN_DAYS lang) und pro Gegenstand, Haus und Tag eine
// Zeile in daily, die spätere Scans desselben Tages nur ändern, wenn sich etwas geändert hat. Ein Vollscan mit
// 7.000 Gegenständen schreibt also höchstens ~7.000 Zeilen.
//
// Aufbewahrung, per Umgebung einstellbar:
//   KEEP_SCAN_DAYS   rohe Scans, Standard 183 Tage (gezählt ab dem neuesten Scan des Hauses). Sie sind der einzige
//                    Stundenverlauf; die Musterauswertung braucht viele Wochen davon (Wochentag, Uhrzeit).
//   KEEP_DAILY_DAYS  Tageszeilen, Standard 183 Tage (6 Monate). Der erste Upload jedes Berliner Tages löscht
//                    einmal alles, was älter ist (liest dabei einmal ganz daily; kein Index auf day).

import { addonStamp, addonEtag, buildAddonData, renderAddonLua, hintRun, buildAddonHints } from "./addon.js";

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS houses (id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, name TEXT, quality INTEGER)`,
  `CREATE TABLE IF NOT EXISTS scans (id INTEGER PRIMARY KEY, house INTEGER NOT NULL, at INTEGER NOT NULL,
     listings INTEGER NOT NULL, items INTEGER NOT NULL, data TEXT NOT NULL, UNIQUE (house, at))`,
  // Für /api/status (die neuesten Scans aller Häuser): ohne ihn läse es bei 183 Tagen jede der ~13.000 Zeilen.
  `CREATE INDEX IF NOT EXISTS scans_at ON scans (at)`,
  `CREATE TABLE IF NOT EXISTS daily (item INTEGER NOT NULL, house INTEGER NOT NULL, day INTEGER NOT NULL,
     low INTEGER NOT NULL, last INTEGER NOT NULL, units INTEGER NOT NULL, offers INTEGER NOT NULL, seen INTEGER NOT NULL,
     PRIMARY KEY (item, house, day)) WITHOUT ROWID`,
  // Kleine Merkzettel, z. B. an welchem Tag daily zuletzt aufgeräumt wurde.
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)`,
  // Musterauswertung (scripts/muster-analyse.mjs): je Lauf eine Zeile mit Kosten und Claudes Zusammenfassung, je
  // Muster eine in muster (daten: Regel, Backtest und Menge als JSON). Es bleiben die letzten 60 Läufe.
  `CREATE TABLE IF NOT EXISTS muster_laeufe (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, von INTEGER NOT NULL,
     bis INTEGER NOT NULL, scans INTEGER NOT NULL, status TEXT NOT NULL, modell TEXT, kosten REAL NOT NULL DEFAULT 0,
     tokens_ein INTEGER, tokens_aus INTEGER, zusammenfassung TEXT, pruefen TEXT, info TEXT)`,
  `CREATE TABLE IF NOT EXISTS muster (lauf INTEGER NOT NULL, id TEXT NOT NULL, art TEXT NOT NULL, house INTEGER NOT NULL,
     item INTEGER NOT NULL, platz INTEGER NOT NULL, urteil TEXT, rang INTEGER, titel TEXT, erklaerung TEXT,
     handlung TEXT, risiko TEXT, daten TEXT NOT NULL, PRIMARY KEY (lauf, id)) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS muster_item ON muster (item, lauf)`,
];

const KEEP_SCAN_DAYS = 183;
const KEEP_DAILY_DAYS = 183;
// Eine Zahl von Tagen aus der Umgebung (ganz, mindestens 1), sonst fallback.
export function daysOf(value, fallback) {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\s*\d+\s*$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(n) && n >= 1 ? n : fallback;
}
// Das neutrale Haus zuerst, dann die Fraktionshäuser: so stehen sie überall in derselben Reihenfolge.
const HOUSE_ORDER = "ORDER BY h.kind <> 'Neutral', h.key";
const COOKIE = "ah_sitzung";
const KINDS = new Set(["Alliance", "Horde", "Neutral"]);

let schemaReady = null;
function ensureSchema(db) {
  if (!schemaReady) {
    schemaReady = db.batch(SCHEMA.map((sql) => db.prepare(sql))).catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

// Der Kalendertag in Berlin als Tage seit 1970: ein Scan um 0:30 Uhr gehört zum neuen Tag.
const BERLIN = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit" });
export function berlinDay(at) {
  return Math.floor(Date.parse(BERLIN.format(new Date(at * 1000)) + "T00:00:00Z") / 86400000);
}

// Prüft einen Scan, wie conUI ihn schreibt (Format v1, siehe README). Gibt eine Fehlermeldung oder null zurück.
export function checkSnapshot(snap, now = Math.floor(Date.now() / 1000)) {
  if (!snap || typeof snap !== "object" || Array.isArray(snap)) return "kein JSON-Objekt";
  if (snap.v !== 1) return "unbekannte Version " + JSON.stringify(snap.v);
  if (typeof snap.house !== "string" || snap.house.length < 3 || snap.house.length > 100) return "house fehlt";
  if (!KINDS.has(snap.kind)) return "kind muss Alliance, Horde oder Neutral sein";
  if (!Number.isInteger(snap.at) || snap.at < 1577836800 || snap.at > now + 86400) return "at ist keine plausible Zeit";
  if (!Number.isInteger(snap.listings) || snap.listings < 0 || snap.listings > 100_000_000) return "listings fehlt";
  if (!Array.isArray(snap.items) || snap.items.length > 200000) return "items fehlt";
  // Obergrenzen weit über allem Echten (Preis bis 1 Mrd. Gold, Stück bis 10 Mrd.), aber unter 2^53.
  const whole = (n, min, max = 1e13) => Number.isSafeInteger(n) && n >= min && n <= max;
  for (let i = 0; i < snap.items.length; i++) {
    const row = snap.items[i];
    if (!Array.isArray(row) || row.length !== 6) return `items[${i}] hat nicht 6 Felder`;
    const [id, name, quality, low, units, offers] = row;
    if (!whole(id, 1)) return `items[${i}]: ID`;
    if (name !== null && (typeof name !== "string" || name.length > 200)) return `items[${i}]: Name`;
    if (quality !== null && !(Number.isInteger(quality) && quality >= 0 && quality <= 9)) return `items[${i}]: Qualität`;
    if (!whole(low, 1) || !whole(units, 0, 1e10) || !whole(offers, 0, 1e8)) return `items[${i}]: Preis, Stück oder Angebote`;
  }
  return null;
}

const enc = new TextEncoder();

function b64url(buffer) {
  let text = "";
  for (const byte of new Uint8Array(buffer)) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hmac(secret, text) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(text)));
}

// Vergleich in fester Zeit: über die HMACs beider Texte, dann sind beide gleich lang.
async function same(given, expected) {
  if (typeof given !== "string" || typeof expected !== "string") return false;
  const salt = "vergleich";
  const [a, b] = await Promise.all([hmac(salt, given), hmac(salt, expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0 && a.length === b.length;
}

function tokenOf(env) {
  const token = env.AH_TOKEN;
  return typeof token === "string" && token.length >= 20 ? token : null;
}

const sessionValue = (token) => hmac(token, "ah-sitzung-v1");
// Cookies eines Lesezugangs beginnen mit "l.", damit nur sie gegen die Lese-Tokens geprüft werden.
const READER_PREFIX = "l.";
const readerSessionValue = async (token) => READER_PREFIX + await hmac(token, "ah-lesen-v1");

// Die Lese-Tokens aus LESE_TOKENS. Ungültige Einträge fallen weg: ohne Name, Token unter 20 Zeichen oder mit
// Leerzeichen, und ein Token gleich dem AH_TOKEN (sonst ergäbe er vollen Zugang, und Löschen beendete nichts).
// skipped zählt sie nach Grund, ohne je einen Token zu nennen.
export function parseReaderTokens(text, fullToken = null) {
  const list = [], skipped = {};
  const skip = (why) => { skipped[why] = (skipped[why] || 0) + 1; };
  if (typeof text !== "string") return { list, skipped };
  for (const raw of text.split(/[,\r\n]+/)) {
    const entry = raw.trim();
    if (!entry) continue;
    const colon = entry.indexOf(":");
    const name = colon < 0 ? "" : entry.slice(0, colon).trim(), token = colon < 0 ? "" : entry.slice(colon + 1).trim();
    if (!name) skip("ohne Name:Token");
    else if (token.length < 20) skip("Token unter 20 Zeichen");
    else if (token.length > 512) skip("Token über 512 Zeichen");
    else if (/\s/.test(token)) skip("Leerzeichen im Token");
    else if (fullToken !== null && token === fullToken) skip("gleich dem AH_TOKEN");
    else list.push({ name, token });
  }
  return { list, skipped };
}
export const readerTokens = (text, fullToken = null) => parseReaderTokens(text, fullToken).list;

// Die Cookie-Werte der Lesezugänge, einmal je Prozess und Inhalt von LESE_TOKENS (und AH_TOKEN) berechnet
// (HMAC je Anfrage wäre unnötige Arbeit). Ungültige Einträge meldet dieselbe Berechnung einmal im Log.
let readerCache = { source: null, list: [] };
async function readersOf(env) {
  const text = typeof env.LESE_TOKENS === "string" ? env.LESE_TOKENS : "";
  const full = tokenOf(env);
  const source = text + "\u0000" + (full ?? "");
  if (readerCache.source !== source) {
    const { list, skipped } = parseReaderTokens(text, full);
    const why = Object.entries(skipped);
    if (why.length) {
      const count = why.reduce((n, [, k]) => n + k, 0);
      console.warn(`LESE_TOKENS: ${count} ungültige Einträge übergangen (${why.map(([w, k]) => `${k}× ${w}`).join(", ")})`);
    }
    readerCache = { source, list: await Promise.all(list.map(async (r) => ({ ...r, cookie: await readerSessionValue(r.token) }))) };
  }
  return readerCache.list;
}

// Der Cookie-Wert des Lesezugangs zu einem eingegebenen Token, oder null. Ein HMAC für den eingegebenen Token,
// dann ein Vergleich gegen alle gespeicherten Werte, ohne frühen Abbruch, egal wie viele Einträge es gibt.
async function readerMatch(env, given) {
  const readers = await readersOf(env);
  if (!readers.length || typeof given !== "string" || given.length < 20 || given.length > 512) return null;
  const candidate = await readerSessionValue(given);
  let found = null;
  for (const r of readers) if (sameFixed(candidate, r.cookie)) found = r.cookie;
  return found;
}

// Vergleich gleich langer, abgeleiteter Werte (HMACs) ohne frühen Abbruch. Die Länge ist kein Geheimnis.
function sameFixed(given, expected) {
  if (typeof given !== "string" || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

function cookieOf(request, name) {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}

// Wer fragt: "full" (AH_TOKEN als Bearer oder sein Cookie), "read" (ein Lese-Token als Bearer oder sein Cookie)
// oder null. Auch für den Planer unter /planer/ (server/server.mjs).
export async function access(request, env) {
  const token = tokenOf(env);
  if (!token) return null;
  const auth = request.headers.get("Authorization") || "";
  if (auth.startsWith("Bearer ")) {
    const given = auth.slice(7).trim();
    if (await same(given, token)) return "full";
    return (await readerMatch(env, given)) ? "read" : null;
  }
  const cookie = cookieOf(request, COOKIE);
  if (!cookie) return null;
  if (cookie.startsWith(READER_PREFIX)) {
    let found = false;
    for (const r of await readersOf(env)) found = sameFixed(cookie, r.cookie) || found;
    return found ? "read" : null;
  }
  return (await same(cookie, await sessionValue(token))) ? "full" : null;
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}
const fail = (status, message) => json({ error: message }, status);

async function upload(request, env) {
  const text = await request.text();
  if (text.length > 5_000_000) return fail(413, "Scan zu groß");
  let snap;
  try {
    snap = JSON.parse(text);
  } catch {
    return fail(400, "kein gültiges JSON");
  }
  const problem = checkSnapshot(snap);
  if (problem) return fail(400, "Scan abgelehnt: " + problem);
  const db = env.DB;
  const day = berlinDay(snap.at);
  const keepScans = daysOf(env.KEEP_SCAN_DAYS, KEEP_SCAN_DAYS);
  // daily aufräumen: höchstens einmal je Berliner Tag (ein Merkzettel in meta).
  // „Heute“ höchstens einen Tag nach dem Scan: Geht die Uhr des Servers vor, löscht ein Upload sonst alles.
  // Ein Merkzettel weit in der Zukunft (von so einer Uhr) gilt nicht, sonst würde nie mehr aufgeräumt.
  const keepDaily = daysOf(env.KEEP_DAILY_DAYS, KEEP_DAILY_DAYS);
  const clockDay = berlinDay(Math.floor(Date.now() / 1000));
  const today = Math.min(clockDay, day + 1);
  let cleanDaily = [];
  if (keepDaily) {
    const last = await db.prepare("SELECT value FROM meta WHERE key = 'daily_cleaned'").first();
    if (!last || last.value > clockDay + 1 || last.value < today) {
      cleanDaily = [
        db.prepare("DELETE FROM daily WHERE day < ?1").bind(today - keepDaily),
        db.prepare(`INSERT INTO meta (key, value) VALUES ('daily_cleaned', ?1)
          ON CONFLICT (key) DO UPDATE SET value = excluded.value`).bind(today),
      ];
    }
  }
  const houseOf = (param) => `(SELECT id FROM houses WHERE key = ${param})`;
  // Alles in einem Batch, und der ist eine Transaktion: schlägt ein Teil fehl, steht auch der Scan
  // nicht in scans, und der nächste Versuch des Uploaders schreibt ihn ganz. Kommt ein Scan ein zweites Mal,
  // laufen die Tageszeilen trotzdem durch; sie ändern dann nichts und schreiben keine Zeile.
  const done = await db.batch([
    db.prepare("INSERT INTO houses (key, kind) VALUES (?1, ?2) ON CONFLICT (key) DO NOTHING").bind(snap.house, snap.kind),
    db.prepare(`INSERT INTO scans (house, at, listings, items, data)
      SELECT id, ?2, ?3, ?4, ?5 FROM houses WHERE key = ?1
      ON CONFLICT (house, at) DO NOTHING`).bind(snap.house, snap.at, snap.listings, snap.items.length, text),
    // Namen und Qualität: nur neue Gegenstände und geänderte Namen werden geschrieben.
    db.prepare(`INSERT INTO items (id, name, quality)
      SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]')
      FROM json_each(?1, '$.items') WHERE true
      ON CONFLICT (id) DO UPDATE SET name = coalesce(excluded.name, items.name), quality = coalesce(excluded.quality, items.quality)
      WHERE (excluded.name IS NOT NULL AND items.name IS NOT excluded.name)
         OR (excluded.quality IS NOT NULL AND items.quality IS NOT excluded.quality)`).bind(text),
    // Ein Tag pro Gegenstand und Haus: low ist der niedrigste Preis aller Scans des Tages, last, units und
    // offers sind die des neuesten Scans. Eine Zeile ohne Änderung wird nicht geschrieben.
    db.prepare(`INSERT INTO daily (item, house, day, low, last, units, offers, seen)
      SELECT json_extract(value, '$[0]'), ${houseOf("?2")}, ?3, json_extract(value, '$[3]'), json_extract(value, '$[3]'),
             json_extract(value, '$[4]'), json_extract(value, '$[5]'), ?4
      FROM json_each(?1, '$.items') WHERE true
      ON CONFLICT (item, house, day) DO UPDATE SET
        low = min(daily.low, excluded.low),
        last = iif(excluded.seen >= daily.seen, excluded.last, daily.last),
        units = iif(excluded.seen >= daily.seen, excluded.units, daily.units),
        offers = iif(excluded.seen >= daily.seen, excluded.offers, daily.offers),
        seen = max(daily.seen, excluded.seen)
      WHERE excluded.low < daily.low
         OR (excluded.seen > daily.seen AND (excluded.last IS NOT daily.last OR excluded.units IS NOT daily.units
             OR excluded.offers IS NOT daily.offers))`).bind(text, snap.house, day, snap.at),
    db.prepare(`DELETE FROM scans WHERE house = ${houseOf("?1")}
      AND at < (SELECT max(at) FROM scans WHERE house = ${houseOf("?1")}) - ?2`)
      .bind(snap.house, keepScans * 86400),
    db.prepare("SELECT id FROM houses WHERE key = ?1").bind(snap.house),
    ...cleanDaily,
  ]);
  const house = done[5].results[0].id;
  const written = { items: done[2].meta.changes, days: done[3].meta.changes, removedScans: done[4].meta.changes,
    ...(cleanDaily.length ? { removedDays: done[6].meta.changes } : {}) };
  const duplicate = !done[1].meta.changes;
  return json({ ok: true, ...(duplicate ? { duplicate } : {}), house, at: snap.at, day, items: snap.items.length, written });
}

async function status(env, who) {
  const db = env.DB;
  const [houses, scans] = await db.batch([
    db.prepare(`SELECT h.id, h.key, h.kind, s.at, s.listings, s.items FROM houses h
      LEFT JOIN scans s ON s.id = (SELECT id FROM scans WHERE house = h.id ORDER BY at DESC LIMIT 1) ${HOUSE_ORDER}`),
    db.prepare("SELECT house, at, listings, items FROM scans ORDER BY at DESC LIMIT 200"),
  ]);
  return json({ houses: houses.results, scans: scans.results, now: Math.floor(Date.now() / 1000), access: who });
}

async function search(env, url) {
  const q = (url.searchParams.get("q") || "").trim().slice(0, 60);
  if (!q) return json({ items: [] });
  const db = env.DB;
  if (/^\d+$/.test(q)) {
    const { results } = await db.prepare("SELECT id, name, quality FROM items WHERE id = ?1").bind(Number(q)).all();
    return json({ items: results });
  }
  const like = "%" + q.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
  const { results } = await db.prepare(`SELECT id, name, quality FROM items WHERE name LIKE ?1 ESCAPE '\\'
    ORDER BY (name LIKE ?2 ESCAPE '\\') DESC, length(name), name LIMIT 50`).bind(like, like.slice(1)).all();
  return json({ items: results });
}

// Alle Namen, die je ein Scan mitbrachte: die Seite füllt damit Zeilen eines Scans, der ein Gegenstand
// ohne Namen hatte (conUI kennt nicht jeden Namen sofort).
async function names(env, url) {
  if (url.searchParams.get("missing") === "1") {
    const { results } = await env.DB.prepare("SELECT id FROM items WHERE name IS NULL ORDER BY id").all();
    return json({ ids: results.map((r) => r.id) });
  }
  const { results } = await env.DB.prepare("SELECT id, name, quality FROM items WHERE name IS NOT NULL").all();
  return json({ items: results.map((r) => [r.id, r.name, r.quality]) }, 200, { "Cache-Control": "private, max-age=300" });
}

// Prüft eine Liste von Namen [[ID, Name, Qualität], ...] (von Blizzards API). Gibt eine Fehlermeldung oder null.
export function checkNames(body) {
  if (!body || typeof body !== "object" || !Array.isArray(body.items) || body.items.length > 100000) return "items fehlt";
  for (let i = 0; i < body.items.length; i++) {
    const row = body.items[i];
    if (!Array.isArray(row) || row.length !== 3) return `items[${i}] hat nicht 3 Felder`;
    const [id, name, quality] = row;
    if (!Number.isSafeInteger(id) || id < 1) return `items[${i}]: ID`;
    if (typeof name !== "string" || !name.length || name.length > 200) return `items[${i}]: Name`;
    if (quality !== null && !(Number.isInteger(quality) && quality >= 0 && quality <= 9)) return `items[${i}]: Qualität`;
  }
  return null;
}

// Namen von Blizzards API: nur für Gegenstände, die ein Scan schon kennt, und nur dort, wo noch keiner steht
// (Spiel-Scans gehen vor, und ein späterer Spiel-Scan überschreibt sie). Eine Zeile wird nur geschrieben, wenn
// sie eine Lücke füllt; unbekannte IDs legt dieser Weg nicht an.
async function namesUpload(request, env) {
  const text = await request.text();
  if (text.length > 5_000_000) return fail(413, "Liste zu groß");
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return fail(400, "kein gültiges JSON");
  }
  const problem = checkNames(body);
  if (problem) return fail(400, "Namen abgelehnt: " + problem);
  const done = await env.DB.prepare(`UPDATE items SET name = coalesce(items.name, n.name), quality = coalesce(items.quality, n.quality)
    FROM (SELECT json_extract(value, '$[0]') AS id, json_extract(value, '$[1]') AS name, json_extract(value, '$[2]') AS quality
          FROM json_each(?1, '$.items')) AS n
    WHERE items.id = n.id AND (items.name IS NULL OR (items.quality IS NULL AND n.quality IS NOT NULL))`).bind(text).run();
  return json({ ok: true, items: body.items.length, written: done.meta.changes });
}

// Die Data.lua fürs Addon. Gebaut wird nur, wenn ein neuer Scan da ist; sonst kommt sie aus dem Speicher, und ein
// passendes If-None-Match bekommt 304 ohne Körper. Derselbe ETag steht in der ersten Zeile der Datei.
// Mit ?hints=1 kommen die Hinweise der Musterauswertung dazu (src/addon.js); der ETag trägt dann auch den Lauf
// („-h<lauf>“), so holt ein neuer Lauf eine neue Datei. Ohne den Parameter bleibt die Datei, wie sie war.
const addonCache = new WeakMap();
async function addonData(request, env, url) {
  const db = env.DB;
  const withHints = url.searchParams.get("hints") === "1";
  const run = withHints ? await hintRun(db) : null;
  const tag = addonEtag(await addonStamp(db)) + (withHints ? `-h${run?.id ?? 0}` : "");
  const etag = `"${tag}"`;
  const headers = { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "private, no-cache", ETag: etag };
  if (request.headers.get("If-None-Match") === etag) return new Response(null, { status: 304, headers });
  let cache = addonCache.get(db);
  if (!cache) addonCache.set(db, (cache = {}));
  const variant = withHints ? "hints" : "plain";
  if (cache[variant]?.etag !== etag) {
    const data = await buildAddonData(db);
    const hints = withHints ? await buildAddonHints(db, run, new Set(data.houses.map((h) => h.key))) : [];
    cache[variant] = { etag, body: renderAddonLua(data, tag, hints) };
  }
  return new Response(cache[variant].body, { headers });
}

async function item(env, id) {
  const db = env.DB;
  const [items, houses, days] = await db.batch([
    db.prepare("SELECT id, name, quality FROM items WHERE id = ?1").bind(id),
    // present: ob der Gegenstand im letzten Scan des Hauses steht. daily.seen sagt das nicht, denn ein
    // späterer Scan ohne Änderung schreibt die Tageszeile nicht neu.
    db.prepare(`SELECT h.id, h.key, h.kind, s.at,
        EXISTS (SELECT 1 FROM json_each(s.data, '$.items') WHERE json_extract(value, '$[0]') = ?1) AS present
      FROM houses h LEFT JOIN scans s ON s.id = (SELECT id FROM scans WHERE house = h.id ORDER BY at DESC LIMIT 1)
      ${HOUSE_ORDER}`).bind(id),
    db.prepare("SELECT house, day, low, last, units, offers, seen FROM daily WHERE item = ?1 ORDER BY day, house").bind(id),
  ]);
  if (!items.results.length) return fail(404, "Diesen Gegenstand hat noch kein Scan gesehen.");
  return json({ item: items.results[0], houses: houses.results, days: days.results.map((d) => [d.house, d.day, d.low, d.last, d.units, d.offers, d.seen]) });
}

// Die Musterauswertung (scripts/muster-analyse.mjs): die Läufe (kurz) und die Muster eines Laufs, ohne lauf der neueste.
// Mit item nur die Muster dieses Gegenstands aus dem neuesten Lauf, der welche für ihn hat (für die Seite des Gegenstands).
const parseJson = (text, fallback) => {
  try {
    return text ? JSON.parse(text) : fallback;
  } catch {
    return fallback;
  }
};
// Was die Gegenstände dieser Muster gerade kosten: aus dem neuesten Scan der Häuser, in denen sie handeln,
// { Horde: { at, preise: { id: [Preis, Stück, Angebote] } } }. So sagt die Seite zu jedem Muster, ob es jetzt geht, obwohl
// die Auswertung nur alle 2 Tage läuft.
async function jetztPreise(db, muster) {
  const items = new Set(muster.map((m) => m.item));
  const arten = [...new Set(muster.flatMap((m) => [m.daten?.haus, m.daten?.regel?.verkaufHaus]))].filter((k) => typeof k === "string");
  const out = {};
  if (!arten.length) return out;
  const { results } = await db.prepare(`SELECT h.kind, s.at, s.data FROM houses h
    JOIN scans s ON s.id = (SELECT id FROM scans WHERE house = h.id ORDER BY at DESC LIMIT 1)
    WHERE h.kind IN (${arten.map((_, n) => `?${n + 1}`).join(",")}) ORDER BY s.at`).bind(...arten).all();
  for (const r of results) {
    const preise = {};
    for (const z of parseJson(r.data, {}).items ?? []) if (items.has(z[0])) preise[z[0]] = [z[3], z[4], z[5]];
    out[r.kind] = { at: r.at, preise };
  }
  return out;
}
async function musterListe(env, url) {
  const db = env.DB;
  const lauf = Number(url.searchParams.get("lauf") || 0);
  const item = Number(url.searchParams.get("item") || 0);
  const [laeufe, monat] = await db.batch([
    db.prepare(`SELECT l.id, l.at, l.status, l.modell, l.kosten, (SELECT count(*) FROM muster m WHERE m.lauf = l.id AND m.art <> 'farm') AS muster
      FROM muster_laeufe l ORDER BY l.id DESC LIMIT 60`),
    db.prepare("SELECT coalesce(sum(kosten), 0) AS kosten FROM muster_laeufe WHERE at > ?1").bind(Math.floor(Date.now() / 1000) - 30 * 86400),
  ]);
  const zeile = (m) => ({ ...m, daten: parseJson(m.daten, {}) });
  if (Number.isSafeInteger(item) && item > 0) {
    const { results } = await db.prepare(`SELECT m.*, l.at FROM muster m JOIN muster_laeufe l ON l.id = m.lauf
      WHERE m.item = ?1 AND m.lauf = (SELECT max(id) FROM muster_laeufe) ORDER BY coalesce(m.rang, 1e9), m.platz`).bind(item).all();
    const muster = results.map(zeile);
    return json({ muster, jetzt: await jetztPreise(db, muster) });
  }
  const id = Number.isSafeInteger(lauf) && lauf > 0 ? lauf : laeufe.results[0]?.id;
  const kopf = id ? await db.prepare("SELECT * FROM muster_laeufe WHERE id = ?1").bind(id).first() : null;
  if (!kopf) return json({ laeufe: laeufe.results, monat: monat.results[0].kosten, lauf: null, muster: [] }, lauf ? 404 : 200);
  const { results } = await db.prepare(`SELECT m.*, i.name, i.quality FROM muster m LEFT JOIN items i ON i.id = m.item
    WHERE m.lauf = ?1 ORDER BY coalesce(m.rang, 1e9), m.platz`).bind(id).all();
  const muster = results.map(zeile);
  return json({
    laeufe: laeufe.results, monat: monat.results[0].kosten,
    lauf: { ...kopf, pruefen: parseJson(kopf.pruefen, []), info: parseJson(kopf.info, {}) },
    muster, jetzt: await jetztPreise(db, muster),
  });
}

async function scan(env, url) {
  const house = Number(url.searchParams.get("house"));
  const before = Number(url.searchParams.get("before") || 0);
  if (!Number.isInteger(house) || house < 1) return fail(400, "house fehlt");
  const db = env.DB;
  const row = before > 0
    ? await db.prepare("SELECT at, data FROM scans WHERE house = ?1 AND at <= ?2 ORDER BY at DESC LIMIT 1").bind(house, before).first()
    : await db.prepare("SELECT at, data FROM scans WHERE house = ?1 ORDER BY at DESC LIMIT 1").bind(house).first();
  if (!row) return fail(404, "Kein Scan für dieses Haus in diesem Zeitraum.");
  return new Response(row.data, {
    // Mit before ändert sich die Antwort nicht mehr (die Seite fragt den letzten Scan mit before = seine Zeit).
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": before > 0 ? "private, max-age=3600" : "no-store", "X-Scan-At": String(row.at) },
  });
}

async function login(request, env) {
  const token = tokenOf(env);
  if (!token) return fail(503, "Auf dem Server fehlt AH_TOKEN (mindestens 20 Zeichen).");
  let given = "";
  try {
    given = String((await request.json()).token || "").trim();
  } catch {
    return fail(400, "Token fehlt");
  }
  let value = null, who = "full";
  if (await same(given, token)) value = await sessionValue(token);
  else {
    value = await readerMatch(env, given);
    who = "read";
  }
  if (!value) return fail(403, "Falscher Token.");
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return json({ ok: true, access: who }, 200, {
    "Set-Cookie": `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000${secure}`,
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    // Die Seiten aus public/ liefert server/server.mjs selbst aus; hierher kommt nur /api/*.
    if (!path.startsWith("/api/")) return new Response("Nicht gefunden", { status: 404 });
    try {
      if (path === "/api/login" && request.method === "POST") return await login(request, env);
      if (path === "/api/logout" && request.method === "POST") {
        return json({ ok: true }, 200, { "Set-Cookie": `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0` });
      }
      if (!tokenOf(env)) return fail(503, "Auf dem Server fehlt AH_TOKEN (mindestens 20 Zeichen).");
      const who = await access(request, env);
      if (!who) return fail(401, "Bitte anmelden.");
      if (path === "/api/upload" && who !== "full") return fail(403, "Mit einem Lesezugang kann man nichts hochladen.");
      if (path === "/api/names" && request.method === "POST" && who !== "full") return fail(403, "Mit einem Lesezugang kann man nichts hochladen.");
      await ensureSchema(env.DB);
      if (path === "/api/upload" && request.method === "POST") return await upload(request, env);
      if (path === "/api/names" && request.method === "POST") return await namesUpload(request, env);
      if (request.method !== "GET") return fail(405, "Nur GET");
      if (path === "/api/status") return await status(env, who);
      if (path === "/api/search") return await search(env, url);
      if (path === "/api/names") return await names(env, url);
      if (path === "/api/addon-data") return await addonData(request, env, url);
      if (path === "/api/scan") return await scan(env, url);
      if (path === "/api/muster") return await musterListe(env, url);
      const match = path.match(/^\/api\/item\/(\d{1,9})$/);
      if (match) return await item(env, Number(match[1]));
      return fail(404, "Unbekannter Pfad");
    } catch (err) {
      console.error(err);
      return fail(500, "Fehler im Server: " + (err && err.message ? err.message : String(err)));
    }
  },
};
