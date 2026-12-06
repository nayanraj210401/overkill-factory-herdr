import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, setRepo, setWork } from "./db.ts";
import { recoverTick } from "./stall.ts";
import type { Run } from "./runner.ts";

const t0 = "2026-11-30T10:00:00Z", t25 = "2026-11-30T10:25:00Z";

function setup(status = "idle") {
  const repo = mkdtempSync(join(tmpdir(), "rec-repo-"));
  mkdirSync(join(repo, ".factory/blueprints"), { recursive: true });
  writeFileSync(join(repo, ".factory/factory.yaml"), "name: t\nticket_lead:\n  idle_minutes: 10\n");
  writeFileSync(join(repo, ".factory/blueprints/quick.yaml"), "name: quick\nstart: build\nstages:\n  build:\n    agent: builder\n");
  const db = open(join(mkdtempSync(join(tmpdir(), "rec-dir-")), "factory.db"));
  setRepo(db, { slug: "a/b", path: repo, lead: true });
  db.query("INSERT INTO tickets (id, title, state, stage, blueprint, updated_at) VALUES (1, 'x', 'running', 'build', 'quick', ?)").run(t0);
  setWork(db, 1, { worktree: "/w" });
  const killed: string[] = [], started: string[] = [];
  const run: Run = (argv) => { if (argv[1] === "kill") killed.push(argv[2]); return { code: 0, out: JSON.stringify({ terminals: [{ address: "t1", status }] }) }; };
  const go = (now: string) => recoverTick(db, { dir: "/d", repo, now, run, log: () => {}, start: (id, stage) => started.push(`${id}:${stage}`) });
  return { db, go, killed, started };
}

test("a silent agent is restarted, then the ticket parks with the command that unblocks it", () => {
  const { db, go, killed, started } = setup();
  db.query("INSERT INTO sessions (id, ticket, stage, agent, terminal, argv, started_at) VALUES (1, 1, 'build', 'builder', 't1', '[]', ?)").run(t0);
  go("2026-11-30T10:05:00Z");
  expect(started).toEqual([]); // not silent long enough
  go(t25);
  expect(killed).toEqual(["t1"]);
  expect(started).toEqual(["1:build"]);
  for (let i = 0; i < 2; i++) { // the new session goes silent too
    db.query("INSERT INTO sessions (ticket, stage, agent, terminal, argv, started_at) VALUES (1, 'build', 'builder', 't1', '[]', ?)").run(t25);
    go(`2026-11-30T1${i + 1}:00:00Z`);
  }
  const t = db.query("SELECT state, needs_text FROM tickets WHERE id = 1").get() as any;
  expect(t.state).toBe("parked");
  expect(t.needs_text).toContain("factory talk 1");
  // the retry budget: each restart says its place in it, and the daemon did all of it
  expect(db.query("SELECT kind, who, text FROM ticket_events WHERE kind IN ('recover-restart', 'parked') ORDER BY id").all()).toEqual([
    { kind: "recover-restart", who: "daemon", text: expect.stringMatching(/^restarted build \(1 of 2\): silent/) },
    { kind: "recover-restart", who: "daemon", text: expect.stringMatching(/^restarted build \(2 of 2\)/) },
    { kind: "parked", who: "daemon", text: expect.stringContaining("2 automatic restarts") }]);
});

test("an agent asking the person, or still working, is left alone", () => {
  for (const status of ["working", "blocked"]) {
    const { db, go, started } = setup(status);
    db.query("INSERT INTO sessions (id, ticket, stage, agent, terminal, argv, started_at) VALUES (1, 1, 'build', 'builder', 't1', '[]', ?)").run(t0);
    go(t25);
    expect(started).toEqual([]);
  }
});

test("a running ticket with no session starts its stage again", () => {
  const { go, started } = setup();
  go(t25);
  expect(started).toEqual(["1:build"]);
});

test("a 'failed N times' park retries after a backoff; a budget park does not", () => {
  const { db, go, started } = setup();
  db.query("UPDATE tickets SET state = 'parked', needs_kind = 'parked', needs_text = 'Build failed 4 times: x'").run();
  go("2026-11-30T10:05:00Z");
  expect(started).toEqual([]);
  go("2026-11-30T10:21:00Z");
  expect(started).toEqual(["1:build"]);
  expect((db.query("SELECT state FROM tickets").get() as any).state).toBe("running");
  db.query("UPDATE tickets SET state = 'parked', needs_text = 'Budget used up (x)', updated_at = ?").run(t0);
  go("2026-11-30T12:00:00Z");
  expect(started).toEqual(["1:build"]);
});
