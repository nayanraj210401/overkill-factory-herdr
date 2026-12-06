import { afterEach, expect, test } from "bun:test";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, paths } from "./cli.ts";
import { open, setRepo } from "./db.ts";
import { sh, startTicket, type Run } from "./runner.ts";
import { watchContext } from "./handoff.ts";
import { transcriptDir } from "./usage.ts";
import { scriptStats } from "./scriptstats.ts";

const before = process.env.FACTORY_HOME;
afterEach(() => { if (before === undefined) delete process.env.FACTORY_HOME; else process.env.FACTORY_HOME = before; });

const NOW = "2026-12-06T12:00:00Z";
const header = (name: string, replaces: string) => `#!/usr/bin/env bash\n# factory-script\n# name: ${name}\n# description: d\n# usage: ${name} <n>\n# replaces: ${replaces}\n# effects: read\necho hi\n`;
const put = (dir: string, name: string, replaces: string) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), header(name, replaces));
  chmodSync(join(dir, name), 0o755);
};

// Fixture: sessions 1 and 2 (ticket 1) were told about ctx, session 3 (ticket 2) was not. Hand counts in the tests.
function fixture() {
  const home = (process.env.FACTORY_HOME = mkdtempSync(join(tmpdir(), "stats-home-")));
  put(join(home, "scripts"), "ctx", "Bash: gh issue > Bash: git log > Read");
  put(join(home, "scripts"), "lint", "Bash: bun test > Bash: bun lint");
  put(join(home, "scripts"), "idle", "Bash: ls > Bash: pwd");
  const db = open(":memory:");
  for (const id of [1, 2]) db.query("INSERT INTO tickets (id, title, blueprint, updated_at) VALUES (?, 't', 'feature', ?)").run(id, NOW);
  for (const [id, t] of [[1, 1], [2, 1], [3, 2]]) db.query("INSERT INTO sessions (id, ticket, stage, agent, started_at, argv) VALUES (?, ?, 'spec', 'a', ?, '[]')").run(id, t, NOW);
  db.query("INSERT INTO script_listings (session, script, scope, at) VALUES (1, 'ctx', 'global', ?), (2, 'ctx', 'global', ?), (2, 'lint', 'global', ?)").run(NOW, NOW, NOW);
  db.query("INSERT INTO script_state (script, scope, state, updated_at) VALUES ('lint', 'global', 'live', ?), ('idle', 'global', 'archived', ?)").run(NOW, NOW);
  let n = 0;
  const call = (ticket: number, session: number, at: string, tool: string, input: string, bytes: number) =>
    db.query("INSERT INTO tool_calls (id, ticket, session, at, tool, input, input_bytes, output_bytes) VALUES (?, ?, ?, ?, ?, ?, 10, ?)").run(`c${++n}`, ticket, session, at, tool, input, bytes);
  // session 1: ctx by hand twice (16 KB, then 8 KB), an Edit between breaks the run
  call(1, 1, "2026-12-01T10:00:00Z", "Bash", "gh issue view 5", 4096);
  call(1, 1, "2026-12-01T10:01:00Z", "Bash", "git log -5", 4096);
  call(1, 1, "2026-12-01T10:02:00Z", "Read", "/a.ts", 8192);
  call(1, 1, "2026-12-01T10:03:00Z", "Edit", "/a.ts", 10);
  call(1, 1, "2026-12-01T10:04:00Z", "Bash", "gh issue view 6", 2048);
  call(1, 1, "2026-12-01T10:05:00Z", "Bash", "git log -1", 2048);
  call(1, 1, "2026-12-01T10:06:00Z", "Read", "/b.ts", 4096);
  // session 2: ctx by hand 45 days ago (4 KB): outside the window, so not a miss, but a sample of the hand run
  call(1, 2, "2026-10-22T10:00:00Z", "Bash", "gh issue view 1", 1024);
  call(1, 2, "2026-10-22T10:01:00Z", "Bash", "git log", 1024);
  call(1, 2, "2026-10-22T10:02:00Z", "Read", "/c.ts", 2048);
  // session 3 never listed ctx: its 12 KB hand run is a sample, not a miss; and lint by hand (1 KB + 1 KB)
  call(2, 3, "2026-12-02T10:00:00Z", "Bash", "gh issue view 9", 4096);
  call(2, 3, "2026-12-02T10:01:00Z", "Bash", "git log -3", 4096);
  call(2, 3, "2026-12-02T10:02:00Z", "Read", "/d.ts", 4096);
  call(2, 3, "2026-12-02T10:03:00Z", "Task", "sub", 5);
  call(2, 3, "2026-12-02T10:04:00Z", "Bash", "bun test", 1024);
  call(2, 3, "2026-12-02T10:05:00Z", "Bash", "bun lint", 1024);
  const run = (script: string, at: string, exit: number, bytes: number) =>
    db.query("INSERT INTO script_runs (script, scope, ticket, session, at, ms, exit, output_bytes, args) VALUES (?, 'global', 1, 1, ?, 5, ?, ?, '[]')").run(script, at, exit, bytes);
  run("ctx", "2026-12-01T11:00:00Z", 0, 2048);
  run("ctx", "2026-12-01T11:30:00Z", 0, 2048);
  run("ctx", "2026-12-03T09:00:00Z", 1, 5120);
  run("ctx", "2026-10-20T09:00:00Z", 0, 99999); // outside the window
  run("lint", "2026-12-04T09:00:00Z", 0, 5120);
  run("lint", "2026-12-04T09:10:00Z", 0, 5120);
  return { db, home };
}

test("stats on a hand-counted fixture: runs, errors, calls saved, output saved, misses, adoption", () => {
  const { db } = fixture();
  const st = scriptStats(db, { now: NOW, days: 30 });
  const by = Object.fromEntries(st.scripts.map((s) => [s.name, s]));
  // ctx: 3 runs in the window (one failed), 3 KB each; 3 x (3 - 1) = 6 calls; by hand 16, 8, 12, 4 KB: 10 KB on average
  expect(by.ctx).toMatchObject({ scope: "global", state: "trial", runs: 3, errors: 1, avg_output_kb: 3.0, calls_saved: 6, replaced_kb: 10, output_saved_kb: 21, cost: { input: 0, output: 0 } });
  // two windows in session 1, which listed it; session 3 never did and the 45-day-old one is outside the window
  expect(by.ctx.misses).toBe(2);
  expect(by.ctx.adoption).toBe(0.6);
  // lint: 2 runs of 5 KB where the hand run printed 2 KB: it makes output bigger, so the saving is negative
  expect(by.lint).toMatchObject({ state: "live", runs: 2, calls_saved: 2, replaced_kb: 2, output_saved_kb: -6, misses: 0, adoption: 1 });
  // idle: archived, never run, never seen by hand
  expect(by.idle).toMatchObject({ state: "archived", runs: 0, replaced_kb: null, output_saved_kb: null, misses: 0, adoption: null, avg_output_kb: null });
  expect(st.totals).toEqual({ runs: 5, misses: 2, calls_saved: 8, output_saved_kb: 15, scripts_in_use: 2 });
  // the daily series: Dec 1 has two runs and one miss window (10:04), Dec 1's other miss is the first window
  const d = Object.fromEntries(by.ctx.daily.map((x) => [x.day, x]));
  expect(d["2026-12-01"]).toEqual({ day: "2026-12-01", runs: 2, misses: 2 });
  expect(d["2026-12-03"]).toEqual({ day: "2026-12-03", runs: 1, misses: 0 });
  expect(by.ctx.daily.at(-1)!.day).toBe("2026-12-06");
});

test("a shorter window drops older runs and misses; a script nobody listed has no misses", () => {
  const { db } = fixture();
  const st = scriptStats(db, { now: NOW, days: 4 }); // since Dec 2: the Dec 1 runs and miss windows are out
  const ctx = st.scripts.find((s) => s.name === "ctx")!;
  expect(ctx).toMatchObject({ runs: 1, errors: 1, misses: 0, calls_saved: 2, adoption: 1 });
  db.query("DELETE FROM script_listings").run();
  expect(scriptStats(db, { now: NOW, days: 30 }).scripts.find((s) => s.name === "ctx")!.misses).toBe(0);
});

test("factory script stats --json prints the same numbers; --days narrows the window", () => {
  process.env.FACTORY_HOME = mkdtempSync(join(tmpdir(), "stats-cli-"));
  put(join(process.env.FACTORY_HOME, "scripts"), "ctx", "Bash: gh issue > Bash: git log");
  main(["init", "--repo", "acme/api", "--path", mkdtempSync(join(tmpdir(), "stats-repo-")), "--name", "st"], () => {});
  const db = open(paths("st").db);
  db.query("INSERT INTO script_runs (script, scope, at, ms, exit, output_bytes, args) VALUES ('ctx', 'global', ?, 1, 0, 1024, '[]')").run(new Date().toISOString());
  db.close();
  const out: string[] = [];
  main(["script", "stats", "--json", "--days", "7", "--name", "st"], (s) => out.push(s));
  const st = JSON.parse(out.join(""));
  expect(st.days).toBe(7);
  expect(st.scripts[0]).toMatchObject({ name: "ctx", runs: 1, calls_saved: 1 });
  expect(st.totals.scripts_in_use).toBe(1);
});

// Listings are written when the session row is: the first session of a stage and a handoff's next one.
function started(factoryYaml = "") {
  const dir = mkdtempSync(join(tmpdir(), "factory-"));
  process.env.FACTORY_HOME = join(dir, "home");
  const db = open(join(dir, "factory.db"));
  const repo = mkdtempSync(join(tmpdir(), "repo-"));
  for (const c of [["init", "-q", "-b", "main"], ["config", "user.email", "t@t"], ["config", "user.name", "t"]]) sh(["git", "-C", repo, ...c]);
  cpSync(join(import.meta.dir, "../fixtures/acme-api/.factory"), join(repo, ".factory"), { recursive: true });
  writeFileSync(join(repo, ".factory/agents/spec-writer.md"), "---\nrole: spec\nharness: claude\nmodel: sonnet\n---\nWrite INTENT.md.\n");
  put(join(repo, ".factory/scripts"), "ctx", "Bash: gh issue > Bash: git log");
  if (factoryYaml) writeFileSync(join(repo, ".factory/factory.yaml"), factoryYaml);
  sh(["git", "-C", repo, "add", "."]);
  sh(["git", "-C", repo, "commit", "-q", "-m", "init"]);
  const calls: string[][] = [];
  const run: Run = (argv, cwd) => (argv[0] === "hc" ? (calls.push(argv), { code: 0, out: `{"address":"t${10 + calls.length}","state":"live"}` }) : sh(argv, cwd));
  db.query("INSERT INTO tickets (id, title, blueprint, updated_at) VALUES (412, 'Rate-limit login', 'feature', '2026-11-21T10:00:00Z')").run();
  setRepo(db, { slug: "acme/api", path: repo, lead: true });
  startTicket(db, { dir, repo, id: 412, run, now: "2026-11-21T10:00:00Z" });
  return { dir, db, repo, run };
}
const listings = (db: ReturnType<typeof open>) => db.query("SELECT session, script, scope, at FROM script_listings ORDER BY session, script").all();

test("a stage's first session records the scripts its brief listed, whether or not scripts.nudge is on", () => {
  const { db } = started();
  expect(listings(db)).toEqual([{ session: 1, script: "ctx", scope: "repo", at: "2026-11-21T10:00:00Z" }]);
  const off = started("name: x\nscripts: { nudge: false }\n");
  expect(listings(off.db)).toEqual([{ session: 1, script: "ctx", scope: "repo", at: "2026-11-21T10:00:00Z" }]);
  const none = started("name: x\nscripts: { enabled: false }\n"); // no scripts section in the brief: nothing listed
  expect(listings(none.db)).toEqual([]);
});

test("a handoff's next session records its own listings", () => {
  const { dir, db, repo, run } = started();
  const wt = (db.query("SELECT worktree FROM ticket_lead WHERE id = 412").get() as any).worktree as string;
  const folder = join(dir, "tickets/412");
  mkdirSync(folder, { recursive: true });
  mkdirSync(transcriptDir(wt), { recursive: true });
  // 85% of the window: past the ceiling, so the session is replaced without a HANDOFF.md
  writeFileSync(join(transcriptDir(wt), "s1.jsonl"), JSON.stringify({ type: "assistant", timestamp: "2026-11-21T10:30:00Z", message: { id: "m1", model: "claude-sonnet-5-5", usage: { input_tokens: 10, cache_read_input_tokens: 169_990, output_tokens: 5 } } }) + "\n");
  watchContext(db, { dir, repo, run, now: "2026-11-21T10:40:00Z" });
  expect(db.query("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 2 });
  expect(listings(db)).toEqual([
    { session: 1, script: "ctx", scope: "repo", at: "2026-11-21T10:00:00Z" },
    { session: 2, script: "ctx", scope: "repo", at: "2026-11-21T10:40:00Z" },
  ]);
});
