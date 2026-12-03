// Migrations against databases that live factories actually hold.
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIGRATIONS, open } from "./db.ts";

test("the migration: a database that ran branches in origin_ticket's slot (pre-rebase #254) opens and gets origin_ticket", () => {
  const dir = mkdtempSync(join(tmpdir(), "migrate-"));
  const file = join(dir, "factory.db");
  const old = new Database(file, { create: true, strict: true });
  const at = MIGRATIONS.findIndex((m) => (m as any).column === "tickets.origin_ticket");
  const branches = MIGRATIONS.findIndex((m) => typeof m === "string" && /CREATE TABLE (IF NOT EXISTS )?branches/.test(m));
  // What the live database saw: everything before origin_ticket, then branches in its slot,
  // then the rest up to branches' own place.
  for (const m of [...MIGRATIONS.slice(0, at), MIGRATIONS[branches], ...MIGRATIONS.slice(at + 1, branches)])
    typeof m === "string" ? old.exec(m) : m(old);
  old.exec(`PRAGMA user_version = ${branches}`);
  old.close();
  const db = open(file);
  expect((db.query("PRAGMA user_version").get() as any).user_version).toBe(MIGRATIONS.length);
  expect((db.query("PRAGMA table_info(tickets)").all() as any[]).filter((c) => c.name === "origin_ticket")).toHaveLength(1);
  expect(db.query("SELECT * FROM branches").all()).toEqual([]);
});
