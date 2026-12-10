#!/usr/bin/env node
// Spielt einen Export der Cloudflare-D1 („wrangler d1 export wow-auktionen --remote --output d1.sql“) in die
// SQLite-Datenbank des eigenen Servers ein (siehe docs/eigener-server.md, B3).
//
//   node scripts/d1-import.mjs d1.sql [--db <pfad>]
//
// Ohne --db: DB_PATH aus der Umgebung, sonst /var/lib/wow-auktionen/auktionen.db.
// Die Ziel-Datenbank darf noch keine Scans enthalten: erst den Dienst stoppen und die alte Datei wegräumen.
// Alles läuft in einer Transaktion; geht etwas schief, bleibt die Datenbank, wie sie war. Die Datei wird
// Anweisung für Anweisung gelesen, braucht also nicht ganz in den Speicher (V8 kann Strings nur bis ~512 MB).

import { createReadStream, existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const TABLES = ["houses", "items", "scans", "daily", "meta"];
export const DEFAULT_DB = "/var/lib/wow-auktionen/auktionen.db";

// Zerlegt SQL-Text in ganze Anweisungen (bis zum ; außerhalb von '…', "…", `…`, […] und Kommentaren).
// push() nimmt Stücke beliebiger Größe; rest() ist, was nach dem letzten ; übrig blieb.
export class StatementSplitter {
  constructor() {
    this.buf = "";     // noch nicht abgegebener Text
    this.pos = 0;      // ab hier wird weitergelesen
    this.state = null; // null, "'", '"', "`", "[", "--", "/*"
  }

  push(chunk) {
    const out = [];
    let text = this.buf + chunk, start = 0, i = this.pos;
    // Am Ende eines Stücks lässt sich manches erst mit dem nächsten entscheiden ('' oder -- oder */):
    // dann hier aufhören und dasselbe Zeichen beim nächsten push() noch einmal lesen.
    scan: for (; i < text.length; i++) {
      const c = text[i], last = i === text.length - 1;
      switch (this.state) {
        case null:
          if (c === "'" || c === '"' || c === "`" || c === "[") this.state = c;
          else if (c === "-" || c === "/") {
            if (last) break scan;
            if (c === "-" && text[i + 1] === "-") { this.state = "--"; i++; }
            else if (c === "/" && text[i + 1] === "*") { this.state = "/*"; i++; }
          } else if (c === ";") {
            out.push(text.slice(start, i + 1));
            start = i + 1;
          }
          break;
        case "--":
          if (c === "\n") this.state = null;
          break;
        case "/*":
          if (c === "*") {
            if (last) break scan;
            if (text[i + 1] === "/") { this.state = null; i++; }
          }
          break;
        case "[":
          if (c === "]") this.state = null;
          break;
        default: // in '…', "…" oder `…`; verdoppelt ist es ein Zeichen im Text
          if (c === this.state) {
            if (last) break scan;
            if (text[i + 1] === c) i++;
            else this.state = null;
          }
      }
    }
    this.buf = text.slice(start);
    this.pos = i - start;
    return out;
  }

  rest() {
    return this.buf.trim();
  }
}

// Anweisungen für interne Tabellen von D1 (Namen mit _cf_) fallen ganz weg, auch wenn sie über mehrere
// Zeilen gehen. CREATE TABLE wird zu CREATE TABLE IF NOT EXISTS, damit eine Datenbank, in der der Server die
// leeren Tabellen schon angelegt hat, auch geht.
export function prepareStatement(sql) {
  // Führende Leerzeichen und Kommentare gehören nicht zur Anweisung.
  let head = sql, prev;
  do {
    prev = head;
    head = head.replace(/^\s+/, "").replace(/^--[^\n]*(\n|$)/, "").replace(/^\/\*[\s\S]*?\*\//, "");
  } while (head !== prev);
  if (!head || head === ";") return null;
  if (/^(CREATE\s+(TABLE|INDEX|UNIQUE\s+INDEX|TRIGGER|VIEW)(\s+IF\s+NOT\s+EXISTS)?\s+["`[]?_cf_|INSERT\s+(OR\s+\w+\s+)?INTO\s+["`[]?_cf_|DELETE\s+FROM\s+["`[]?_cf_)/i.test(head)) return null;
  if (/^CREATE\s+(UNIQUE\s+)?INDEX\b[^;]*?\bON\s+["`[]?_cf_/i.test(head)) return null;
  // items gibt es vielleicht schon (Namen von Blizzard, wenn B3 nach dem Namensabruf kommt): dann zusammenführen.
  // Namen aus dem Export (Spiel-Scans) gehen vor, ein NULL im Export löscht keinen vorhandenen.
  if (/^INSERT\s+INTO\s+"?items"?\s*\(/i.test(head) && /\)\s*;\s*$/.test(head)) {
    return head.replace(/;\s*$/, " ON CONFLICT (id) DO UPDATE SET name = coalesce(excluded.name, items.name), quality = coalesce(excluded.quality, items.quality);");
  }
  return head.replace(/^CREATE TABLE (?!IF NOT EXISTS)/i, "CREATE TABLE IF NOT EXISTS ");
}

// Spielt Anweisungen aus einer Quelle (ein String oder ein Strom von Text-Stücken) in dbPath ein.
export async function importStatements(source, dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    const has = (t) => db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?").get(t).n > 0;
    for (const t of ["scans", "daily"]) {
      if (has(t) && db.prepare(`SELECT count(*) AS n FROM ${t}`).get().n > 0) {
        throw new Error(`${dbPath} enthält schon Daten (${t}). Dienst stoppen und die Datei wegräumen, dann noch einmal.`);
      }
    }
    const splitter = new StatementSplitter();
    let statements = 0;
    db.exec("BEGIN");
    try {
      const run = (list) => {
        for (const raw of list) {
          const sql = prepareStatement(raw);
          if (sql) { db.exec(sql); statements++; }
        }
      };
      if (typeof source === "string") run(splitter.push(source));
      else for await (const chunk of source) run(splitter.push(chunk));
      // Eine abgeschnittene Datei endet mitten in einer Anweisung: dann nichts übernehmen.
      if (splitter.rest()) throw new Error("Die Datei endet mitten in einer Anweisung (abgeschnitten?). Nichts eingespielt.");
      // Genau an einer Zeilengrenze abgeschnitten fällt das nicht auf; dann fehlen aber hintere Tabellen oder
      // sind leer, obwohl die vorderen Zeilen haben (der Export schreibt houses, items, scans, daily, meta).
      const problems = incomplete(db);
      if (problems.length) throw new Error(`Der Export ist unvollständig (abgeschnitten?): ${problems.join("; ")}. Nichts eingespielt.`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    db.exec("PRAGMA journal_mode = WAL");
    const check = db.prepare("PRAGMA integrity_check").get();
    const counts = countTables(db);
    return { counts, statements, integrity: Object.values(check)[0] };
  } finally {
    db.close();
  }
}

// Zeilen je erwarteter Tabelle; null, wenn es sie nicht gibt.
function countTables(db) {
  const has = (t) => db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?").get(t).n > 0;
  return Object.fromEntries(TABLES.map((t) => [t, has(t) ? db.prepare(`SELECT count(*) AS n FROM ${t}`).get().n : null]));
}

function incomplete(db) {
  const c = countTables(db), problems = [];
  for (const t of ["houses", "items", "scans", "daily"]) if (c[t] === null) problems.push(`Tabelle ${t} fehlt`);
  if (c.items > 0 && c.scans === 0) problems.push("items hat Zeilen, scans keine");
  if (c.scans > 0 && c.daily === 0) problems.push("scans hat Zeilen, daily keine");
  if (c.scans > 0 && c.houses === 0) problems.push("scans hat Zeilen, houses keine");
  return problems;
}

export const importDump = (sqlText, dbPath) => importStatements(sqlText, dbPath);
export const importFile = (file, dbPath) => importStatements(createReadStream(file, { encoding: "utf8", highWaterMark: 1 << 20 }), dbPath);

// Kommandozeile: eine Datei, --db <pfad> davor oder dahinter.
export function parseArgs(args, env = process.env) {
  let db = env.DB_PATH || DEFAULT_DB, file = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--db") {
      if (i + 1 >= args.length) return null;
      db = args[++i];
    } else if (args[i].startsWith("--") || file) return null;
    else file = args[i];
  }
  return file ? { file, db } : null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const opt = parseArgs(process.argv.slice(2));
  if (!opt) {
    console.log("Aufruf: node scripts/d1-import.mjs <d1.sql> [--db <pfad>]   (ohne --db: DB_PATH oder " + DEFAULT_DB + ")");
    process.exit(2);
  }
  try {
    if (!existsSync(opt.file)) throw new Error(`${opt.file} gibt es nicht`);
    const started = Date.now();
    const r = await importFile(opt.file, opt.db);
    console.log(`${opt.db}: ${r.statements} Anweisungen eingespielt`);
    for (const [t, n] of Object.entries(r.counts)) console.log(`  ${t.padEnd(7)} ${n === null ? "fehlt" : n + " Zeilen"}`);
    console.log(`Prüfung: ${r.integrity}; ${((Date.now() - started) / 1000).toFixed(1)} s`);
    // meta steht im Export ganz am Ende. Fehlt sie, kann die Datei mitten in daily abgeschnitten sein, oder die D1
    // stammt von einem Worker ohne meta (vor Dezember 2026). Das lässt sich hier nicht unterscheiden.
    if (r.counts.meta === null) console.log("Hinweis: Tabelle meta fehlt im Export. Ist die D1 neuer als dieser Worker, ist die Datei wohl abgeschnitten: Prüfsumme mit dem PC vergleichen (docs/eigener-server.md, B3).");
    if (r.integrity !== "ok") process.exitCode = 1;
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
