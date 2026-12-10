// Die Daten fürs Addon: EldoUI_MarketData/Data.lua nach dem Vertrag von conUI (Format 1,
// docs/wiki/auction-market-data.md im conUI-Repo). Der Server rendert die fertige Datei; der Uploader auf dem PC
// lädt sie nur herunter, prüft Kopf- und Endzeile und schreibt sie. Benutzt von src/worker.js (GET /api/addon-data),
// läuft also bei Cloudflare und auf dem eigenen Server.
//
// Je Haus eine Zeile pro Gegenstand: id,preis,stück,angebote,d0,…,d13. preis/stück/angebote aus dem letzten Scan
// (leer, wenn der Gegenstand dort fehlt), dK der Tagestiefstwert des UTC-Tags (day − K), day = floor(at / 86400).
//
// Tage: daily speichert Berliner Kalendertage als Tage seit 1970 (berlinDay). Dieselbe Zahl ist der UTC-Tag desselben
// Datums; so wird abgebildet (1–2 Stunden Verschiebung, für den Median der Tage ohne Belang). Zwischen 22 und 24 Uhr
// UTC hat Berlin schon den nächsten Tag: Diese Zeile (day + 1) gehört zu Scans im UTC-Tag day und geht in d0 ein
// (das Kleinere von beiden). Kein dK zeigt auf einen Tag nach day.
//
// Kosten: Ein Aufbau liest die letzten Scans (je Haus eine Zeile, ~200 KB Text) und die Zeilen von daily der letzten
// 15 Tage (ohne Index auf day: einmal die ganze Tabelle). Danach gilt ein Cache im Speicher, bis ein neuer Scan da
// ist; ein Abruf mit passendem ETag kostet eine kleine Abfrage. Bei D1 zählen die gelesenen Zeilen (Free: 5 Mio. am
// Tag); die Rechenzeit des Aufbaus liegt über den 10 ms des Free-Plans.

export const ADDON_VERSION = 1;
export const ADDON_DAYS = 14;
export const PET_CAGE = 82800;
const DAY_S = 86400;

// Der Datenstand: der neueste Scan. Ein neuer Scan (und nur er) ändert die Datei; Namen stehen nicht darin.
export async function addonStamp(db) {
  return (await db.prepare("SELECT coalesce(max(id), 0) AS scan FROM scans").first("scan")) || 0;
}
export const addonEtag = (stamp) => `md${ADDON_VERSION}-${ADDON_DAYS}-${stamp}`;

const whole = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : null);

// Die Daten als Objekt:
//   { made, days, houses: [{ key, at, day, items: [{ id, price, units, offers, lows: [d0 … d13] }] }] }
// Häuser ohne Scan fehlen (conUI verlangt at und day). price/units/offers null, wenn der Gegenstand im letzten
// Scan fehlt; lows[k] null für einen Tag ohne Wert.
export async function buildAddonData(db, { days = ADDON_DAYS, now = Math.floor(Date.now() / 1000) } = {}) {
  const { results: houses } = await db.prepare(`SELECT h.id, h.key, s.at, s.data FROM houses h
    JOIN scans s ON s.id = (SELECT id FROM scans WHERE house = h.id ORDER BY at DESC LIMIT 1)
    ORDER BY h.key`).all();
  if (!houses.length) return { made: now, days, houses: [] };
  const dayOf = (at) => Math.floor(at / DAY_S);
  const lo = Math.min(...houses.map((h) => dayOf(h.at))) - days + 1;
  const hi = Math.max(...houses.map((h) => dayOf(h.at))) + 1;
  const { results: dailyRows } = await db.prepare("SELECT house, item, day, low FROM daily WHERE day >= ?1 AND day <= ?2").bind(lo, hi).all();
  const dailyByHouse = new Map();
  for (const r of dailyRows) {
    let m = dailyByHouse.get(r.house);
    if (!m) dailyByHouse.set(r.house, (m = new Map()));
    let byDay = m.get(r.item);
    if (!byDay) m.set(r.item, (byDay = new Map()));
    byDay.set(r.day, r.low);
  }
  const out = [];
  for (const h of houses) {
    const day = dayOf(h.at);
    const items = new Map();
    let scan = null;
    try { scan = JSON.parse(h.data); } catch { /* kaputter Scan: nur daily */ }
    for (const row of Array.isArray(scan?.items) ? scan.items : []) {
      const [id, , , low, units, offers] = row;
      if (!Number.isSafeInteger(id) || id < 1 || id === PET_CAGE || whole(low) === null) continue;
      items.set(id, { id, price: low, units: whole(units), offers: whole(offers), lows: null });
    }
    for (const [id, byDay] of dailyByHouse.get(h.id) || []) {
      if (id === PET_CAGE) continue;
      const lows = new Array(days).fill(null);
      let any = false;
      for (let k = 0; k < days; k++) {
        const v = byDay.get(day - k);
        if (whole(v) !== null) { lows[k] = v; any = true; }
      }
      // Berlin schon am nächsten Tag (22–24 Uhr UTC): gehört zum UTC-Tag day.
      const next = whole(byDay.get(day + 1));
      if (next !== null) { lows[0] = lows[0] === null ? next : Math.min(lows[0], next); any = true; }
      if (!any) continue;
      const it = items.get(id);
      if (it) it.lows = lows;
      else items.set(id, { id, price: null, units: null, offers: null, lows });
    }
    out.push({ key: h.key, at: h.at, day, items: [...items.values()].sort((a, b) => a.id - b.id) });
  }
  return { made: now, days, houses: out };
}

// Eine Zeile: id,preis,stück,angebote,d0,…; leere Felder am Ende fallen weg (die ersten vier bleiben).
export function itemLine(it) {
  const f = [String(it.id)];
  if (it.price === null) f.push("", "", "");
  else f.push(String(it.price), it.units === null ? "" : String(it.units), it.offers === null ? "" : String(it.offers));
  for (const v of it.lows || []) f.push(v === null ? "" : String(v));
  while (f.length > 4 && f[f.length - 1] === "") f.pop();
  return f.join(",");
}

// Ein Lua-String in doppelten Anführungszeichen (für die Hausschlüssel).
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

// Die ganze Data.lua. Erste Zeile „-- EldoUI_MarketData 1 <etag>“, letzte „-- end“.
export function renderAddonLua(data, etag) {
  const out = [`-- EldoUI_MarketData ${ADDON_VERSION} ${etag}`,
    "-- Erzeugt von wow-auktionen (GET /api/addon-data). Nicht von Hand ändern.",
    "EldoUI_MarketData = {",
    `\tversion = ${ADDON_VERSION},`,
    `\tmade = ${data.made},`,
    `\tdays = ${data.days},`,
    "\thouses = {"];
  for (const h of data.houses) {
    const lines = h.items.map(itemLine);
    out.push(`\t\t{ key = ${luaString(h.key)}, at = ${h.at}, day = ${h.day}, items = ${lines.length}, data = [[`);
    // Lua überspringt den Zeilenumbruch direkt nach [[; jede Zeile endet mit einem Zeilenumbruch.
    out.push(lines.map((l) => l + "\n").join("") + "]] },");
  }
  out.push("\t},", "}", "-- end");
  return out.join("\n") + "\n";
}
