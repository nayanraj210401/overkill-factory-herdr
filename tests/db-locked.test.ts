import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open } from "../daemon/db";

// A transaction that reads, then writes, while another connection writes: a deferred one
// fails at once with "database is locked"; open()'s transactions take the write lock first and wait.
test("read-then-write transaction waits for another writer instead of failing", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "dblock-")), "f.db");
  const a = open(path);
  a.exec("CREATE TABLE t (x INTEGER)");
  // another process holds the write lock for 500ms (this thread blocks while it waits)
  const holder = Bun.spawn(["bun", "-e", `const {Database}=require("bun:sqlite");const d=new Database(process.argv[1]);d.exec("BEGIN IMMEDIATE;INSERT INTO t VALUES (1)");console.log("locked");setTimeout(()=>{d.exec("COMMIT")},500)`, path], { stdout: "pipe" });
  await holder.stdout.getReader().read();
  a.transaction(() => { a.query("SELECT count(*) FROM t").get(); a.exec("INSERT INTO t VALUES (2)"); })();
  expect((a.query("SELECT count(*) AS n FROM t").get() as any).n).toBe(2);
});
