import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, setRepo } from "./db.ts";
import { ack, emit, emitOnce, eventNote, eventsSince, listEvents, routeEvents } from "./events.ts";
import { openAsks } from "./ask.ts";
import type { Run } from "./runner.ts";

const t0 = "2026-11-30T10:00:00Z", t1 = "2026-11-30T10:05:00Z";

function setup(yaml: string) {
  const repo = mkdtempSync(join(tmpdir(), "events-repo-"));
  mkdirSync(join(repo, ".factory"));
  writeFileSync(join(repo, ".factory/factory.yaml"), `name: t\n${yaml}`);
  const db = open(join(mkdtempSync(join(tmpdir(), "events-dir-")), "factory.db"));
  setRepo(db, { slug: "a/b", path: repo, lead: true });
  db.query("INSERT INTO tickets (id, title, state, stage, updated_at) VALUES (1, 'Wire it', 'running', 'build', ?)").run(t0);
  const sent: string[][] = [];
  const run: Run = (argv) => { sent.push(argv); return { code: 1, out: "" }; }; // no terminal is live
  return { db, run, sent };
}
const lead = "ticket_lead:\n  enabled: on\n";

test("emit writes a journal row of its kind, and a ticketless one reads back with ticket null", () => {
  const { db } = setup("");
  const id = emit(db, { ticket: 1, kind: "run-ended", text: "builder session 4 ended: shell returned", session: 3, ref: "session:3", at: t0 });
  const none = emit(db, { ticket: null, kind: "plan-window-80", text: "plan window at 80%", at: t1 });
  expect(listEvents(db)).toEqual([
    { id, ticket: 1, session: 3, kind: "run-ended", text: "builder session 4 ended: shell returned", ref: "session:3", at: t0 },
    { id: none!, ticket: null, session: null, kind: "plan-window-80", text: "plan window at 80%", ref: null, at: t1 },
  ]);
  expect(listEvents(db, { ticket: 1 }).length).toBe(1);
  expect(listEvents(db, { kinds: ["plan-window-80"] }).length).toBe(1);
  expect(listEvents(db, { sinceId: id! }).length).toBe(1);
  expect(listEvents(db, { sinceAt: t0 }).length).toBe(1);
});

test("other journal kinds are not events, and emitOnce writes one per session", () => {
  const { db } = setup("");
  db.query("INSERT INTO ticket_events (ticket, kind, text, at) VALUES (1, 'stage', 'entered build', ?)").run(t0);
  expect(listEvents(db)).toEqual([]);
  const e = { ticket: 1, session: 3, kind: "run-ended" as const, text: "ended", at: t0 };
  expect(emitOnce(db, e)).not.toBeNull();
  expect(emitOnce(db, e)).toBeNull();
  expect(listEvents(db).length).toBe(1);
});

test("a cursor per reader: new events only, advanced by ack, never back", () => {
  const { db } = setup("");
  const a = emit(db, { ticket: 1, kind: "run-idle", text: "quiet", at: t0 })!;
  expect(eventsSince(db, { reader: "r1" }).map((e) => e.id)).toEqual([a]);
  ack(db, "r1", a);
  expect(eventsSince(db, { reader: "r1" })).toEqual([]);
  expect(eventsSince(db, { reader: "r2" }).length).toBe(1);
  const b = emit(db, { ticket: 1, kind: "hard-stop", text: "rm -rf", at: t1 })!;
  expect(eventsSince(db, { reader: "r1" }).map((e) => e.id)).toEqual([b]);
  expect(eventsSince(db, { reader: "r1", kinds: ["run-idle"] })).toEqual([]);
  ack(db, "r1", a);
  expect(eventsSince(db, { reader: "r1" }).map((e) => e.id)).toEqual([b]);
});

test("routing: to the lead when its repo runs one, else to overwatch; ticketless to overwatch; once", () => {
  const withLead = setup(lead);
  emit(withLead.db, { ticket: 1, kind: "run-ended", text: "builder session 4 ended: shell returned", at: t0 });
  emit(withLead.db, { ticket: null, kind: "plan-window-80", text: "plan window at 80%", at: t0 });
  routeEvents(withLead.db, { run: withLead.run, now: t1 });
  expect(openAsks(withLead.db, "lead").map((a) => [a.about, a.text])).toEqual([[1, "[run-ended] #1 builder session 4 ended: shell returned"]]);
  expect(openAsks(withLead.db, "overwatch").map((a) => [a.about, a.text])).toEqual([[null, "[plan-window-80] plan window at 80%"]]);
  routeEvents(withLead.db, { run: withLead.run, now: t1 });
  expect(openAsks(withLead.db).length).toBe(2);

  const noLead = setup("");
  emit(noLead.db, { ticket: 1, kind: "hard-stop", text: "hard stop in build: rm -rf", at: t0 });
  routeEvents(noLead.db, { run: noLead.run, now: t1 });
  expect(openAsks(noLead.db, "lead")).toEqual([]);
  expect(openAsks(noLead.db, "overwatch").map((a) => a.text)).toEqual(["[hard-stop] #1 hard stop in build: rm -rf"]);
  emit(noLead.db, { ticket: 1, kind: "run-idle", text: "quiet", at: t1 });
  routeEvents(noLead.db, { run: noLead.run, now: t1 });
  expect(openAsks(noLead.db, "overwatch").length).toBe(2);
});

test("a run-idle is not sent to the lead again: leadTick told it already", () => {
  const { db, run } = setup(lead);
  emit(db, { ticket: 1, kind: "run-idle", text: "quiet", at: t0 });
  routeEvents(db, { run, now: t1 });
  expect(openAsks(db)).toEqual([]);
});

test("eventNote is one line", () => {
  expect(eventNote({ kind: "run-waiting", ticket: 7, text: "asks\nyou" })).toBe("[run-waiting] #7 asks you");
  expect(eventNote({ kind: "budget-80", ticket: null, text: "x" })).toBe("[budget-80] x");
});
