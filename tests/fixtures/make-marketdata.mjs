// Erzeugt die Data.lua-Fixtures für die Tests in Node (tests/addon.test.mjs) und PowerShell (tests/uploader.test.ps1):
//   tests/fixtures/marketdata-render.lua     eine Ausgabe unseres Renderers mit Randfällen (gültig)
//   tests/fixtures/marketdata-hints.lua      dieselbe mit dem freiwilligen Hinweis-Block (gültig)
//   tests/fixtures/marketdata-bad/*.lua      Dateien, die der Uploader ablehnen muss (Angriffe und Formfehler)
// Grundlage der kaputten Dateien ist die Beispieldatei aus dem Vertrag (marketdata-example.lua).
//   node tests/fixtures/make-marketdata.mjs
// tests/addon.test.mjs prüft, dass die Dateien auf der Platte genau dem entsprechen, was dieses Skript erzeugt.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { renderAddonLua } from "../../src/addon.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const lows14 = Array.from({ length: 14 }, (_, k) => 99999999999 - k);

// Randfälle: ein Haus ohne Zeilen, ein Schlüssel mit Apostroph und Punkt, 14 Tage mit großen Zahlen, Lücken, Nullen.
export const RENDER_DATA = { made: 1796900000, days: 14, houses: [
  { key: "Mal'Ganis.EU - Alliance", at: 1796899000, day: 20797, items: [
    { id: 1, price: 0, units: 0, offers: 0, lows: [0] },
    { id: 4711, price: null, units: null, offers: null, lows: [null, null, null, null, null, null, null, null, null, null, null, null, null, 5] },
    { id: 19019, price: 99999999999, units: 1, offers: 1, lows: lows14 },
  ] },
  { key: "Region-PvE - Horde", at: 1796896000, day: 20797, items: [] },
  { key: "Region-PvE - Neutral", at: 1796890000, day: 20797, items: [{ id: 2589, price: 40, units: null, offers: 3, lows: [40, null, 38] }] },
] };

export function renderFixture() {
  return renderAddonLua(RENDER_DATA, "md1-14-42");
}

// Dieselben Häuser mit Hinweisen der Musterauswertung (?hints=1): jede Art einmal, ein Gewinn leer, ein Haus ohne
// Zeilen (fällt weg).
export const RENDER_HINTS = [
  { key: "Mal'Ganis.EU - Alliance", run: 1796890000, lines: ["1,1,2,6,1,12737", "1,5,18,22,2,", "4711,2,5,20,1,5811", "19019,3,3,100,1,8478"] },
  { key: "Region-PvE - Horde", run: 1796890000, lines: [] },
  { key: "Region-PvE - Neutral", run: 1796890000, lines: ["2589,4,70,24,2,17952"] },
];
export function hintsFixture() {
  return renderAddonLua(RENDER_DATA, "md1-14-42-h7", RENDER_HINTS);
}

// Name → Inhalt (Buffer). Jede Datei muss abgelehnt werden.
export function badFiles() {
  const ex = readFileSync(join(HERE, "marketdata-example.lua"), "latin1");
  const hi = hintsFixture();
  const b = (s) => Buffer.from(s, "latin1");
  const replaceOnce = (s, from, to) => {
    if (!s.includes(from)) throw new Error("nicht gefunden: " + from);
    return s.replace(from, to);
  };
  const horde = '{ key = "Region-PvE - Horde", ';
  const endHouse = "]] },\n\t},\n}\n-- end\n";
  return {
    // Code im Hausschlüssel: gültiges Lua, das beim Laden eine Funktion aufruft.
    "key-code": b(replaceOnce(ex, horde, '{ key = "Region-PvE - Horde" .. (function() EldoUI_Pwned = true return "" end)() .. "", ')),
    "key-quote": b(replaceOnce(ex, horde, '{ key = "Region-\\"PvE - Horde", ')),
    "key-backslash": b(replaceOnce(ex, horde, '{ key = "Region-PvE\\\\ - Horde", ')),
    "key-faction": b(replaceOnce(ex, horde, '{ key = "Region-PvE - Pirates", ')),
    "key-utf8": b(replaceOnce(ex, horde, '{ key = "R\xc3\xa9gion - Horde", ')),
    "key-escape": b(replaceOnce(ex, horde, '{ key = "R\\195\\169gion - Horde", ')),
    // Ein Ausdruck zwischen den Häusern (im Tabellenkonstruktor gültig) und eine Anweisung nach der Tabelle.
    "between-houses": b(replaceOnce(ex, '\t\t{ key = "Region-PvE - Neutral"', '\t\t(function() EldoUI_Pwned = true end)(),\n\t\t{ key = "Region-PvE - Neutral"')),
    "after-table": b(replaceOnce(ex, "}\n-- end\n", "}\nEldoUI_Pwned = true\n-- end\n")),
    "extra-field": b(replaceOnce(ex, "\tdays = 14,\n", "\tdays = 14,\n\tx = (function() EldoUI_Pwned = true end)(),\n")),
    // ]] in den Daten beendet den langen String; danach ginge beliebiger Code.
    "long-string-end": b(replaceOnce(ex, "2772,,,,,900,950\n", "2772]] .. (function() EldoUI_Pwned = true return '' end)() .. [[\n")),
    "data-letters": b(replaceOnce(ex, "2772,,,,,900,950\n", "2772,,,,,900,95e\n")),
    "data-empty-line": b(replaceOnce(ex, "2772,,,,,900,950\n", "2772,,,,,900,950\n\n")),
    "items-wrong": b(replaceOnce(ex, "items = 3,", "items = 4,")),
    "zero-byte": b(replaceOnce(ex, "2772,,,,,900,950\n", "2772,,,,,900,950\0\n")),
    "crlf": b(ex.replace(/\n/g, "\r\n")),
    "bom": Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), b(ex)]),
    "half-plus-end": b(ex.slice(0, ex.indexOf("14047,")) + "-- end\n"),
    "half-house-plus-end": b(ex.slice(0, ex.indexOf("14047,")) + endHouse),
    "no-end": b(ex.replace("-- end\n", "")),
    "no-final-lf": b(ex.slice(0, -1)),
    "after-end": b(ex + "EldoUI_Pwned = true\n"),
    "placeholder": b(ex.replace("-- EldoUI_MarketData 1 example", "-- EldoUI_MarketData 1 placeholder")),
    "tag-chars": b(ex.replace("-- EldoUI_MarketData 1 example", "-- EldoUI_MarketData 1 exa\"mple")),
    "version-2": b(replaceOnce(ex, "\tversion = 1,", "\tversion = 2,")),
    "days-7": b(replaceOnce(ex, "\tdays = 14,", "\tdays = 7,")),
    "long-line": b(replaceOnce(ex, "2772,,,,,900,950\n", "2772,,,," + "1".repeat(200) + "\n")),
    "too-many-fields": b(replaceOnce(ex, "2772,,,,,900,950\n", "2772,,," + ",1".repeat(15) + "\n")),
    "tab-in-data": b(replaceOnce(ex, "2772,,,,,900,950\n", "2772,,,,,900,950\t\n")),
    // Der freiwillige Hinweis-Block: nur an seiner Stelle, nur Ziffern und Kommas in der festen Form.
    "hints-letters": b(replaceOnce(hi, "2589,4,70,24,2,17952\n", "2589,4,70,24,2,1795e\n")),
    "hints-art": b(replaceOnce(hi, "2589,4,70,24,2,17952\n", "2589,6,70,24,2,17952\n")),
    "hints-fields": b(replaceOnce(hi, "2589,4,70,24,2,17952\n", "2589,4,70,24,2,17952,1\n")),
    "hints-long-string-end": b(replaceOnce(hi, "2589,4,70,24,2,17952\n", "2589]] .. (function() EldoUI_Pwned = true return '' end)() .. [[\n")),
    "hints-key-code": b(replaceOnce(hi, '{ key = "Region-PvE - Neutral", run', '{ key = "Region-PvE - Neutral" .. (function() EldoUI_Pwned = true return "" end)() .. "", run')),
    "hints-extra-field": b(replaceOnce(hi, ", run = 1796890000, data = [[\n2589", ", run = 1796890000, x = (function() EldoUI_Pwned = true end)(), data = [[\n2589")),
    "hints-before-houses": b(hintsFirst(hi)),
    "hints-twice": b(replaceOnce(hi, "\t},\n}\n-- end\n", "\t},\n" + hi.slice(hi.indexOf("\thints = {"), hi.indexOf("}\n-- end\n")) + "}\n-- end\n")),
  };
}

// Der Hinweis-Block vor den Häusern statt danach.
function hintsFirst(text) {
  const start = text.indexOf("\thints = {"), end = text.indexOf("}\n-- end\n");
  const block = text.slice(start, end);
  return text.slice(0, start).replace("\thouses = {\n", block + "\thouses = {\n") + text.slice(end);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  writeFileSync(join(HERE, "marketdata-render.lua"), renderFixture());
  writeFileSync(join(HERE, "marketdata-hints.lua"), hintsFixture());
  const dir = join(HERE, "marketdata-bad");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir);
  for (const [name, bytes] of Object.entries(badFiles())) writeFileSync(join(dir, name + ".lua"), bytes);
  console.log(`marketdata-render.lua, marketdata-hints.lua und ${readdirSync(dir).length} Dateien in marketdata-bad/ geschrieben.`);
}
