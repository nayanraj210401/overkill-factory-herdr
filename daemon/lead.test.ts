import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, setRepo } from "./db.ts";
import { isIdle, leadConfig, leadErrors, leadTick, leadUse } from "./lead.ts";
import { journal } from "./journal.ts";
import { buildStatus } from "./status.ts";
import type { Run } from "./runner.ts";

const t0 = "2026-11-30T10:00:00Z", t1 = "2026-11-30T10:11:00Z";

function setup(yaml: string) {
  const repo = mkdtempSync(join(tmpdir(), "lead-repo-"));
  mkdirSync(join(repo, ".factory"));
  writeFileSync(join(repo, ".factory/factory.yaml"), `name: t\n${yaml}`);
  const dir = mkdtempSync(join(tmpdir(), "lead-dir-"));
  const db = open(join(dir, "factory.db"));
  setRepo(db, { slug: "a/b", path: repo, lead: true });
  db.query("INSERT INTO tickets (id, title, state, stage, updated_at) VALUES (1, 'Wire it', 'running', 'build', ?)").run(t0);
  db.query("INSERT INTO sessions (id, ticket, stage, agent, terminal, argv, started_at) VALUES (1, 1, 'build', 'builder', 't1', '[]', ?)").run(t0);
  const hc = (status: string): Run => () => ({ code: 0, out: JSON.stringify({ terminals: [{ address: "t1", status }] }) });
  const kinds = () => (db.query("SELECT kind FROM ticket_events WHERE kind LIKE 'lead-%' ORDER BY id").all() as any[]).map((r) => r.kind);
  return { db, dir, repo, hc, kinds };
}
const on = "ticket_lead:\n  enabled: on\n  idle_minutes: 10\n";

test("config: defaults, and the errors validate reports", () => {
  const { repo } = setup(on);
  expect(leadConfig(repo)).toEqual({ enabled: true, idle_minutes: 10, escalate: ["medium-risk", "high-risk"], lead_cap: 0.1 });
  expect(leadErrors({ ticket_lead: { enabled: "off", escalate: ["low-risk"] } })).toEqual([]);
  expect(leadErrors({ ticket_lead: { enabled: "maybe", idle_minutes: 0, escalate: ["urgent"] } }).length).toBe(3);
});

test("idle: silent past idle_minutes and not working", () => {
  const o = { lastTokenAt: t0, now: t1, idleMinutes: 10 };
  expect(isIdle({ ...o, status: "idle" })).toBe(true);
  expect(isIdle({ ...o, status: "working" })).toBe(false);
  expect(isIdle({ ...o, status: "idle", idleMinutes: 20 })).toBe(false);
});

test("tick: an idle agent emits one idle event; LEAD.md is written once; stage, PR and person events follow", () => {
  const { db, dir, hc, kinds } = setup(on);
  leadTick(db, { dir, now: t1, run: hc("idle") });
  leadTick(db, { dir, now: t1, run: hc("idle") });
  expect(kinds()).toEqual(["lead-idle"]);
  const file = join(dir, "tickets/1/LEAD.md");
  expect(readFileSync(file, "utf8")).toContain("## Open decisions");
  writeFileSync(file, "mine");
  journal(db, { ticket: 1, kind: "pr", text: "opened PR #5", at: t1 });
  journal(db, { ticket: 1, kind: "ask", text: "you asked builder: go on", at: t1 });
  journal(db, { ticket: 1, kind: "ask", text: "lead asked babysitter: x", at: t1 });
  journal(db, { ticket: 1, kind: "session-end", text: "build session ended", at: t1 });
  leadTick(db, { dir, now: t1, run: hc("working") });
  expect(kinds()).toEqual(["lead-idle", "lead-pr-event", "lead-person-message", "lead-stage-ended"]);
  expect(readFileSync(file, "utf8")).toBe("mine");
});

test("a working agent, or tokens inside the window, is not idle", () => {
  const { db, dir, hc, kinds } = setup(on);
  leadTick(db, { dir, now: t1, run: hc("working") });
  db.query("INSERT INTO usage (message_id, ticket, at, model, input, cache_write_5m, cache_write_1h, cache_read, output, usd) VALUES ('m', 1, '2026-11-30T10:05:00Z', 'm', 1, 0, 0, 0, 1, 0)").run();
  leadTick(db, { dir, now: t1, run: hc("idle") });
  expect(kinds()).toEqual([]);
});

test("disabled: nothing is written or journaled", () => {
  const { db, dir, hc, kinds } = setup("ticket_lead:\n  enabled: off\n");
  leadTick(db, { dir, now: t1, run: hc("idle") });
  expect(kinds()).toEqual([]);
  expect(existsSync(join(dir, "tickets"))).toBe(false);
});

test("lead tokens count against a share of the ticket's budget", () => {
  const { db } = setup(on);
  db.query("UPDATE tickets SET budget_in = 1000, budget_out = 100 WHERE id = 1").run();
  db.query("INSERT INTO sessions (ticket, stage, agent, argv, started_at, tokens_in, tokens_out) VALUES (1, 'build', 'lead', '[]', ?, 150, 1)").run(t0);
  expect(leadUse(db, 1, 0.1).over).toBe(true);
  expect(leadUse(db, 1, 0.2).over).toBe(false);
});

test("status.json carries ticket_lead.enabled, which the ticket page gates on", () => {
  expect((buildStatus(setup(on).db) as any).ticket_lead).toEqual({ enabled: true });
  expect((buildStatus(setup("ticket_lead:\n  enabled: off\n").db) as any).ticket_lead).toEqual({ enabled: false });
  expect((buildStatus(setup("").db) as any).ticket_lead).toEqual({ enabled: false });
});

test("a started ticket gets one persistent lead, ended at merge; a park and an idle agent go to it first", () => {
  const { db, dir, repo } = setup(on);
  db.query("INSERT INTO ticket_repos (ticket, repo, lead, worktree, branch) VALUES (1, 'a/b', 1, ?, 'b')").run(repo);
  mkdirSync(join(repo, ".factory/agents"), { recursive: true });
  writeFileSync(join(repo, ".factory/agents/lead.md"), "---\nrole: Ticket lead\n---\nLead prompt.\n");
  const started: string[] = [], sent: string[] = [], killed: string[] = [];
  const run: Run = (a) => {
    if (a[1] === "run") { started.push(a.join(" ")); return { code: 0, out: JSON.stringify({ address: "L1" }) }; }
    if (a[1] === "send") { sent.push(a[3]); return { code: 0, out: "" }; }
    if (a[1] === "kill") { killed.push(a[2]); return { code: 0, out: "" }; }
    if (a[1] === "get") return { code: 0, out: JSON.stringify({ exit_code: null, status: { state: "idle" } }) };
    return { code: 0, out: JSON.stringify({ terminals: [{ address: "t1", status: "working" }, { address: "L1", status: "idle" }] }) };
  };
  leadTick(db, { dir, now: t1, run });
  leadTick(db, { dir, now: t1, run });
  expect(started.length).toBe(1);
  expect(db.query("SELECT COUNT(*) AS n FROM sessions WHERE agent = 'lead' AND ended_at IS NULL").get()).toEqual({ n: 1 });
  db.query("UPDATE tickets SET state = 'parked', needs_kind = 'parked', needs_text = 'which db?' WHERE id = 1").run();
  leadTick(db, { dir, now: t1, run });
  leadTick(db, { dir, now: t1, run });
  expect(sent.filter((s) => s.includes("which db?")).length).toBe(1);
  db.query("UPDATE tickets SET state = 'merged' WHERE id = 1").run();
  leadTick(db, { dir, now: t1, run });
  expect(killed).toEqual(["L1"]);
  expect(db.query("SELECT COUNT(*) AS n FROM sessions WHERE agent = 'lead' AND ended_at IS NULL").get()).toEqual({ n: 0 });
});
