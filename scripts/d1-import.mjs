#!/usr/bin/env node
// Spielt einen Export der Cloudflare-D1 („wrangler d1 export wow-auktionen --remote --output d1.sql“) in die
// SQLite-Datenbank des eigenen Servers ein (siehe docs/eigener-server.md, „Umzug der D1-Daten“).
//
//   node scripts/d1-import.mjs d1.sql [--db /var/lib/wow-auktionen/auktionen.db]
//
// Die Ziel-Datenbank darf noch keine Scans enthalten: erst den Dienst stoppen und die alte Datei wegräumen.
// Alles läuft in einer Transaktion; geht etwas schief, bleibt die Datenbank, wie sie war.

import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const TABLES = ["houses", "items", "scans", "daily", "meta"];

// Zeilen für interne Tabellen von D1 (Namen mit _cf_) fallen weg; CREATE TABLE wird zu CREATE TABLE IF NOT
// EXISTS, damit eine Datenbank, in der der Server die leeren Tabellen schon angelegt hat, auch geht.
export function prepareSql(sql) {
  return sql
    .split("\n")
    .filter((line) => !/^(CREATE TABLE\s+"?_cf_|INSERT INTO\s+"?_cf_)/i.test(line))
    .map((line) => line.replace(/^CREATE TABLE (?!IF NOT EXISTS)/i, "CREATE TABLE IF NOT EXISTS "))
    .join("\n");
}

export function importDump(sqlText, dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    const has = (t) => db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?").get(t).n > 0;
    for (const t of ["scans", "daily"]) {
      if (has(t) && db.prepare(`SELECT count(*) AS n FROM ${t}`).get().n > 0) {
        throw new Error(`${dbPath} enthält schon Daten (${t}). Dienst stoppen und die Datei wegräumen, dann noch einmal.`);
      }
    }
    db.exec("BEGIN");
    try {
      db.exec(prepareSql(sqlText));
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    db.exec("PRAGMA journal_mode = WAL");
    const check = db.prepare("PRAGMA integrity_check").get();
    const counts = Object.fromEntries(TABLES.filter(has).map((t) => [t, db.prepare(`SELECT count(*) AS n FROM ${t}`).get().n]));
    return { counts, integrity: Object.values(check)[0] };
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--db");
  const dbPath = at >= 0 ? args[at + 1] : "/var/lib/wow-auktionen/auktionen.db";
  const file = args.find((a, i) => !a.startsWith("--") && i !== at + 1);
  if (!file || !dbPath) {
    console.log("Aufruf: node scripts/d1-import.mjs <d1.sql> [--db <pfad>]");
    process.exit(2);
  }
  try {
    if (!existsSync(file)) throw new Error(`${file} gibt es nicht`);
    const started = Date.now();
    const r = importDump(readFileSync(file, "utf8"), dbPath);
    console.log(`${dbPath}: ${Object.entries(r.counts).map(([t, n]) => `${t} ${n}`).join(", ")}; Prüfung: ${r.integrity}; ${((Date.now() - started) / 1000).toFixed(1)} s`);
    if (r.integrity !== "ok") process.exitCode = 1;
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
