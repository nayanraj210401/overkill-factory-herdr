import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open } from "./db.ts";
import { emit } from "./events.ts";
import { findLine, findTickets, followEvents, parseDuration, parseKinds, parseSince, waitForEvent } from "./query.ts";
import { listEvents } from "./events.ts";

const now = "2026-11-30T12:00:00Z", old = "2026-11-30T10:00:00Z", recent = "2026-11-30T11:55:00Z";

function setup() {
  const db = open(join(mkdtempSync(join(tmpdir(), "query-")), "factory.db"));
  const t = (id: number, state: string, extra = "") => db.query(`INSERT INTO tickets (id, title, state, stage, updated_at ${extra ? ", needs_kind, needs_text" : ""}) VALUES (?, ?, ?, 'build', ? ${extra ? ", 'question', ?" : ""})`).run(...[id, `T${id}`, state, old, ...(extra ? [extra] : [])] as any[]);
  t(1, "running"); t(2, "running"); t(3, "merged"); t(4, "queued"); t(5, "running", "which db?");
  const sess = (ticket: number, terminal: string) => db.query("INSERT INTO sessions (ticket, stage, agent, terminal, argv, started_at) VALUES (?, 'build', 'builder', ?, '[]', ?)").run(ticket, terminal, old);
  sess(1, "t1"); sess(2, "gone");
  emit(db, { ticket: 2, kind: "run-ended", text: "ended", at: old });
  emit(db, { ticket: 5, kind: "run-waiting", text: "waits", at: recent });
  return { db };
}
const terms = new Map([["t1", {}]]);
const ids = (r: { id: number }[]) => r.map((x) => x.id);

test("find: all, state, needs, json shape", () => {
  const { db } = setup();
  const all = findTickets(db, { factory: "f", now, terms });
  expect(ids(all)).toEqual([1, 2, 3, 4, 5]);
  expect(all[0]).toEqual({ factory: "f", id: 1, title: "T1", state: "running", stage: "build", needs_kind: null, needs_text: null, live_runs: 1, live_known: true, last_event_at: null, last_outcome: null });
  expect(all[1].live_runs).toBe(0);
  expect(ids(findTickets(db, { factory: "f", now, terms, state: "merged" }))).toEqual([3]);
  const needs = findTickets(db, { factory: "f", now, terms, needs: true });
  expect(ids(needs)).toEqual([5]);
  expect(findLine(needs[0])).toContain("needs=question: which db?");
});

test("find --stuck: active, no live run, quiet; Herdr unreadable falls back to session rows", () => {
  const { db } = setup();
  // 1 is live; 2 has no live run and an old event; 5 is quiet-free (recent event); 3/4 are not active
  expect(ids(findTickets(db, { factory: "f", now, terms, stuck: true }))).toEqual([2]);
  expect(ids(findTickets(db, { factory: "f", now, terms, stuck: true, stuckMinutes: 3 }))).toEqual([2, 5]);
  const blind = findTickets(db, { factory: "f", now, terms: null });
  expect(blind.map((f) => f.live_runs)).toEqual([1, 1, 0, 0, 0]);
  expect(blind[0].live_known).toBe(false);
});

test("durations and since", () => {
  expect(parseDuration("90s")).toBe(90_000);
  expect(parseDuration("2h")).toBe(7_200_000);
  expect(() => parseDuration("soon")).toThrow();
  expect(parseSince("7", now)).toEqual({ sinceId: 7 });
  expect(parseSince("30m", now)).toEqual({ sinceAt: "2026-11-30T11:30:00.000Z" });
  expect(parseSince(old, now)).toEqual({ sinceAt: old });
  expect(() => parseKinds("run-ended,nope")).toThrow(/nope/);
});

test("events: since id, duration and kind", () => {
  const { db } = setup();
  expect(listEvents(db, parseSince("1", now)).map((e) => e.kind)).toEqual(["run-waiting"]);
  expect(listEvents(db, parseSince("30m", now)).map((e) => e.kind)).toEqual(["run-waiting"]);
  expect(listEvents(db, { kinds: parseKinds("run-ended") }).length).toBe(1);
});

test("wait: returns on a new event, ignores older ones, times out", async () => {
  const { db } = setup();
  let polls = 0;
  const sleep = async () => { if (++polls === 2) emit(db, { ticket: 2, kind: "run-ended", text: "again", at: now }); };
  const e = await waitForEvent(db, { ticket: 2, kinds: ["run-ended"], timeoutMs: 10_000, sleep });
  expect(e?.text).toBe("again"); // not the earlier "ended"
  expect(polls).toBe(2);
  let clock = 0;
  const none = await waitForEvent(db, { ticket: 1, kinds: ["pr-merged"], timeoutMs: 5000, pollMs: 2000, now: () => clock, sleep: async (ms) => { clock += ms; } });
  expect(none).toBeNull();
  expect(clock).toBe(5000);
});

test("follow: prints existing then new, until stopped", async () => {
  const { db } = setup();
  const seen: string[] = []; let n = 0;
  await followEvents(db, { print: (e) => seen.push(e.text), stop: () => n > 2, sleep: async () => { if (++n === 1) emit(db, { ticket: 1, kind: "pr-linked", text: "pr", at: now }); } });
  expect(seen).toEqual(["ended", "waits", "pr"]);
});
