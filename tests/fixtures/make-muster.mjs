// Beispieldaten für die Musterauswertung: stündliche Scans (Format v1 mit flow) zweier Häuser über einige Wochen, mit
// eingebauten Mustern und einem Gegenstand, der nur rauscht. Benutzt von tests/muster.test.mjs.
//
//   1001 Wochentag   Horde, Mo/Di 15 % billiger, Sa 20 % teurer, dazu ein leichter Aufwärtstrend; Käufer abends 18–22 Uhr
//   1002 Uhrzeit     Horde, um 5 Uhr 15 % billiger, um 20 Uhr 20 % teurer
//   1003 Häuser      im neutralen Haus 2 g, bei der Horde 3 g (kaufen neutral, verkaufen Horde lohnt; umgekehrt nicht)
//   1004 Einbruch    Horde, alle 5 Tage für 3 Stunden auf die Hälfte (jedes Mal zu einer anderen Stunde)
//   1005 Rauschen    Horde, jede Stunde zufällig ±10 %, Käufer gleichmäßig über den Tag
// Die Stunde jedes Scans ist :37 (wie Blizzards neuer Stand); Berliner Zeit.

export const HORDE = { key: "Forever-PvE - Horde", kind: "Horde" };
export const NEUTRAL = { key: "Forever-PvE - Neutral", kind: "Neutral" };
export const NAMEN = { 1001: "Wochentagskraut", 1002: "Stundenerz", 1003: "Häuserleder", 1004: "Einbruchsstoff", 1005: "Rauschstaub" };
// Montag, 2.11.2026, 0:37 Uhr in Berlin (UTC+1).
export const START = Date.UTC(2026, 10, 1, 23, 37) / 1000;

// Kleiner fester Zufall (mulberry32), damit die Tests jedes Mal dieselben Daten sehen.
function zufall(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BERLIN = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", weekday: "short", hour: "2-digit", hourCycle: "h23" });
const WT = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
function berlin(at) {
  const p = {};
  for (const { type, value } of BERLIN.formatToParts(new Date(at * 1000))) p[type] = value;
  return { wochentag: WT[p.weekday], stunde: Number(p.hour) };
}

// Gibt [{ house: HORDE | NEUTRAL, scan }] in zeitlicher Reihenfolge zurück. tage: wie viele Tage; mitFluss: ob die
// Scans flow tragen (sonst wie vor dem Verkaufs-Schätzer); luecken: Stunden (Index ab START), die fehlen;
// zusatz({ h, tag, wochentag, stunde, wackeln }) gibt weitere Zeilen für die Horde zurück; extra(...) dasselbe für
// beide Häuser mit flow: { horde, neutral, flussH, flussN } (jedes Feld darf fehlen).
export function beispielScans({ tage = 35, seed = 7, mitFluss = true, luecken = [], zusatz = null, extra = null } = {}) {
  const r = zufall(seed);
  const wackeln = (x, breite) => Math.round(x * (1 + (r() * 2 - 1) * breite));
  const fehlt = new Set(luecken);
  const out = [];
  for (let h = 0; h < tage * 24; h++) {
    if (fehlt.has(h)) continue;
    const at = START + h * 3600;
    const { wochentag, stunde } = berlin(at);
    const tag = Math.floor(h / 24);
    const horde = [], neutral = [], flussH = [], flussN = [];
    // 1001: Wochentag, mit Trend
    const wtFaktor = wochentag <= 1 ? 0.85 : wochentag === 5 ? 1.2 : 1;
    horde.push([1001, NAMEN[1001], 1, wackeln(50000 * wtFaktor * (1 + 0.003 * tag), 0.01), 200, 30]);
    flussH.push([1001, stunde >= 18 && stunde < 22 ? 20 : 1, 3]);
    // 1002: Uhrzeit
    const hFaktor = stunde === 5 ? 0.85 : stunde === 20 ? 1.2 : 1;
    horde.push([1002, NAMEN[1002], 1, wackeln(20000 * hFaktor, 0.01), 300, 40]);
    flussH.push([1002, 3, 3]);
    // 1003: Häuser
    horde.push([1003, NAMEN[1003], 1, wackeln(30000, 0.02), 100, 25]);
    neutral.push([1003, NAMEN[1003], 1, wackeln(20000, 0.02), 80, 20]);
    flussH.push([1003, 2, 2]);
    flussN.push([1003, 2, 2]);
    // 1004: Einbruch alle 5 Tage ab Tag 4, drei Stunden lang, jedes Mal zu einer anderen Stunde
    const einbruch = tag >= 4 && tag % 5 === 4 && stunde >= (tag % 11) + 4 && stunde < (tag % 11) + 7;
    horde.push([1004, NAMEN[1004], 2, wackeln(einbruch ? 20000 : 40000, 0.01), einbruch ? 60 : 120, 25]);
    flussH.push([1004, 2, 2]);
    // 1005: nur Rauschen
    horde.push([1005, NAMEN[1005], 1, wackeln(30000, 0.1), 150, 30]);
    flussH.push([1005, 2, 2]);
    if (zusatz) horde.push(...zusatz({ h, tag, wochentag, stunde, wackeln }));
    if (extra) {
      const e = extra({ h, tag, wochentag, stunde, wackeln });
      horde.push(...(e.horde || []));
      neutral.push(...(e.neutral || []));
      flussH.push(...(e.flussH || []));
      flussN.push(...(e.flussN || []));
    }
    const scan = (house, items, fluss) => ({
      v: 1, src: "api", house: house.key, kind: house.kind, at, at_items: at, at_commodities: at,
      listings: items.reduce((s, row) => s + row[5], 0), items,
      ...(mitFluss && h > 0 ? { flow: { since: at - 3600, items: fluss } } : {}),
    });
    out.push({ house: HORDE, scan: scan(HORDE, horde, flussH) });
    out.push({ house: NEUTRAL, scan: scan(NEUTRAL, neutral, flussN) });
  }
  return out;
}
