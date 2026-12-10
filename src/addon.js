// Die Daten fürs Addon: EldoUI_MarketData/Data.lua nach dem Vertrag von conUI (Format 1, byte-genau nach
// „Byte-exact rules“ in docs/wiki/auction-market-data.md im conUI-Repo, Commit f53674b; Beispiel dort
// tools/marketdata/fixtures/example.lua = tests/fixtures/marketdata-example.lua). Der Server rendert die fertige Datei; der Uploader auf dem PC
// lädt sie herunter, prüft sie Zeile für Zeile streng gegen diesen Aufbau (sie ist Lua-Code, den das Spiel ausführt)
// und schreibt sie nur dann. Benutzt von src/worker.js (GET /api/addon-data); dort nur an, wo ADDON_DATA=1 gesetzt
// ist (der eigene Server setzt es selbst, bei Cloudflare ist es aus, siehe unten „Kosten“).
//
// Hausschlüssel: Nur Schlüssel nach ADDON_KEY kommen in die Datei („Region-PvE - Horde“: Buchstaben, Ziffern,
// Leerzeichen, . _ ' -, dann „ - Fraktion“). Der Uploader nimmt nur solche an, damit in einem Schlüssel nie Lua-Code
// stehen kann. Ein Haus mit anderem Schlüssel lässt der Server weg, statt ihn zu escapen: Mit einem escapten
// Schlüssel lehnte der Uploader die ganze Datei ab, und alle Häuser fehlten.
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
// 15 Tage, zusammengefasst je Gegenstand und Haus (ohne Index auf day: einmal die ganze Tabelle). Danach gilt ein Cache
// im Speicher, bis ein neuer Scan da ist; ein Abruf mit passendem ETag kostet eine kleine Abfrage.
// Gemessen (3 Häuser × 6.500 Gegenstände, node:sqlite): 14 Tage daily (273.000 Zeilen) 0,2 s und 31 MB Heap, 183 Tage
// (3,6 Mio. Zeilen) 0,3 s und 31 MB. Ein Index auf daily(day) macht es langsamer (GROUP BY muss dann sortieren), ein
// abdeckender kaum schneller bei +60 % Dateigröße; darum keiner. Bei D1 zählten aber alle 3,6 Mio. Zeilen als
// Lesezeilen (Free: 5 Mio. am Tag), und die Rechenzeit liegt weit über den 10 ms des Free-Plans: Darum ist der
// Endpunkt bei Cloudflare aus (ADDON_DATA, src/worker.js).

export const ADDON_VERSION = 1;
export const ADDON_DAYS = 14;
export const PET_CAGE = 82800;
// Erlaubte Hausschlüssel (dasselbe Muster prüft der Uploader).
export const ADDON_KEY = /^[A-Za-z0-9 ._'-]+ - (Alliance|Horde|Neutral)$/;
const DAY_S = 86400;

// Der Datenstand: der neueste Scan. Ein neuer Scan (und nur er) ändert die Datei; Namen stehen nicht darin.
export async function addonStamp(db) {
  return (await db.prepare("SELECT coalesce(max(id), 0) AS scan FROM scans").first("scan")) || 0;
}
export const addonEtag = (stamp) => `md${ADDON_VERSION}-${ADDON_DAYS}-${stamp}`;

// Vergleich in Byte-Reihenfolge (UTF-8), wie der Vertrag die Häuser ordnet; ohne Buffer, damit es auch im Worker läuft.
const encoder = new TextEncoder();
export function byteCompare(a, b) {
  const x = encoder.encode(a), y = encoder.encode(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}

const whole = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : null);

// Die Daten als Objekt:
//   { made, days, houses: [{ key, at, day, items: [{ id, price, units, offers, lows: [d0 … d13] }] }] }
// Häuser ohne Scan fehlen (conUI verlangt at und day), ebenso Häuser, deren Schlüssel nicht zu ADDON_KEY passt.
// price/units/offers null, wenn der Gegenstand im letzten Scan fehlt; lows[k] null für einen Tag ohne Wert.
export async function buildAddonData(db, { days = ADDON_DAYS, now = Math.floor(Date.now() / 1000) } = {}) {
  const { results: all } = await db.prepare(`SELECT h.id, h.key, s.at, s.data FROM houses h
    JOIN scans s ON s.id = (SELECT id FROM scans WHERE house = h.id ORDER BY at DESC LIMIT 1)
    ORDER BY h.key`).all();
  const houses = all.filter((h) => ADDON_KEY.test(h.key));
  if (!houses.length) return { made: now, days, houses: [] };
  const dayOf = (at) => Math.floor(at / DAY_S);
  const lo = Math.min(...houses.map((h) => dayOf(h.at))) - days + 1;
  const hi = Math.max(...houses.map((h) => dayOf(h.at))) + 1;
  // Je Gegenstand und Haus eine Zeile mit „tag:tief,tag:tief,…“ statt einer Zeile je Tag: ein Vierzehntel der
  // Zeilenobjekte (die kosten die meiste Zeit und den meisten Speicher). GROUP BY item, house folgt dem
  // Primärschlüssel, braucht also keine Sortierung; die Reihenfolge in der Liste ist egal.
  const { results: dailyRows } = await db.prepare(`SELECT item, house, group_concat(day || ':' || low) AS v FROM daily
    WHERE day >= ?1 AND day <= ?2 GROUP BY item, house`).bind(lo, hi).all();
  const dailyByHouse = new Map();
  for (const r of dailyRows) {
    let m = dailyByHouse.get(r.house);
    if (!m) dailyByHouse.set(r.house, (m = new Map()));
    const byDay = new Map();
    for (const pair of String(r.v).split(",")) {
      const i = pair.indexOf(":");
      byDay.set(Number(pair.slice(0, i)), Number(pair.slice(i + 1)));
    }
    m.set(r.item, byDay);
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
    // d0 ist der Tiefstwert des Tages day einschließlich des letzten Scans.
    for (const it of items.values()) {
      if (it.price === null) continue;
      if (!it.lows) it.lows = new Array(days).fill(null);
      it.lows[0] = it.lows[0] === null ? it.price : Math.min(it.lows[0], it.price);
    }
    out.push({ key: h.key, at: h.at, day, items: [...items.values()].sort((a, b) => a.id - b.id) });
  }
  // Häuser nach Schlüssel in Byte-Reihenfolge.
  out.sort((a, b) => byteCompare(a.key, b.key));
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

// Ein Lua-String in doppelten Anführungszeichen (für die Hausschlüssel; nach ADDON_KEY bleiben sie unverändert), nur ASCII: \ und " mit Backslash,
// Steuerzeichen und jedes Byte über 127 (UTF-8) als \ddd.
export function luaString(text) {
  let out = '"';
  for (const byte of encoder.encode(String(text))) {
    if (byte === 0x5c) out += "\\\\";
    else if (byte === 0x22) out += '\\"';
    else if (byte < 0x20 || byte >= 0x7f) out += "\\" + String(byte).padStart(3, "0");
    else out += String.fromCharCode(byte);
  }
  return out + '"';
}

// Die ganze Data.lua. Erste Zeile „-- EldoUI_MarketData 1 <etag>“, letzte „-- end“.
export function renderAddonLua(data, etag) {
  if (!/^[A-Za-z0-9._-]+$/.test(etag)) throw new Error("Data.lua: Tag nur aus A-Z a-z 0-9 . _ -");
  for (const h of data.houses) if (!ADDON_KEY.test(h.key)) throw new Error("Data.lua: Hausschlüssel passt nicht: " + JSON.stringify(h.key));
  const out = [`-- EldoUI_MarketData ${ADDON_VERSION} ${etag}`,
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
