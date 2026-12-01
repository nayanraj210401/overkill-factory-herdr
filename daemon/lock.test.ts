// "database is locked" (#10041): a command run inside change() must not hold the write lock.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { change } from "./cli.ts";
import { open } from "./db.ts";
import { guardRun, sh } from "./runner.ts";

let file = "";
const fresh = () => {
  file = join(mkdtempSync(join(tmpdir(), "lock-")), "factory.db");
  const db = open(file);
  const other = open(file);
  other.exec("PRAGMA busy_timeout = 0");
  return { db, other };
};
const meta = (db: ReturnType<typeof open>, k: string) => (db.query("SELECT value FROM meta WHERE key = ?").get(k) as any)?.value;

test("another writer gets in while a command runs inside change()", () => {
  const { db, other } = fresh();
  let during = "";
  change(db, () => {
    db.query("INSERT INTO meta (key, value) VALUES ('a', '1')").run();
    // A second process writes while the command runs: the lock is free.
    const r = sh(["bun", "-e", `const {Database}=require("bun:sqlite");const d=new Database(process.argv[1]);d.exec("PRAGMA busy_timeout=0");d.exec("INSERT INTO meta (key, value) VALUES ('b', '2')")`, file]);
    during = r.code === 0 ? "wrote" : r.out;
    db.query("INSERT INTO meta (key, value) VALUES ('c', '3')").run();
  });
  expect(during).toBe("wrote");
  expect([meta(db, "a"), meta(db, "b"), meta(db, "c")]).toEqual(["1", "2", "3"]);
});

test("without a command the change still holds the lock and rolls back on a throw", () => {
  const { db, other } = fresh();
  expect(() => change(db, () => {
    db.query("INSERT INTO meta (key, value) VALUES ('a', '1')").run();
    expect(() => other.transaction(() => {})()).toThrow(/locked/);
    throw new Error("nope");
  })).toThrow("nope");
  expect(meta(db, "a")).toBeUndefined();
  expect(db.inTransaction).toBe(false);
});

test("the guard throws when a command would run inside a write transaction", () => {
  const { db } = fresh();
  const run = guardRun(db, sh);
  expect(run(["true"]).code).toBe(0);
  expect(() => db.transaction(() => run(["true"]))()).toThrow(/write transaction/);
});
