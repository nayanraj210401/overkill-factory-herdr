import { test, expect } from "bun:test";
import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, setRepo } from "./db.ts";
import { sh, startTicket, type Run } from "./runner.ts";
import { watchSessions } from "./cli.ts";
import { leadDrives, leadPrimer, recordStageDone } from "./lead.ts";
import { recoverTick } from "./stall.ts";

// A ticket running its first stage, in a repo whose lead is on or off.
function setup(lead: boolean) {
  const repo = mkdtempSync(join(tmpdir(), "repo-"));
  for (const c of [["init", "-q", "-b", "main"], ["config", "user.email", "t@t"], ["config", "user.name", "t"]]) sh(["git", "-C", repo, ...c]);
  cpSync(join(import.meta.dir, "../fixtures/acme-api/.factory"), join(repo, ".factory"), { recursive: true });
  writeFileSync(join(repo, ".factory/factory.yaml"), `name: t\nquality_floor: ["true"]\nticket_lead:\n  enabled: ${lead ? "on" : "off"}\n`);
  sh(["git", "-C", repo, "add", "."]);
  sh(["git", "-C", repo, "commit", "-q", "-m", "init"]);
  const dir = mkdtempSync(join(tmpdir(), "factory-"));
  const db = open(join(dir, "factory.db"));
  setRepo(db, { slug: "acme/api", path: repo, lead: true });
  let n = 0;
  const run: Run = (argv, cwd) => (argv[0] === "hc" ? { code: 0, out: `{"address":"t${++n}"}` } : sh(argv, cwd));
  db.query(`INSERT INTO tickets (id, title, blueprint, updated_at) VALUES (7, 'Wire it', 'feature', '2026-11-21T10:00:00Z')`).run();
  startTicket(db, { dir, repo, id: 7, run });
  const ticket = () => db.query("SELECT state, stage FROM ticket_lead WHERE id = 7").get() as any;
  const sessions = () => (db.query("SELECT COUNT(*) AS n FROM sessions").get() as any).n as number;
  const open_ = () => (db.query("SELECT COUNT(*) AS n FROM sessions WHERE ended_at IS NULL").get() as any).n as number;
  const ended = () => (db.query("SELECT text FROM ticket_events WHERE kind = 'run-ended' ORDER BY id").all() as any[]).map((r) => r.text as string);
  const p = { dir, db: join(dir, "factory.db"), status: join(dir, "status.json") };
  writeFileSync(join(dir, "tickets/7/INTENT.md"), "intent\n");
  const exited: Run = (argv) => argv[1] === "get" ? { code: 0, out: '{"exit_code":0}' } : argv[0] === "hc" && argv[1] === "read" ? { code: 0, out: "" } : argv[1] === "run" ? { code: 0, out: '{"address":"t9"}' } : argv[0] === "gh" ? (argv[2] === "list" ? { code: 0, out: "[]" } : argv[1] === "api" ? { code: 0, out: argv[2]?.startsWith("user/teams") ? "[]" : "you" } : { code: 0, out: "{\"state\":\"OPEN\",\"body\":\"\",\"assignees\":[]}" }) : sh(argv);
  return { db, dir, repo, p, run, exited, ticket, sessions, open_, ended };
}

test("the predicate is the repo's ticket_lead.enabled", () => {
  expect(leadDrives(setup(true).repo)).toBe(true);
  expect(leadDrives(setup(false).repo)).toBe(false);
});

test("lead on: a worker session ending emits run-ended and leaves the ticket at its step", () => {
  const t = setup(true);
  const before = { ...t.ticket(), n: t.sessions() };
  const logs: string[] = [];
  watchSessions(t.db, t.p, t.exited, (s) => logs.push(s));
  expect(t.ended().length).toBe(1);
  expect(t.ended()[0]).toContain("ended");
  expect(t.ticket()).toEqual({ state: before.state, stage: before.stage });
  expect(t.sessions()).toBe(before.n);
  expect(t.open_()).toBe(0);
  expect(logs.join("\n")).toContain("the lead decides");
});

test("lead on: the lead's own session ending is not a step ending", () => {
  const t = setup(true);
  t.db.query("UPDATE sessions SET ended_at = '2026-11-21T10:01:00Z'").run();
  t.db.query("INSERT INTO sessions (ticket, stage, agent, terminal, argv, started_at) VALUES (7, 'lead', 'lead', 'tl', '[]', '2026-11-21T10:00:00Z')").run();
  const at = t.ticket();
  watchSessions(t.db, t.p, t.exited, () => {});
  expect(t.ended()).toEqual([]);
  expect(t.ticket()).toEqual(at);
});

test("lead on: stage-done records and emits, does not advance, and twice is a no-op", () => {
  const t = setup(true);
  const at = t.ticket();
  expect(recordStageDone(t.db, { id: 7, now: "2026-11-21T10:05:00Z" })).toBe(1);
  expect(t.open_()).toBe(0);
  expect(t.ended().length).toBe(1);
  expect(t.ended()[0]).toContain("done");
  expect(t.ticket()).toEqual(at);
  expect(recordStageDone(t.db, { id: 7, now: "2026-11-21T10:06:00Z" })).toBe(0);
  expect(t.ended().length).toBe(1);
});

test("lead on: a failed stage-done carries its reason to the lead", () => {
  const t = setup(true);
  recordStageDone(t.db, { id: 7, failed: "tests red", now: "2026-11-21T10:05:00Z" });
  expect(t.ended()[0]).toContain("failed: tests red");
  expect(t.ticket().stage).toBe("spec");
});

test("lead on: stall recovery leaves a silent or sessionless ticket to the lead", () => {
  const t = setup(true);
  t.db.query("UPDATE sessions SET ended_at = '2026-11-21T10:01:00Z'").run();
  t.db.query("UPDATE ticket_repos SET worktree = '/w' WHERE ticket = 7").run();
  t.db.query("UPDATE tickets SET updated_at = '2026-11-21T10:00:00Z' WHERE id = 7").run();
  const started: string[] = [];
  recoverTick(t.db, { dir: t.dir, repo: t.repo, now: "2026-11-22T10:00:00Z", run: t.exited, log: () => {}, start: (id, s) => started.push(`${id}:${s}`) });
  expect(started).toEqual([]);
});

test("lead off: a session ending advances the ticket, as before", () => {
  const t = setup(false);
  watchSessions(t.db, t.p, t.exited, () => {});
  expect(t.ticket().stage).toBe("plan");
  expect(t.sessions()).toBe(2);
});

test("lead off: stall recovery still restarts a sessionless stage", () => {
  const t = setup(false);
  t.db.query("UPDATE sessions SET ended_at = '2026-11-21T10:01:00Z'").run();
  t.db.query("UPDATE ticket_repos SET worktree = '/w' WHERE ticket = 7").run();
  t.db.query("UPDATE tickets SET updated_at = '2026-11-21T10:00:00Z' WHERE id = 7").run();
  const started: string[] = [];
  recoverTick(t.db, { dir: t.dir, repo: t.repo, now: "2026-11-22T10:00:00Z", run: t.exited, log: () => {}, start: (id, s) => started.push(`${id}:${s}`) });
  expect(started.length).toBe(1);
});

test("the lead's prompt carries the blueprint checklist commands", () => {
  const p = leadPrimer({ id: 7, title: "Wire it", folder: "/f", worktrees: ["/w"], digest: "", role: "", escalate: ["high-risk"] });
  for (const c of ["factory run start 7 <agent> --step <name>", "factory wait 7 --for run-ended", "factory check 7", "factory msg run:<id>", "factory run restart run:<id>", "factory runs 7", "LEAD.md", "never edit code"])
    expect(p).toContain(c);
});
