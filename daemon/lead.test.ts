import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, setRepo } from "./db.ts";
import { isIdle, leadConfig, leadErrors, leadSleepConfig, leadTick, leadUse, routeToLead } from "./lead.ts";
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

// ── lead.mode: sleep ─────────────────────────────────────────────────────────────────────────
const sleepy = "ticket_lead:\n  enabled: on\n  idle_minutes: 10\n  mode: sleep\n  keep: 3\n";
function sleepRig(yaml: string) {
  const r = setup(yaml);
  r.db.query("INSERT INTO ticket_repos (ticket, repo, lead, worktree, branch) VALUES (1, 'a/b', 1, ?, 'b')").run(r.repo);
  const calls = { started: [] as string[], killed: [] as string[], sent: [] as string[] };
  let lead = "idle"; let leadLive = true;
  const run: Run = (a) => {
    if (a[1] === "run") { calls.started.push(a.join(" ")); return { code: 0, out: JSON.stringify({ address: "L1" }) }; }
    if (a[1] === "send") { calls.sent.push(a[3]); return { code: 0, out: "" }; }
    if (a[1] === "kill") { calls.killed.push(a[2]); return { code: 0, out: "" }; }
    if (a[1] === "get") return { code: 0, out: JSON.stringify({ exit_code: null, status: { state: "idle" } }) };
    return { code: 0, out: JSON.stringify({ terminals: [{ address: "t1", status: "working" }, ...(leadLive ? [{ address: "L1", status: lead }] : [])] }) };
  };
  const open = () => (r.db.query("SELECT COUNT(*) AS n FROM sessions WHERE agent = 'lead' AND ended_at IS NULL").get() as any).n;
  const rows = (kind: string) => r.db.query("SELECT * FROM ticket_events WHERE kind = ? ORDER BY id").all(kind) as any[];
  return { ...r, run, calls, open, rows, set: (s: string, live = true) => { lead = s; leadLive = live; } };
}

test("sleep config: defaults, and the errors validate reports; always stays the default", () => {
  const a = setup(on).repo;
  expect(leadSleepConfig(a)).toEqual({ mode: "always", keep: 12, sleep_minutes: 2 });
  expect(leadConfig(a)).toEqual({ enabled: true, idle_minutes: 10, escalate: ["medium-risk", "high-risk"], lead_cap: 0.1 });
  expect(leadSleepConfig(setup(sleepy).repo)).toEqual({ mode: "sleep", keep: 3, sleep_minutes: 2 });
  expect(leadErrors({ ticket_lead: { mode: "sleep", keep: 5 } })).toEqual([]);
  expect(leadErrors({ ticket_lead: { mode: "nap", keep: 0, sleep_minutes: 0 } }).length).toBe(3);
  expect((buildStatus(setup(on).db) as any).ticket_lead).toEqual({ enabled: true });
  expect((buildStatus(setup(sleepy).db) as any).ticket_lead).toEqual({ enabled: true, mode: "sleep" });
});

test("always mode: the lead starts with no event waiting and is never put to sleep", () => {
  const { db, dir, run, calls, open, rows, set } = sleepRig(on);
  leadTick(db, { dir, now: t1, run });
  expect(calls.started.length).toBe(1);
  set("idle");
  leadTick(db, { dir, now: "2026-11-30T12:00:00Z", run });
  expect(open()).toBe(1);
  expect(calls.killed).toEqual([]);
  expect(rows("lead-wake")).toEqual([]);
  expect(rows("lead-sleep")).toEqual([]);
});

test("sleep: an event wakes the lead once, with the last keep events in its primer; two events wake it once", () => {
  const { db, dir, run, calls, open, rows, set } = sleepRig(sleepy);
  leadTick(db, { dir, now: t1, run }); // first wake: the ticket has no lead yet
  expect(calls.started.length).toBe(1);
  set("idle");
  const later = "2026-11-30T11:00:00Z";
  leadTick(db, { dir, now: later, run }); // settled: put to sleep
  expect(open()).toBe(0);
  expect(calls.killed).toEqual(["L1"]);
  for (const k of ["a", "b", "c", "d"]) journal(db, { ticket: 1, kind: "note", text: `ev-${k}-x`, at: later });
  const tr = { id: 1, repo: "a/b", run, now: later };
  routeToLead(db, { ...tr, text: "[run-ended] #1 build ended" });
  routeToLead(db, { ...tr, text: "[pr-ci-red] #1 CI red" });
  leadTick(db, { dir, now: later, run });
  leadTick(db, { dir, now: later, run });
  expect(calls.started.length).toBe(2);
  expect(open()).toBe(1);
  expect(rows("lead-wake").length).toBe(2);
  expect(rows("lead-wake")[1]).toMatchObject({ who: "lead" });
  expect(rows("lead-wake")[1].text).toContain("2 events waiting");
  const primer = calls.started[1];
  expect(primer).toContain("no standing session");
  expect(primer).toContain("The last 3 events");
  expect(primer).not.toContain("ev-a-x");
  expect(primer).toContain("ev-d-x");
  expect(primer).toContain("exit with /exit");
  expect(primer).not.toContain("factory wait");
});

test("sleep: a lead that exited, or went idle with nothing waiting, ends its session and journals the sleep; one that is working or has notes waiting stays", () => {
  const { db, dir, run, calls, open, rows, set } = sleepRig(sleepy);
  leadTick(db, { dir, now: t1, run });
  expect(open()).toBe(1);
  set("working");
  leadTick(db, { dir, now: "2026-11-30T12:00:00Z", run });
  expect(open()).toBe(1); // working
  set("idle");
  leadTick(db, { dir, now: t1, run });
  expect(open()).toBe(1); // idle for less than sleep_minutes
  routeToLead(db, { id: 1, repo: "a/b", text: "[run-ended] #1 x", run: (() => ({ code: 1, out: "" })) as Run, now: "2026-11-30T12:00:00Z" });
  leadTick(db, { dir, now: "2026-11-30T12:00:00Z", run: ((a: string[]) => (a[1] === "send" ? { code: 1, out: "" } : run(a))) as Run });
  expect(open()).toBe(1); // a note is waiting for it
  db.query("UPDATE asks SET delivered_at = ?").run(t1);
  set("idle", false); // the process exited by itself
  leadTick(db, { dir, now: "2026-11-30T12:05:00Z", run });
  expect(open()).toBe(0);
  const sleep = rows("lead-sleep");
  expect(sleep.length).toBe(1);
  expect(sleep[0]).toMatchObject({ who: "lead" });
  expect(sleep[0].text).toMatch(/lead slept after .* tokens in/);
  expect(db.query("SELECT outcome FROM sessions WHERE agent = 'lead'").get()).toEqual({ outcome: "done" });
  leadTick(db, { dir, now: "2026-11-30T12:06:00Z", run });
  expect(calls.started.length).toBe(1); // nothing waiting: it stays asleep, nothing is billed
  expect(open()).toBe(0);
});
