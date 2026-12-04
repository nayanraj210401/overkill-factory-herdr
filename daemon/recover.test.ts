import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, setRepo, setWork } from "./db.ts";
import { recover, recoveryConfig, prConflict, staleEvidence } from "./recover.ts";
import { recoveryErrors } from "./validate.ts";
import { buildStatus } from "./status.ts";
import type { Run } from "./runner.ts";

const t0 = "2026-11-30T10:00:00Z", t1 = "2026-11-30T10:30:00Z";
const BP = `name: q\nstart: build\nstages:\n  build:\n    agent: builder\n    output: HANDOFF.md\n    next: [done]\n  done:\n    gate: human\n`;

function setup(withOutput: boolean) {
  const repo = mkdtempSync(join(tmpdir(), "rec-repo-"));
  mkdirSync(join(repo, ".factory/blueprints"), { recursive: true });
  writeFileSync(join(repo, ".factory/factory.yaml"), "name: t\nrecovery:\n  enabled: on\n  idle_minutes: 10\n  max_attempts: 2\n");
  writeFileSync(join(repo, ".factory/blueprints/q.yaml"), BP);
  const dir = mkdtempSync(join(tmpdir(), "rec-dir-"));
  const db = open(join(dir, "factory.db"));
  setRepo(db, { slug: "a/b", path: repo, lead: true });
  db.query("INSERT INTO tickets (id, title, state, stage, blueprint, updated_at) VALUES (1, 'Wire it', 'running', 'build', 'q', ?)").run(t0);
  db.query("INSERT INTO sessions (id, ticket, stage, agent, terminal, argv, started_at) VALUES (1, 1, 'build', 'builder', 't1', '[]', ?)").run(t0);
  mkdirSync(join(dir, "tickets/1"), { recursive: true });
  if (withOutput) writeFileSync(join(dir, "tickets/1/HANDOFF.md"), "done");
  const calls: string[][] = [];
  const hc = (terms: object[]): Run => (a) => { calls.push(a); return { code: 0, out: JSON.stringify({ terminals: terms }) }; };
  return { db, dir, repo, hc, calls };
}
const go = (s: ReturnType<typeof setup>, run: Run) => recover(s.db, { dir: s.dir, repo: s.repo, slug: "a/b", run, now: t1 });
const events = (s: ReturnType<typeof setup>) => (s.db.query("SELECT kind FROM ticket_events WHERE kind LIKE 'recovery%'").all() as any[]).map((e) => e.kind);

test("config and errors", () => {
  const { repo } = setup(false);
  expect(recoveryConfig(repo)).toMatchObject({ enabled: true, idle_minutes: 10, max_attempts: 2 });
  expect(recoveryErrors({ recovery: { enabled: "x", idle_minutes: 0, max_attempts: 0, actions: [1] } }).length).toBe(4);
});

test("idle agent with output: stage-done runs for it; no output: nothing", () => {
  const a = setup(true);
  expect(go(a, a.hc([{ address: "t1", status: "idle" }])).length).toBe(1);
  expect(events(a)).toEqual(["recovery"]);
  expect(a.db.query("SELECT ended_at FROM sessions WHERE id = 1").get()).not.toEqual({ ended_at: null });
  const b = setup(false);
  expect(go(b, b.hc([{ address: "t1", status: "idle" }]))).toEqual([]);
  const c = setup(true);
  expect(go(c, c.hc([{ address: "t1", status: "working" }]))).toEqual([]);
});

test("dead terminal: the stage restarts; at the cap the ticket parks with ONE note", () => {
  const s = setup(false);
  const run = (a: string[]) => (a[1] === "ls" ? { code: 0, out: JSON.stringify({ terminals: [] }) } : { code: 0, out: JSON.stringify({ address: "t2" }) });
  expect(go(s, run).length).toBe(1);
  expect(s.db.query("SELECT COUNT(*) AS n FROM sessions WHERE ticket = 1").get()).toEqual({ n: 2 });
  // the new session's terminal is dead again, twice more: second attempt, then the cap
  go(s, run);
  const r = go(s, run);
  expect(r[0]).toContain("parked");
  expect(s.db.query("SELECT state FROM tickets WHERE id = 1").get()).toEqual({ state: "parked" });
  expect(go(s, run)).toEqual([]); // parked: no loop
  expect(s.db.query("SELECT COUNT(*) AS n FROM asks WHERE to_agent = 'overwatch'").get()).toEqual({ n: 1 });
  expect(events(s).filter((k) => k === "recovery").length).toBe(2);
  expect(buildStatus(s.db, new Date(t1)).tickets[0].recovery.length).toBe(3);
});

function park(s: ReturnType<typeof setup>, text: string, extra = "") {
  s.db.query("UPDATE tickets SET state = 'parked', needs_kind = 'parked', needs_text = ?, budget_in = 1000, budget_out = 100, tokens_in = 1000, tokens_out = 10 WHERE id = 1").run(text);
  setWork(s.db, 1, { worktree: s.repo, branch: "factory/1" });
  if (extra) writeFileSync(join(s.dir, "tickets/1/SLICES.md"), extra);
}
const started = (a: string[]) => (a[1] === "ls" ? { code: 0, out: JSON.stringify({ terminals: [] }) } : { code: 0, out: JSON.stringify({ address: "t9" }) });
const state = (s: ReturnType<typeof setup>) => s.db.query("SELECT state, budget_in, blueprint FROM tickets WHERE id = 1").get() as any;

test("budget: raised once with few slices done, up to the ceiling; not when most are done", () => {
  const s = setup(false);
  park(s, "Budget used up (1k/1k in)", "## S1 one\n\n## S2 two\n\n## S3 three\n\n## S4 four\n");
  expect(go(s, started)[0]).toContain("[budget]");
  expect(state(s)).toMatchObject({ state: "running", budget_in: 1500 });
  park(s, "Budget used up (again)");
  expect(go(s, started)).toEqual([expect.stringContaining("gave up on budget")]); // raised once only
  expect(go(s, started)).toEqual([]); // and one note
  expect(s.db.query("SELECT COUNT(*) AS n FROM asks WHERE to_agent = 'overwatch'").get()).toEqual({ n: 1 });
  const m = setup(false);
  park(m, "Budget used up (1k/1k in)", "## S1 one [x]\n\n## S2 two [x]\n\n## S3 three [x]\n\n## S4 four\n");
  expect(go(m, started)).toEqual([]);
  expect(state(m)).toMatchObject({ state: "parked", budget_in: 1000 });
  const c = setup(false);
  writeFileSync(join(c.repo, ".factory/factory.yaml"), "name: t\nrecovery:\n  enabled: on\n  budget:\n    ceiling: 1k\n");
  park(c, "Budget used up", "## S1 one\n\n## S2 two\n");
  expect(go(c, started)).toEqual([]); // the ceiling leaves nothing to raise
});

test("missing blueprint: the only blueprint is taken; two with no default: left alone", () => {
  const s = setup(false);
  s.db.query("UPDATE tickets SET blueprint = 'gone', state = 'queued' WHERE id = 1").run();
  expect(go(s, started)[0]).toContain("[missing-blueprint]");
  expect(state(s)).toMatchObject({ blueprint: "q", state: "queued" });
  const t = setup(false);
  writeFileSync(join(t.repo, ".factory/blueprints/r.yaml"), BP);
  t.db.query("UPDATE tickets SET blueprint = 'gone', state = 'queued' WHERE id = 1").run();
  expect(go(t, started)).toEqual([]);
});

test("hard stop: a configured command restarts with a note; any other stop stays parked", () => {
  const s = setup(false);
  park(s, "Hard stop hit: destructive-commands: git stash drop");
  expect(go(s, started)[0]).toContain("[hard-stop]");
  expect(state(s).state).toBe("running");
  const t = setup(false);
  park(t, "Hard stop hit: destructive-commands: git reset --hard");
  expect(go(t, started)).toEqual([]);
  expect(state(t).state).toBe("parked");
  const u = setup(false);
  park(u, "Hard stop hit: push-to-main: agents don't push; the daemon opens the PR");
  expect(go(u, started)[0]).toContain("[hard-stop]");
});

test("pr conflict: names the files, tells the builder to merge the base in; capped, then ONE note", () => {
  const s = setup(false);
  const run: Run = (a) => (a.includes("merge-tree") ? { code: 1, out: "abc123\nlib/a.js\ndaemon/b.ts\n\nCONFLICT (content)" } : { code: 0, out: "origin/develop" });
  const args = { repo: s.repo, slug: "a/b", id: 1, run, now: t1, on: "PR #5", worktrees: [{ worktree: "/w", base: "origin/develop" }] };
  const r = prConflict(s.db, args) as { note: string };
  expect(r.note).toContain("lib/a.js, daemon/b.ts");
  expect(r.note).toContain("git merge origin/develop");
  prConflict(s.db, args);
  expect(prConflict(s.db, args)).toEqual({ parked: true });
  prConflict(s.db, args);
  expect(s.db.query("SELECT COUNT(*) AS n FROM asks WHERE to_agent = 'overwatch'").get()).toEqual({ n: 1 });
  const off = setup(false);
  writeFileSync(join(off.repo, ".factory/factory.yaml"), "name: t\n");
  expect(prConflict(off.db, { ...args, repo: off.repo })).toBeNull();
});

test("stale evidence: routed back to verify up to the cap, then parked with ONE note", () => {
  const s = setup(false);
  const a = { repo: s.repo, slug: "a/b", id: 1, run: (() => ({ code: 0, out: "" })) as Run, now: t1, why: "evidence: older than the last commit" };
  expect([staleEvidence(s.db, a), staleEvidence(s.db, a), staleEvidence(s.db, a), staleEvidence(s.db, a)]).toEqual(["route", "route", "parked", "parked"]);
  expect(s.db.query("SELECT COUNT(*) AS n FROM asks WHERE to_agent = 'overwatch'").get()).toEqual({ n: 1 });
  expect(s.db.query("SELECT state FROM tickets WHERE id = 1").get()).toEqual({ state: "parked" });
});
