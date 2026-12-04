import { test, expect } from "bun:test";
import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, setRepo } from "./db.ts";
import { advance, sh, startTicket, type Run } from "./runner.ts";
import { endSessions } from "./journal.ts";
import { startRun, killRun } from "./unstick.ts";
import { ticketRuns, findTickets, runLine } from "./query.ts";
import { buildRuns } from "./runs.ts";
import { validateRuns } from "../lib/runs.js";

const now = "2026-12-01T10:00:00Z";

// A feature ticket started on a real temp repo; hc is stubbed and answers like `hc run`.
function setup() {
  const repo = mkdtempSync(join(tmpdir(), "rr-repo-"));
  for (const c of [["init", "-q", "-b", "main"], ["config", "user.email", "t@t"], ["config", "user.name", "t"]]) sh(["git", "-C", repo, ...c]);
  cpSync(join(import.meta.dir, "../fixtures/acme-api/.factory"), join(repo, ".factory"), { recursive: true });
  writeFileSync(join(repo, ".factory/factory.yaml"), `name: t\nquality_floor: ["true"]\n`);
  sh(["git", "-C", repo, "add", "."]);
  sh(["git", "-C", repo, "commit", "-q", "-m", "init"]);
  const dir = mkdtempSync(join(tmpdir(), "rr-factory-"));
  const path = join(dir, "factory.db");
  const db = open(path);
  setRepo(db, { slug: "acme/api", path: repo, lead: true });
  let n = 0;
  const run: Run = (argv, cwd) => argv[0] !== "hc" ? sh(argv, cwd) : { code: 0, out: `{"address":"t${++n}"}` };
  db.query("INSERT INTO tickets (id, title, blueprint, updated_at) VALUES (7, 'Wire it', 'feature', ?)").run(now);
  startTicket(db, { dir, repo, id: 7, run });
  const ticket = () => db.query("SELECT state, stage FROM ticket_lead WHERE id = 7").get() as any;
  return { db, dir, repo, run, path, ticket };
}

test("migration: sessions gain outcome and output, and running it again is harmless", () => {
  const { db, path } = setup();
  const cols = (d = db) => (d.query("PRAGMA table_info(sessions)").all() as { name: string }[]).map((c) => c.name);
  expect(cols()).toEqual(expect.arrayContaining(["outcome", "output"]));
  const v = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  db.exec(`PRAGMA user_version = ${v - 2}`); // a database that ran the columns' migrations but lost the version
  db.close();
  const again = open(path);
  expect((again.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(v);
  expect(cols(again).filter((c) => c === "outcome").length).toBe(1);
});

test("endSessions records the outcome: given, derived from why, and a noted one kept", () => {
  const { db } = setup();
  const add = () => Number(db.query("INSERT INTO sessions (ticket, stage, agent, terminal, argv, started_at) VALUES (7, 'x', 'a', 't0', '[]', ?)").run(now).lastInsertRowid);
  const [a, b, c, d] = [add(), add(), add(), add()];
  endSessions(db, { ticket: 7, id: a, at: now, why: "whatever", outcome: "killed", output: "/x/SPEC.md" });
  endSessions(db, { ticket: 7, id: b, at: now, why: "failed: tests red" });
  db.query("UPDATE sessions SET outcome = 'hard-stop' WHERE id = ?").run(c);
  endSessions(db, { ticket: 7, id: c, at: now, why: "stage done" });
  endSessions(db, { ticket: 7, id: d, at: now, why: "silent for 20+ minutes" });
  const row = (id: number) => db.query("SELECT outcome, output FROM sessions WHERE id = ?").get(id);
  expect(row(a)).toEqual({ outcome: "killed", output: "/x/SPEC.md" });
  expect(row(b)).toEqual({ outcome: "failed", output: null });
  expect(row(c)).toEqual({ outcome: "hard-stop", output: null });
  expect(row(d)).toEqual({ outcome: "stalled", output: null });
});

test("kill records killed; stage-done records done, and failed with its reason", () => {
  const s = setup();
  const first = (s.db.query("SELECT id FROM sessions WHERE ticket = 7 ORDER BY id LIMIT 1").get() as { id: number }).id;
  advance(s.db, { dir: s.dir, repo: s.repo, id: 7, run: s.run, failed: "tests red" });
  expect(s.db.query("SELECT outcome FROM sessions WHERE id = ?").get(first)).toEqual({ outcome: "failed" });
  expect(s.db.query("SELECT text FROM ticket_events WHERE kind = 'session-end' AND session = ?").get(first)).toMatchObject({ text: expect.stringContaining("failed: tests red") });
  const second = Number(s.db.query("INSERT INTO sessions (ticket, stage, agent, terminal, argv, started_at) VALUES (7, 'x', 'a', 't0', '[]', ?)").run(now).lastInsertRowid);
  killRun(s.db, { id: second, run: s.run, now });
  expect(s.db.query("SELECT outcome FROM sessions WHERE id = ?").get(second)).toEqual({ outcome: "killed" });
  const d = setup();
  const open = (d.db.query("SELECT id FROM sessions WHERE ended_at IS NULL").get() as { id: number }).id;
  advance(d.db, { dir: d.dir, repo: d.repo, id: 7, run: d.run });
  expect(d.db.query("SELECT outcome FROM sessions WHERE id = ?").get(open)).toEqual({ outcome: "done" });
});

test("run start: starts the agent, makes the step the visible stage, never moves the state, and is idempotent", () => {
  const s = setup();
  const state = s.ticket().state;
  const r = startRun(s.db, { dir: s.dir, repo: s.repo, id: 7, agent: "reviewer", step: "second-look", brief: "check the retry logic", run: s.run, now });
  expect(r).toMatchObject({ started: true });
  expect(s.db.query("SELECT stage, agent, ended_at FROM sessions WHERE id = ?").get(r.id)).toEqual({ stage: "second-look", agent: "reviewer", ended_at: null });
  expect(s.ticket()).toEqual({ state, stage: "second-look" });
  expect(s.db.query("SELECT name FROM stages WHERE ticket = 7 AND ended_at IS NULL").get()).toEqual({ name: "Second-look" });
  const before = s.db.query("SELECT COUNT(*) AS n FROM sessions").get();
  const again = startRun(s.db, { dir: s.dir, repo: s.repo, id: 7, agent: "reviewer", step: "second-look", run: s.run, now });
  expect(again).toMatchObject({ id: r.id, started: false });
  expect(s.db.query("SELECT COUNT(*) AS n FROM sessions").get()).toEqual(before);
  // A blueprint stage's own name uses that stage.
  const named = startRun(s.db, { dir: s.dir, repo: s.repo, id: 7, agent: "planner", step: "plan", run: s.run, now });
  expect(named.started).toBe(true);
  expect(s.ticket()).toEqual({ state, stage: "plan" });
  expect(() => startRun(s.db, { dir: s.dir, repo: s.repo, id: 7, agent: "reviewer", step: "two words", run: s.run, now })).toThrow(/short name/);
});

test("runs lists a ticket's runs, find shows the latest outcome, and runs.json validates with them", () => {
  const s = setup();
  const r = startRun(s.db, { dir: s.dir, repo: s.repo, id: 7, agent: "reviewer", step: "look", run: s.run, now });
  killRun(s.db, { id: r.id, run: s.run, now });
  const live = startRun(s.db, { dir: s.dir, repo: s.repo, id: 7, agent: "reviewer", step: "look", run: s.run, now });
  const runs = ticketRuns(s.db, { ticket: 7, terms: new Map([[live.terminal!, {}]]) });
  const mine = runs.filter((x) => x.step === "look");
  expect(mine.map((x) => ({ outcome: x.outcome, live: x.live }))).toEqual([{ outcome: "killed", live: false }, { outcome: null, live: true }]);
  expect(runLine(mine[0])).toContain("outcome=killed");
  expect(findTickets(s.db, { factory: "f", now, terms: null })[0].last_outcome).toBe("killed");
  const doc = buildRuns(s.db, new Date(now));
  expect(validateRuns(doc)).toEqual([]);
  expect(doc.runs.find((x) => x.id === r.id)).toMatchObject({ outcome: "killed", output: null });
  expect(validateRuns({ runs: [{ ...doc.runs[0], outcome: 3 }] })).toEqual(["runs[0]: outcome must be text or null"]);
});
