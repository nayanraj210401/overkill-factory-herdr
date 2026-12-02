import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, setRepo } from "./db.ts";
import { recover, recoveryConfig } from "./recover.ts";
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
