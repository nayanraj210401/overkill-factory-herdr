import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open } from "./db.ts";
import { LOCAL_IDS, newTicket, parseSource, pollQueue, spawnDenied } from "./intake.ts";
import type { Run } from "./runner.ts";

const now = "2026-11-21T10:00:00Z";
function setup(issues: Record<number, { title: string; state?: string }> = {}) {
  const db = open(join(mkdtempSync(join(tmpdir(), "intake-")), "factory.db"));
  const calls: string[][] = [];
  const run: Run = (argv) => {
    calls.push(argv);
    const i = issues[Number(argv[3])];
    return i ? { code: 0, out: JSON.stringify({ number: Number(argv[3]), title: i.title, state: i.state ?? "OPEN" }) } : { code: 1, out: "GraphQL: Could not resolve to an issue" };
  };
  const add = (text: string, repo = "acme/api", note?: string) => newTicket(db, { text, repo, blueprint: "feature", run, now, note });
  return { db, calls, add };
}

test("n reads an issue link, #412 or 412; anything else is a goal", () => {
  expect(parseSource("https://github.com/acme/api/issues/412")).toEqual({ issue: 412, repo: "acme/api" });
  expect(parseSource(" #412 ")).toEqual({ issue: 412, repo: null });
  expect(parseSource("412")).toEqual({ issue: 412, repo: null });
  expect(parseSource("Rate-limit   login\tper user")).toEqual({ goal: "Rate-limit login per user" });
  expect(parseSource("fix #412 properly")).toEqual({ goal: "fix #412 properly" });
});

test("an issue becomes a queued ticket with its number and title, read through gh", () => {
  const { db, calls, add } = setup({ 412: { title: "Rate-limit login" }, 9: { title: "Old", state: "CLOSED" } });
  expect(add("#412")).toEqual({ id: 412, title: "Rate-limit login" });
  expect(calls[0]).toEqual(["gh", "issue", "view", "412", "--repo", "acme/api", "--json", "number,title,state"]);
  expect(db.query("SELECT state, blueprint FROM ticket_lead WHERE id = 412").get()).toEqual({ state: "queued", blueprint: "feature" });
  expect(() => add("412")).toThrow("#412 is already a ticket");
  expect(() => add("#9")).toThrow("issue #9 is closed");
  expect(() => add("#77")).toThrow("gh issue view failed: GraphQL");
  expect(() => add("https://github.com/other/repo/issues/412")).toThrow("that issue is in other/repo; this factory works on acme/api");
  expect(() => add("#412", "unknown")).toThrow("this factory has no repo");
});

test("goals get local ids from 10000, clear of issue numbers", () => {
  const { add, calls } = setup();
  expect(add("Rate-limit login")).toEqual({ id: LOCAL_IDS, title: "Rate-limit login" });
  expect(add("Export API").id).toBe(LOCAL_IDS + 1);
  expect(calls).toEqual([]);
  expect(() => add("   ")).toThrow("type an issue link");
});

test("a note is saved with the ticket and journalled as the owner's words", () => {
  const { db, add } = setup();
  add("Rate-limit login", "acme/api", "Use a token bucket, and never ask me about storage");
  const t = db.query("SELECT notes FROM tickets WHERE id = ?").get(LOCAL_IDS) as { notes: string | null };
  expect(t.notes).toBe("Use a token bucket, and never ask me about storage");
  const journal = db.query("SELECT kind, text FROM ticket_events WHERE ticket = ? ORDER BY id").all(LOCAL_IDS) as { kind: string; text: string }[];
  expect(journal.some((e) => e.kind === "note" && e.text.includes("token bucket"))).toBe(true);
  // A blank note is no note: the column stays null and nothing is journalled.
  add("Export API", "acme/api", "   ");
  expect((db.query("SELECT notes FROM tickets WHERE id = ?").get(LOCAL_IDS + 1) as { notes: string | null }).notes).toBe(null);
  expect(db.query("SELECT count(*) AS n FROM ticket_events WHERE ticket = ?").get(LOCAL_IDS + 1)).toEqual({ n: 1 });
});

test("the queue adds this repo's Ready issues assigned to you as grooming tickets, once", () => {
  const db = open(join(mkdtempSync(join(tmpdir(), "intake-")), "factory.db"));
  const calls: string[][] = [];
  const item = (number: number, status: string, assignees: string[], repository = "acme/api", type = "Issue") =>
    ({ status, assignees, content: { type, number, title: `Issue ${number}`, repository } });
  const run: Run = (argv) => {
    calls.push(argv);
    if (argv[1] === "api") return { code: 0, out: "pat\n" };
    if (argv[2] === "list") return { code: 0, out: JSON.stringify({ projects: [{ number: 3, title: "Engineering" }] }) };
    return { code: 0, out: JSON.stringify({ items: [
      item(412, "Ready", ["pat"]), item(413, "Todo", ["pat"]), item(414, "Ready", ["sam"]),
      item(415, "Ready", ["Pat"], "other/repo"), item(416, "ready", ["Pat", "sam"]), item(417, "Ready", ["pat"], "acme/api", "PullRequest"),
    ] }) };
  };
  const queue = { github_project: "acme/Engineering", column: "Ready", assignee: "me" };
  expect(pollQueue(db, { queue, repo: "acme/api", run, now })).toEqual([412, 416]);
  expect(calls.map((c) => c.slice(0, 4))).toEqual([["gh", "project", "list", "--owner"], ["gh", "api", "user", "-q"], ["gh", "project", "item-list", "3"]]);
  expect(db.query("SELECT id, state, title FROM ticket_lead ORDER BY id").all()).toEqual([
    { id: 412, state: "grooming", title: "Issue 412" }, { id: 416, state: "grooming", title: "Issue 416" },
  ]);
  calls.length = 0;
  expect(pollQueue(db, { queue, repo: "acme/api", run, now })).toEqual([]); // known already; names are cached
  expect(calls.map((c) => c[2])).toEqual(["item-list"]);
  expect(pollQueue(db, { queue: undefined, repo: "acme/api", run, now })).toEqual([]);
  expect(() => pollQueue(db, { queue: { github_project: "Engineering" }, repo: "acme/api", run, now })).toThrow("isn't owner/<number or title>");
});

test("a new ticket waits in grooming for the triage agent; one started right away is queued for its start", () => {
  const db = open(join(mkdtempSync(join(tmpdir(), "factory-")), "factory.db"));
  const run: Run = () => ({ code: 0, out: "" });
  const now = "2026-11-21T10:00:00Z";
  newTicket(db, { text: "Add slugify", repo: "acme/api", blueprint: "feature", run, now, groom: true });
  newTicket(db, { text: "Fix the build", repo: "acme/api", blueprint: "feature", run, now });
  expect(db.query("SELECT title, state FROM tickets ORDER BY id").all()).toEqual([{ title: "Add slugify", state: "grooming" }, { title: "Fix the build", state: "queued" }]);
});

test("a ticket spawned from a stage links to its parent, reads the stage from the db, and journals both", () => {
  const { db, add } = setup();
  const parent = add("Parent goal");
  db.query("UPDATE tickets SET state = 'running', stage = 'verify' WHERE id = ?").run(parent.id);
  const from = (over = {}) => ({ ticket: parent.id, reason: "found a flaky test", cap: 2, denied: () => null, ...over });
  const child = newTicket(db, { text: "Fix flaky test", repo: "acme/api", blueprint: "feature", run: () => ({ code: 1, out: "" }), now, groom: true, from: from() });
  expect(db.query("SELECT origin_ticket, origin_stage, origin_reason, parent, state FROM tickets WHERE id = ?").get(child.id)).toEqual({ origin_ticket: parent.id, origin_stage: "verify", origin_reason: "found a flaky test", parent: null, state: "grooming" });
  expect(db.query("SELECT stage FROM tickets WHERE id = ?").get(parent.id)).toEqual({ stage: "verify" });
  expect(db.query("SELECT COUNT(*) AS n FROM ticket_events WHERE ticket = ? AND text LIKE ?").get(parent.id, `spawned #${child.id} from verify%`)).toEqual({ n: 1 });
  const again = (over = {}) => newTicket(db, { text: "More", repo: "acme/api", blueprint: "feature", run: () => ({ code: 1, out: "" }), now, from: from(over) });
  expect(() => again({ reason: " " })).toThrow("needs --reason");
  expect(() => again({ ticket: 4 })).toThrow("no ticket 4");
  expect(() => again({ denied: (st: string) => `${st} denied` })).toThrow("verify denied");
  again(); // the second of two
  expect(() => again()).toThrow("has spawned 2 tickets already (the limit is 2)");
  db.query("UPDATE tickets SET state = 'merged' WHERE id = ?").run(parent.id);
  expect(() => again({ cap: 9 })).toThrow("is merged");
});

test("spawn: deny on a stage or its blueprint refuses; a stage's own allow wins over the blueprint's deny", () => {
  const b = { name: "quick", spawn: "deny" as const, stages: { build: { spawn: "allow" as const }, pr: {}, merge: { spawn: "deny" as const } } };
  expect(spawnDenied(b, "build")).toBeNull();
  expect(spawnDenied(b, "pr")).toContain("pr stage can't spawn");
  expect(spawnDenied({ name: "q", stages: { merge: { spawn: "deny" }, build: {} } }, "build")).toBeNull();
  expect(spawnDenied({ name: "q", stages: { merge: { spawn: "deny" } } }, "merge")).toContain("merge");
});
