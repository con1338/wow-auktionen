// Die Daten fürs Addon (EldoUI_MarketData/Data.lua): je Haus der letzte Scan und die Tagestiefstwerte der letzten
// Tage. Der Server rendert die fertige Lua-Datei; der Uploader auf dem PC lädt sie nur herunter, prüft und schreibt.
// Benutzt von src/worker.js (GET /api/addon-data), läuft also bei Cloudflare und auf dem eigenen Server.
//
// Kosten: Ein Aufbau liest die letzten Scans (je Haus eine Zeile, ~200 KB Text) und die Zeilen von daily der
// letzten N Tage (ohne Index auf day: einmal die ganze Tabelle). Danach gilt ein Cache im Speicher, bis ein neuer
// Scan oder neue Namen da sind; ein Abruf mit passendem ETag kostet nur zwei kleine Abfragen. Bei D1 zählen die
// gelesenen Zeilen (Free: 5 Mio. am Tag); die Rechenzeit des Aufbaus liegt über den 10 ms des Free-Plans.

import { berlinDay } from "./worker.js";

// VORLÄUFIG, bis der Vertrag aus conUI da ist: Zahl der Tage, Format der Datei.
export const ADDON_DAYS = 14;
export const ADDON_FORMAT = 1;

const HOUSE_ORDER = "ORDER BY h.kind <> 'Neutral', h.key";

// Ein billiger Fingerabdruck des Datenstands: neuester Scan und Zahl der Namen. Ändert sich einer, ist der
// Cache alt.
export async function addonStamp(db) {
  const row = await db.prepare(`SELECT (SELECT coalesce(max(id), 0) FROM scans) AS scan,
    (SELECT count(*) FROM items WHERE name IS NOT NULL) AS named`).first();
  return `${row.scan}-${row.named}`;
}

// Die Daten als Objekt (ohne Format):
//   { generated, days, fromDay, toDay, houses: [{ key, kind, at, items: [{ id, low, units, offers, lows }] }], names }
// low/units/offers aus dem letzten Scan (null, wenn der Gegenstand dort fehlt), lows: Tagestiefstwerte von fromDay
// bis toDay (Kalendertage in Berlin), null für Tage ohne Wert. names: Map id -> [Name, Qualität].
export async function buildAddonData(db, { days = ADDON_DAYS, now = Math.floor(Date.now() / 1000) } = {}) {
  const [houses, names] = await db.batch([
    db.prepare(`SELECT h.id, h.key, h.kind, s.at, s.data FROM houses h
      LEFT JOIN scans s ON s.id = (SELECT id FROM scans WHERE house = h.id ORDER BY at DESC LIMIT 1) ${HOUSE_ORDER}`),
    db.prepare("SELECT id, name, quality FROM items WHERE name IS NOT NULL"),
  ]);
  const latest = Math.max(0, ...houses.results.map((h) => h.at || 0));
  const toDay = berlinDay(latest || now);
  const fromDay = toDay - days + 1;
  const { results: dailyRows } = await db.prepare("SELECT house, item, day, low FROM daily WHERE day >= ?1 AND day <= ?2")
    .bind(fromDay, toDay).all();
  const lowsByHouse = new Map();
  for (const r of dailyRows) {
    let m = lowsByHouse.get(r.house);
    if (!m) lowsByHouse.set(r.house, (m = new Map()));
    let lows = m.get(r.item);
    if (!lows) m.set(r.item, (lows = new Array(days).fill(null)));
    lows[r.day - fromDay] = r.low;
  }
  const out = [];
  for (const h of houses.results) {
    const items = new Map();
    if (h.data) {
      let scan = null;
      try { scan = JSON.parse(h.data); } catch { /* kaputter Scan: nur daily */ }
      for (const row of Array.isArray(scan?.items) ? scan.items : []) {
        const [id, , , low, units, offers] = row;
        if (Number.isSafeInteger(id)) items.set(id, { id, low, units, offers, lows: null });
      }
    }
    for (const [id, lows] of lowsByHouse.get(h.id) || []) {
      const it = items.get(id);
      if (it) it.lows = lows;
      else items.set(id, { id, low: null, units: null, offers: null, lows });
    }
    out.push({ key: h.key, kind: h.kind, at: h.at ?? null, items: [...items.values()].sort((a, b) => a.id - b.id) });
  }
  return { generated: now, days, fromDay, toDay, houses: out, names: new Map(names.results.map((r) => [r.id, [r.name, r.quality]])) };
}

// ---------------------------------------------------------------------------
// Lua (VORLÄUFIGER Renderer, bis der Vertrag da ist)
// ---------------------------------------------------------------------------

// Ein Lua-String in doppelten Anführungszeichen. Steuerzeichen und \ " als Escape; UTF-8 bleibt, wie es ist.
export function luaString(text) {
  return '"' + String(text).replace(/[\\"\x00-\x1f\x7f]/g, (c) => {
    if (c === "\\") return "\\\\";
    if (c === '"') return '\\"';
    if (c === "\n") return "\\n";
    if (c === "\r") return "\\r";
    if (c === "\t") return "\\t";
    return "\\" + String(c.charCodeAt(0)).padStart(3, "0");
  }) + '"';
}
const luaNum = (n) => (n === null || n === undefined || !Number.isFinite(n) ? "nil" : String(Math.round(n)));

// Lua 5.1 erlaubt höchstens 2^18 Konstanten je Funktion; jede Zahl ist eine. Deshalb steht jeder Teil der
// Gegenstände in einer eigenen Funktion, die sofort läuft.
export const ITEMS_PER_CHUNK = 2000;

export function renderAddonLua(data, { chunk = ITEMS_PER_CHUNK } = {}) {
  const lines = [];
  lines.push(`-- EldoUI_MarketData: erzeugt von wow-auktionen, nicht von Hand ändern.`);
  lines.push(`EldoUI_MarketData = { format = ${ADDON_FORMAT}, generated = ${luaNum(data.generated)}, days = ${data.days}, fromDay = ${data.fromDay}, houses = {}, names = {} }`);
  lines.push(`local D = EldoUI_MarketData`);
  for (const h of data.houses) {
    lines.push(`D.houses[${luaString(h.key)}] = { kind = ${luaString(h.kind)}, at = ${luaNum(h.at)}, items = {} }`);
    for (let i = 0; i < h.items.length; i += chunk) {
      lines.push(`;(function(t)`);
      for (const it of h.items.slice(i, i + chunk)) {
        const lows = it.lows ? `{${it.lows.map(luaNum).join(",")}}` : "nil";
        lines.push(`t[${it.id}]={${luaNum(it.low)},${luaNum(it.units)},${luaNum(it.offers)},${lows}}`);
      }
      lines.push(`end)(D.houses[${luaString(h.key)}].items)`);
    }
  }
  const named = [...data.names];
  for (let i = 0; i < named.length; i += chunk) {
    lines.push(`;(function(t)`);
    for (const [id, [name, quality]] of named.slice(i, i + chunk)) lines.push(`t[${id}]={${luaString(name)},${luaNum(quality)}}`);
    lines.push(`end)(D.names)`);
  }
  return lines.join("\n") + "\n";
}
