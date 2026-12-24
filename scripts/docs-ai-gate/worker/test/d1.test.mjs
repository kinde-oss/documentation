import {test} from "node:test";
import assert from "node:assert/strict";
import {createD1} from "./d1.mjs";

async function table() {
  const db = createD1({schema: false});
  await db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, n INTEGER)");
  return db;
}

test("prepare().bind() supports first, all and run like D1", async () => {
  const db = await table();
  const ins = db.prepare("INSERT INTO t (name, n) VALUES (?1, ?2)");
  const res = await ins.bind("a", 1).run();
  assert.equal(res.success, true);
  assert.equal(res.meta.changes, 1);
  assert.equal(res.meta.last_row_id, 1);
  await ins.bind("b", true).run();

  const all = await db.prepare("SELECT name, n FROM t ORDER BY id").all();
  assert.deepEqual(all.results, [
    {name: "a", n: 1},
    {name: "b", n: 1}
  ]);
  assert.deepEqual(await db.prepare("SELECT name FROM t WHERE n = ?").bind(1).first(), {name: "a"});
  assert.equal(await db.prepare("SELECT name FROM t WHERE id = 2").first("name"), "b");
  assert.equal(await db.prepare("SELECT name FROM t WHERE id = 9").first("name"), null);
  await assert.rejects(db.prepare("SELECT name FROM t").first("missing"), /COLUMN_NOTFOUND/);
  assert.throws(() => ins.bind("c", undefined), /D1_TYPE_ERROR/);

  const ret = await db.prepare("UPDATE t SET n = n + 1 RETURNING name").all();
  assert.equal(ret.meta.changes, 2);
  assert.equal(ret.results.length, 2);
});

test("batch is one transaction: a failing statement rolls back the others", async () => {
  const db = await table();
  const ins = db.prepare("INSERT INTO t (name) VALUES (?)");
  await assert.rejects(db.batch([ins.bind("x"), ins.bind("y"), ins.bind("x")]), /UNIQUE/);
  assert.equal(await db.prepare("SELECT COUNT(*) AS c FROM t").first("c"), 0);

  const results = await db.batch([ins.bind("x"), db.prepare("SELECT name FROM t")]);
  assert.deepEqual(results[1].results, [{name: "x"}]);
});

test("concurrent callers interleave between calls but never inside a batch", async () => {
  const db = await table();
  await db.prepare("INSERT INTO t (name, n) VALUES ('counter', 0)").run();

  // Read, then write: concurrent callers lose updates, as they would on D1.
  const racy = async () => {
    const n = await db.prepare("SELECT n FROM t WHERE name = 'counter'").first("n");
    await db
      .prepare("UPDATE t SET n = ? WHERE name = 'counter'")
      .bind(n + 1)
      .run();
  };
  await Promise.all(Array.from({length: 10}, racy));
  assert.ok((await db.prepare("SELECT n FROM t").first("n")) < 10);

  // One statement or one batch is atomic.
  await db.prepare("UPDATE t SET n = 0").run();
  const inc = db.prepare("UPDATE t SET n = n + 1 WHERE name = 'counter'");
  await Promise.all(Array.from({length: 10}, () => db.batch([inc, inc])));
  assert.equal(await db.prepare("SELECT n FROM t").first("n"), 20);
});

test("the schema loads by default with foreign keys on", async () => {
  const db = createD1();
  const tables = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  assert.ok(tables.results.some((t) => t.name === "runs"));
  assert.equal(await db.prepare("PRAGMA foreign_keys").first("foreign_keys"), 1);
});
