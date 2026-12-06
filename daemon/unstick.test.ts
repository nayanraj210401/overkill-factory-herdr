import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sh } from "./runner.ts";
import { open, setRepo, setWork } from "./db.ts";
import { message, killRun, recheck, restartRun, parseTarget } from "./unstick.ts";
import type { Run } from "./runner.ts";
void sh;

const now = "2026-12-01T10:00:00Z";
const repo = join(import.meta.dir, "../fixtures/acme-api");

// A ticket in each state the tools must work in; hc is stubbed and answers like `hc run`.
function setup(state: string, stage: string) {
  const dir = mkdtempSync(join(tmpdir(), "unstick-"));
  const db = open(join(dir, "factory.db"));
  setRepo(db, { slug: "acme/api", path: repo, lead: true });
  const wt = mkdtempSync(join(tmpdir(), "unstick-wt-"));
  db.query("INSERT INTO tickets (id, title, blueprint, state, stage, needs_kind, needs_text, updated_at) VALUES (1, 'Wire it', 'feature', ?, ?, ?, ?, ?)")
    .run(state, stage, state === "parked" ? "parked" : null, state === "parked" ? "stuck" : null, now);
  if (state !== "grooming") setWork(db, 1, { worktree: wt });
  const calls: string[][] = [];
  let live = true;
  const run: Run = (argv) => {
    calls.push(argv);
    if (argv[0] === "hc" && argv[1] === "run") return { code: 0, out: '{"address":"t9"}' };
    if (argv[0] === "hc" && argv[1] === "get") return { code: 0, out: JSON.stringify({ exit_code: live ? null : 1 }) };
    if (argv[0] === "hc") return { code: 0, out: "" };
    return { code: 1, out: "stubbed" };
  };
  const session = (stg: string, agent: string, terminal = "t1") =>
    Number(db.query("INSERT INTO sessions (ticket, stage, agent, terminal, argv, started_at) VALUES (1, ?, ?, ?, '[]', ?)").run(stg, agent, terminal, now).lastInsertRowid);
  const ticket = () => db.query("SELECT state, stage FROM tickets WHERE id = 1").get();
  return { db, dir, run, calls, session, ticket, setLive: (b: boolean) => { live = b; } };
}
const states: [string, string][] = [["parked", "spec"], ["grooming", "groom"], ["running", "spec"]];

test("targets: run:<id> is a run, a number or #number a ticket", () => {
  expect(parseTarget("run:7")).toEqual({ run: 7 });
  expect(parseTarget("#12")).toEqual({ ticket: 12 });
  expect(parseTarget("12")).toEqual({ ticket: 12 });
  expect(() => parseTarget("r7")).toThrow(/run:7/);
});

for (const [state, stage] of states) {
  test(`msg on a ${state} ticket: delivered to the live agent, state and stage untouched`, () => {
    const s = setup(state, stage);
    s.session(stage, "spec-writer");
    const before = s.ticket();
    const r = message(s.db, { target: "1", text: "try the other db", run: s.run, now });
    expect(r).toMatchObject({ agent: "spec-writer", delivered: true });
    expect(s.calls.some((c) => c[1] === "send" && c[3].includes("try the other db"))).toBe(true);
    expect(s.db.query("SELECT kind FROM ticket_events WHERE kind = 'person-message'").all().length).toBe(1);
    expect(s.ticket()).toEqual(before);
  });

  test(`kill on a ${state} ticket ends the row and leaves the ticket alone`, () => {
    const s = setup(state, stage);
    const id = s.session(stage, "spec-writer");
    const before = s.ticket();
    killRun(s.db, { id, run: s.run, now });
    expect(s.calls).toContainEqual(["hc", "kill", "t1"]);
    expect(s.db.query("SELECT ended_at FROM sessions WHERE id = ?").get(id)).toEqual({ ended_at: now });
    expect(s.db.query("SELECT text FROM ticket_events WHERE kind = 'session-end'").get()).toMatchObject({ text: expect.stringContaining("killed by the person") });
    expect(s.ticket()).toEqual(before);
    expect(() => killRun(s.db, { id, run: s.run, now })).toThrow(/ended already/);
  });
}

test("msg queues when no session is live, and is delivered once one exists", () => {
  const s = setup("parked", "spec");
  const r = message(s.db, { target: "1", text: "wake up", run: s.run, now });
  expect(r).toMatchObject({ agent: "lead", delivered: false });
  expect(s.calls.some((c) => c[1] === "send")).toBe(false);
  s.session("spec", "lead");
  message(s.db, { target: "1", text: "again", run: s.run, now });
  expect(s.calls.filter((c) => c[1] === "send").length).toBe(2);
  expect(s.db.query("SELECT COUNT(*) AS n FROM asks WHERE delivered_at IS NULL").get()).toEqual({ n: 0 });
});

test("msg to a run goes to that session's agent; a lead is preferred for a ticket", () => {
  const s = setup("running", "spec");
  const a = s.session("spec", "spec-writer", "t1");
  s.session("lead", "lead", "t2");
  expect(message(s.db, { target: "1", text: "x", run: s.run, now }).agent).toBe("lead");
  expect(message(s.db, { target: `run:${a}`, text: "y", run: s.run, now }).agent).toBe("spec-writer");
  expect(() => message(s.db, { target: "run:99", text: "z", run: s.run, now })).toThrow(/no run 99/);
});

test("msg to a session waiting on a question is held for a later tick", () => {
  const s = setup("running", "spec");
  s.session("spec", "spec-writer");
  const blocked: Run = (argv) => (argv[1] === "get" ? { code: 0, out: JSON.stringify({ exit_code: null, status: { state: "blocked" } }) } : s.run(argv));
  expect(message(s.db, { target: "1", text: "hi", run: blocked, now }).delivered).toBe(false);
  expect(message(s.db, { target: "1", text: "hi2", run: s.run, now }).delivered).toBe(true);
});

test("restart starts the same agent in the same stage, without moving the ticket", () => {
  const s = setup("running", "spec");
  const id = s.session("spec", "spec-writer");
  const before = s.ticket();
  const r = restartRun(s.db, { dir: s.dir, repo, id, run: s.run, now });
  expect(r).toMatchObject({ stage: "spec", agent: "spec-writer", terminal: "t9" });
  expect(s.db.query("SELECT stage, agent, ended_at FROM sessions ORDER BY id").all()).toEqual([
    { stage: "spec", agent: "spec-writer", ended_at: now }, { stage: "spec", agent: "spec-writer", ended_at: null }]);
  expect(s.ticket()).toEqual(before);
  expect(s.db.query("SELECT COUNT(*) AS n FROM stages WHERE ticket = 1").get()).toEqual({ n: 0 }); // no stage entered
});

test("a restart is journaled with who did it: you by default, the lead when it says so", () => {
  const s = setup("running", "spec");
  const id = s.session("spec", "spec-writer");
  restartRun(s.db, { dir: s.dir, repo, id, run: s.run, now });
  const id2 = (s.db.query("SELECT id FROM sessions WHERE ended_at IS NULL").get() as { id: number }).id;
  restartRun(s.db, { dir: s.dir, repo, id: id2, run: s.run, now, who: "lead" });
  expect(s.db.query("SELECT kind, who, text FROM ticket_events WHERE kind = 'restart' ORDER BY id").all()).toEqual([
    { kind: "restart", who: "you", text: `restarted spec (run ${id})` }, { kind: "restart", who: "lead", text: `restarted spec (run ${id2})` }]);
});

test("restart works on a parked ticket too, and refuses a run that is gone", () => {
  const s = setup("parked", "spec");
  const id = s.session("spec", "spec-writer");
  restartRun(s.db, { dir: s.dir, repo, id, run: s.run, now });
  expect(s.ticket()).toEqual({ state: "parked", stage: "spec" });
  expect(() => restartRun(s.db, { dir: s.dir, repo, id: 99, run: s.run, now })).toThrow(/no run 99/);
});

test("restart of a grooming run grooms again in place", () => {
  const s = setup("grooming", "groom");
  const id = s.session("groom", "triager");
  restartRun(s.db, { dir: s.dir, repo, id, run: s.run, now });
  expect(s.ticket()).toEqual({ state: "grooming", stage: "groom" });
  expect(s.db.query("SELECT COUNT(*) AS n FROM sessions WHERE ended_at IS NULL").get()).toEqual({ n: 1 });
});

for (const [state, stage] of states.filter(([x]) => x !== "grooming")) {
  test(`check on a ${state} ticket records evidence and never moves it`, () => {
    const s = setup(state, stage);
    const before = s.ticket();
    const r = recheck(s.db, { dir: s.dir, repo, id: 1, name: "tests", run: s.run, now });
    expect(r.map((x) => x.check)).toEqual(["tests"]);
    expect(typeof r[0].pass).toBe("boolean");
    expect((s.db.query("SELECT COUNT(*) AS n FROM evidence WHERE ticket = 1").get() as any).n).toBeGreaterThan(0);
    expect(s.ticket()).toEqual(before);
  });
}

test("check with no name runs the blueprint's checks", () => {
  const s = setup("running", "verify");
  expect(recheck(s.db, { dir: s.dir, repo, id: 1, run: s.run, now }).length).toBeGreaterThan(0);
});
