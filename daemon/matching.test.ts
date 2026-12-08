import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./cli.ts"; // loaded first: validate.ts imported before cli.ts has a cycle error
import { open } from "./db.ts";
import { scriptStats } from "./scriptstats.ts";
import { buildExamples } from "./scriptjobs.ts";
import { nudgeLine } from "./nudge.ts";
import { callMatches, windows, type CallRow } from "./toolcalls.ts";

const before = process.env.FACTORY_HOME;
afterEach(() => { if (before === undefined) delete process.env.FACTORY_HOME; else process.env.FACTORY_HOME = before; });
const NOW = "2026-12-06T12:00:00Z";
const REPLACES = "Bash: cd <path> && grep x > Read: <path>";

test("callMatches: old shape labels as before, normalized entries by their placeholders", () => {
  expect(callMatches("Bash: git status", "Bash", "git status -s")).toBe(true);
  expect(callMatches("Bash: git log", "Bash", "git status")).toBe(false);
  expect(callMatches("Read", "Read", "/a.ts")).toBe(true);
  expect(callMatches("Bash: cd <path> && grep x", "Bash", "cd /a && grep x")).toBe(true);
  expect(callMatches("Bash: cd <path> && grep x", "Bash", "cd /b/c && grep x")).toBe(true);
  expect(callMatches("Bash: cd <path> && grep x", "Bash", "cd /a && sed y")).toBe(false);
  expect(callMatches("Read: <path>", "Read", "/a.ts")).toBe(true);
  expect(callMatches("Read: <path>", "Grep", "/a.ts")).toBe(false);
});

const row = (session: number, at: string, tool: string, input: string, output_bytes: number): CallRow => ({ ticket: 1, session, at, tool, input, output_bytes });

function fixture() {
  const home = (process.env.FACTORY_HOME = mkdtempSync(join(tmpdir(), "match-home-")));
  const dir = join(home, "scripts");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "gx"), `#!/usr/bin/env bash\n# factory-script\n# name: gx\n# description: d\n# usage: gx <n>\n# replaces: ${REPLACES}\n# effects: read\necho hi\n`);
  chmodSync(join(dir, "gx"), 0o755);
  const db = open(":memory:");
  db.query("INSERT INTO tickets (id, title, blueprint, updated_at) VALUES (1, 't', 'feature', ?)").run(NOW);
  db.query("INSERT INTO sessions (id, ticket, stage, agent, started_at, argv) VALUES (1, 1, 'spec', 'a', ?, '[]')").run(NOW);
  db.query("INSERT INTO script_listings (session, script, scope, at) VALUES (1, 'gx', 'global', ?)").run(NOW);
  let n = 0;
  const call = (at: string, tool: string, input: string, bytes: number) =>
    db.query("INSERT INTO tool_calls (id, ticket, session, at, tool, input, input_bytes, output_bytes) VALUES (?, 1, 1, ?, ?, ?, 10, ?)").run(`c${++n}`, at, tool, input, bytes);
  call("2026-12-01T10:00:00Z", "Bash", "cd /a && grep x", 2048);
  call("2026-12-01T10:01:00Z", "Read", "/f.ts", 4096);
  call("2026-12-01T10:02:00Z", "Edit", "/f.ts", 1);
  call("2026-12-01T10:03:00Z", "Bash", "cd /b && grep x", 2048);
  call("2026-12-01T10:04:00Z", "Read", "/g.ts", 2048);
  call("2026-12-01T10:05:00Z", "Edit", "/f.ts", 1);
  call("2026-12-01T10:06:00Z", "Bash", "cd /a && sed y", 1024); // not the script's call
  call("2026-12-01T10:07:00Z", "Read", "/h.ts", 1024);
  for (const at of ["2026-12-02T09:00:00Z", "2026-12-02T09:10:00Z"])
    db.query("INSERT INTO script_runs (script, scope, ticket, session, at, ms, exit, output_bytes, args) VALUES ('gx', 'global', 1, 1, ?, 5, 0, 1024, '[]')").run(at);
  return db;
}

test("a normalized replaces matches other paths but not another command; stats match a hand count", () => {
  const db = fixture();
  const gx = scriptStats(db, { now: NOW, days: 30 }).scripts.find((s) => s.name === "gx")!;
  // two hand windows: 2+4 KB and 2+2 KB, 5 KB on average; 2 runs of 1 KB save 2 x (5 - 1) = 8 KB; both windows are misses
  expect(gx).toMatchObject({ runs: 2, calls_saved: 2, replaced_kb: 5, output_saved_kb: 8, misses: 2, adoption: 0.5 });
  const ex = buildExamples(db, REPLACES);
  expect(ex.length).toBe(1);
  expect(ex[0].calls.map((c) => c.input)).toEqual(["cd /a && grep x", "/f.ts"]);
});

test("windows picks the same two runs and leaves the sed call out", () => {
  const rows = [row(1, "a", "Bash", "cd /a && grep x", 1), row(1, "b", "Bash", "cd /b && grep x", 1), row(1, "c", "Bash", "cd /a && sed y", 1)];
  expect(windows(rows, ["Bash: cd <path> && grep x"]).length).toBe(2);
});

test("the nudge fires on a normalized first call once per session, using the full live command", () => {
  const listed = [{ name: "gx", usage: "gx <n>", replaces: ["Bash: cd <path> && grep x", "Read: <path>"] }];
  const long = `cd /some/where/${"deep/".repeat(80)} && grep x`; // longer than the stored 300-character preview
  const hit = nudgeLine(listed, { tool_name: "Bash", tool_input: { command: long } }, []);
  expect(hit?.name).toBe("gx");
  expect(nudgeLine(listed, { tool_name: "Bash", tool_input: { command: "cd /a && grep x" } }, ["gx"])).toBeNull();
  expect(nudgeLine(listed, { tool_name: "Bash", tool_input: { command: "cd /a && sed y" } }, [])).toBeNull();
  expect(nudgeLine(listed, { tool_name: "Bash", tool_input: { command: "factory script gx 1" } }, [])).toBeNull();
});
