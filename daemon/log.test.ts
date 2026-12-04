import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonLog, rotate } from "./log.ts";

test("every line gets an ISO date-time; a repeat is dropped until it changes or an hour passes", () => {
  const out: string[] = [];
  let t = Date.parse("2026-12-01T10:00:00Z");
  const log = daemonLog((s) => out.push(s), { now: () => t });
  log("factory: #5 didn't start: no blueprint \"feature\" (try 1)");
  t += 5000; log("factory: #5 didn't start: no blueprint \"feature\" (try 2)");
  t += 5000; log("factory: #6 didn't start: no blueprint \"feature\" (try 3)");
  t += 5000; log("database is locked");
  expect(out).toEqual([
    "2026-12-01T10:00:00.000Z factory: #5 didn't start: no blueprint \"feature\" (try 1)",
    "2026-12-01T10:00:10.000Z factory: #6 didn't start: no blueprint \"feature\" (try 3)",
    "2026-12-01T10:00:15.000Z database is locked",
  ]);
  t += 60 * 60 * 1000; log("factory: #5 didn't start: no blueprint \"feature\" (try 9)");
  expect(out).toHaveLength(4);
});

test("rotation keeps the file near the cap and 3 files in all", () => {
  const dir = mkdtempSync(join(tmpdir(), "log-"));
  const f = join(dir, "daemon.log");
  for (const n of ["a", "b", "c"]) { writeFileSync(f, n.repeat(100)); expect(rotate(f, 50, 3)).toBe(true); }
  expect(statSync(f).size).toBe(0);
  expect(readFileSync(f + ".1", "utf8")[0]).toBe("c");
  expect(readFileSync(f + ".2", "utf8")[0]).toBe("b");
  expect(existsSync(f + ".3")).toBe(false);
  expect(rotate(f, 50, 3)).toBe(false);
});
