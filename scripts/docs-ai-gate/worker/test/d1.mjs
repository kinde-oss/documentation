// Local D1 for Worker tests: an in-memory node:sqlite database behind the parts
// of Cloudflare D1's API the Worker uses. Shared by every Worker test suite.
//
// - prepare(sql).bind(...values) gives a statement with first(column?), all() and run().
// - batch(statements) runs every statement in one transaction: all or nothing.
// - exec(sql) runs a script, such as the schema.
//
// Like D1, there are no interactive transactions: each statement, and each batch,
// is atomic on its own. Every call yields to the event loop before it runs, so
// concurrent callers interleave between calls the way separate Worker requests
// do. Code that reads, decides in JavaScript and then writes will race here.

import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";

export const SCHEMA_URL = new URL("../schema.sql", import.meta.url);

// A fresh database. Loads worker/schema.sql unless `schema` is false.
export function createD1({schema = true} = {}) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  if (schema) sqlite.exec(readFileSync(SCHEMA_URL, "utf8"));
  return new D1Database(sqlite);
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

class D1Database {
  #sqlite;
  #cache = new Map();
  #countersSql = null;

  constructor(sqlite) {
    this.#sqlite = sqlite;
  }

  prepare(sql) {
    return new D1PreparedStatement(this, sql, []);
  }

  async batch(statements) {
    if (!Array.isArray(statements) || !statements.every((s) => s instanceof D1PreparedStatement)) {
      throw new TypeError("batch expects a list of prepared statements");
    }
    await tick();
    this.#sqlite.exec("BEGIN IMMEDIATE");
    try {
      const results = statements.map((s) => this._execute(s));
      this.#sqlite.exec("COMMIT");
      return results;
    } catch (err) {
      this.#sqlite.exec("ROLLBACK");
      throw err;
    }
  }

  async exec(sql) {
    await tick();
    this.#sqlite.exec(sql);
    return {count: sql.split(";").filter((s) => s.trim()).length, duration: 0};
  }

  _execute(statement) {
    let prepared = this.#cache.get(statement.sql);
    if (!prepared) {
      prepared = this.#sqlite.prepare(statement.sql);
      this.#cache.set(statement.sql, prepared);
    }
    const before = this.#counters();
    const rows = prepared.columns().length
      ? prepared.all(...statement.values).map((row) => ({...row}))
      : (prepared.run(...statement.values), []);
    const after = this.#counters();
    return {
      success: true,
      results: rows,
      meta: {changes: after.total - before.total, last_row_id: after.last, duration: 0}
    };
  }

  #counters() {
    this.#countersSql ??= this.#sqlite.prepare(
      "SELECT total_changes() AS total, last_insert_rowid() AS last"
    );
    const row = this.#countersSql.get();
    return {total: row.total, last: row.last};
  }
}

class D1PreparedStatement {
  constructor(db, sql, values) {
    this.db = db;
    this.sql = sql;
    this.values = values;
  }

  bind(...values) {
    return new D1PreparedStatement(this.db, this.sql, values.map(toSqlite));
  }

  async first(column) {
    await tick();
    const row = this.db._execute(this).results[0] ?? null;
    if (column === undefined || row === null) return row;
    if (!Object.hasOwn(row, column)) throw new Error(`D1_COLUMN_NOTFOUND: ${column}`);
    return row[column];
  }

  async all() {
    await tick();
    return this.db._execute(this);
  }

  run() {
    return this.all();
  }
}

// D1 rejects undefined and stores booleans as integers.
function toSqlite(value) {
  if (value === undefined) throw new TypeError("D1_TYPE_ERROR: undefined is not a bindable value");
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
}
