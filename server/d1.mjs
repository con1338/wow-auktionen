// Die Datenbank-Schicht über node:sqlite, mit genau der Schnittstelle, die src/worker.js nutzt (die Form stammt von
// Cloudflare D1, wo die Seite früher lief; daher der Name):
//   db.prepare(sql).bind(...).all() / .first() / .run()
//   db.batch([...])  alle Anweisungen in einer Transaktion, Ergebnisse mit results und meta.changes
//   db.exec(sql)
// Ganze Zahlen werden als INTEGER gebunden (node:sqlite bände sie sonst als REAL), und Zeilen sind einfache Objekte.

import { DatabaseSync } from "node:sqlite";

// Ganze Zahlen über 2^53 kann node:sqlite nicht als number lesen (ERR_OUT_OF_RANGE). Darum als BigInt lesen und
// in eine (gerundete) number umwandeln.
const readValue = (v) => (typeof v === "bigint" ? Number(v) : v);
const readRow = (row) => {
  const out = {};
  for (const k in row) out[k] = readValue(row[k]);
  return out;
};
const bindValue = (v) => (typeof v === "number" && Number.isSafeInteger(v) ? BigInt(v) : v === undefined ? null : v);

class Statement {
  constructor(d1, sql, params = []) {
    this.d1 = d1;
    this.sql = sql;
    this.params = params;
  }

  bind(...params) {
    return new Statement(this.d1, this.sql, params);
  }

  // Synchron: so kann batch() alles ohne Unterbrechung in einer Transaktion ausführen.
  execute() {
    const st = this.d1.statement(this.sql);
    const params = this.params.map(bindValue);
    if (st.columns().length) {
      return { success: true, results: st.all(...params).map(readRow), meta: { changes: 0 } };
    }
    const r = st.run(...params);
    return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }

  async all() {
    return this.execute();
  }

  async run() {
    return this.execute();
  }

  async first(column) {
    const row = this.execute().results[0] ?? null;
    if (column === undefined) return row;
    return row ? row[column] ?? null : null;
  }
}

export class D1 {
  constructor(path) {
    this.db = new DatabaseSync(path);
    // WAL: Lesen blockiert das Schreiben nicht; busy_timeout für den Fall, dass sqlite3 von Hand mitliest.
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
    this.cache = new Map();
  }

  statement(sql) {
    let st = this.cache.get(sql);
    if (!st) {
      st = this.db.prepare(sql);
      st.setReadBigInts(true);
      if (this.cache.size > 200) this.cache.clear();
      this.cache.set(sql, st);
    }
    return st;
  }

  prepare(sql) {
    return new Statement(this, sql);
  }

  async batch(statements) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const results = statements.map((s) => s.execute());
      this.db.exec("COMMIT");
      return results;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  async exec(sql) {
    this.db.exec(sql);
    return { count: 1, duration: 0 };
  }

  close() {
    this.cache.clear();
    this.db.close();
  }
}
