import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, setRepo } from "./db.ts";
import { buildMetrics } from "./metrics.ts";
import { recordMetrics, unionMs } from "./records.ts";
import { validateMetrics } from "../lib/metrics.js";

const NOW = new Date("2026-12-04T12:00:00Z");
const FROM = new Date("2026-11-27T12:00:00Z");
const at = (min: number) => new Date(NOW.getTime() - min * 60000).toISOString(); // minutes before NOW
const db0 = () => {
  const db = open(join(mkdtempSync(join(tmpdir(), "records-")), "factory.db"));
  setRepo(db, { slug: "acme/api", path: "/tmp", lead: true });
  return db;
};
const ticket = (db: ReturnType<typeof open>, id: number, state = "running", updated = at(0)) =>
  db.query("INSERT INTO tickets (id, title, state, updated_at) VALUES (?, ?, ?, ?)").run(id, `t${id}`, state, updated);
const session = (db: ReturnType<typeof open>, t: number, stage: string, from: number, to: number | null, agent: string | null = null) =>
  Number(db.query("INSERT INTO sessions (ticket, stage, agent, argv, started_at, ended_at) VALUES (?, ?, ?, '[]', ?, ?)").run(t, stage, agent, at(from), to == null ? null : at(to)).lastInsertRowid);
let n = 0;
const usage = (db: ReturnType<typeof open>, t: number, session: number | null, usd: number, min = 10) =>
  db.query("INSERT INTO usage (message_id, ticket, session, at, model, input, cache_write_5m, cache_write_1h, cache_read, output, usd) VALUES (?, ?, ?, ?, 'm', 1, 0, 0, 0, 1, ?)").run(`m${n++}`, t, session, at(min), usd);
const decide = (db: ReturnType<typeof open>, t: number, who: string, what: string, min: number) =>
  db.query("INSERT INTO decisions (ticket, who, what, at) VALUES (?, ?, ?, ?)").run(t, who, what, at(min));
const rec = (db: ReturnType<typeof open>) => recordMetrics(db, FROM, NOW);

test("cost per step sums usage by session stage; per PR divides a ticket's cost by its linked PRs", () => {
  const db = db0();
  ticket(db, 1); ticket(db, 2);
  const b = session(db, 1, "build", 100, 90), v = session(db, 1, "verify", 80, 70);
  usage(db, 1, b, 1.5); usage(db, 1, b, 0.5); usage(db, 1, v, 1); usage(db, 2, null, 4);
  db.query("INSERT INTO ticket_links (ticket, kind, target, by, at) VALUES (1, 'pr', 'acme/api#7', 'branch', ?), (1, 'pr', 'acme/web#8', 'branch', ?)").run(at(60), at(60));
  const c = rec(db).cost;
  expect(c.per_step).toEqual([{ name: "other", usd: 4 }, { name: "build", usd: 2 }, { name: "verify", usd: 1 }]);
  expect(c.per_ticket.find((t) => t.ticket === 1)).toEqual({ ticket: 1, usd: 3, prs: 2 });
  expect(c.per_pr_usd).toBe(1.5); // ticket 1: 3 / 2 PRs; ticket 2 has no PR
  expect(c.total_usd).toBe(7);
});

test("attention counts only your actions per merged ticket", () => {
  const db = db0();
  ticket(db, 1, "merged", at(5)); ticket(db, 2);
  decide(db, 1, "you", "set the budget", 50); decide(db, 2, "you", "sent PR back", 40);
  decide(db, 1, "daemon", "opened PR #1", 45); decide(db, 1, "lead", "waited", 44);
  db.query("INSERT INTO asks (from_agent, to_agent, text, about, at) VALUES ('you', 'lead', 'hi', 1, ?), ('daemon', 'lead', 'x', 1, ?)").run(at(30), at(30));
  const a = rec(db).attention;
  expect(a).toMatchObject({ merged: 1, decisions: 2, messages: 1, actions: 3, per_merged: 3 });
});

test("first CI result green share; later reds don't change it", () => {
  const db = db0();
  ticket(db, 1);
  const ci = (pr: number, name: string, conclusion: string, min: number) =>
    db.query("INSERT INTO ci_checks (ticket, repo, pr, name, conclusion, at) VALUES (1, 'acme/api', ?, ?, ?, ?)").run(pr, name, conclusion, at(min));
  ci(1, "a", "running", 90); ci(1, "a", "pass", 80); ci(1, "a", "fail", 20);   // PR 1: first finished poll green
  ci(2, "a", "pass", 70); ci(2, "b", "fail", 70);                              // PR 2: red first
  const q = rec(db).quality;
  expect(q.first_ci_green).toBe(0.5);
  expect(q.first_ci_prs).toBe(2);
});

test("babysit runs and conflicts (both event kinds) per active ticket; comments per PR", () => {
  const db = db0();
  ticket(db, 1);
  session(db, 1, "build", 200, 190); session(db, 1, "babysit", 100, 90); session(db, 1, "review", 80, 70, "babysitter");
  const ev = (kind: string, min: number) => db.query("INSERT INTO ticket_events (ticket, kind, text, at) VALUES (1, ?, 'x', ?)").run(kind, at(min));
  ev("pr-conflict", 60); ev("conflict", 50); ev("pr-comments", 40);
  db.query("INSERT INTO comments (ticket, n, pr, gh_id, thread, author, body, at) VALUES (1, 1, 7, 'g1', 't', 'bob', 'b', ?), (1, 2, 7, 'g2', 't', 'bob', 'b', ?)").run(at(30), at(29));
  const q = rec(db).quality;
  expect(q).toMatchObject({ babysit_runs: 2, babysit_per_ticket: 2, conflicts: 2, conflicts_per_ticket: 2, comments: 2, prs: 1, comments_per_pr: 2 });
});

test("stuck time: a 30-minute gap between runs with no action is 30; your action covers it", () => {
  const db = db0();
  ticket(db, 1); ticket(db, 2);
  for (const t of [1, 2]) { session(db, t, "build", 100, 70); session(db, t, "verify", 40, 0); }
  decide(db, 2, "you", "nudged", 70);
  const s = rec(db).stuck;
  expect(s.per_ticket).toEqual([{ ticket: 1, title: "t1", minutes: 30 }]);
  expect(s.total_min).toBe(30);
  expect(s.tickets).toBe(2);
});

test("unionMs merges overlapping intervals", () => {
  expect(unionMs([[0, 10], [5, 20], [30, 40]])).toBe(30);
  expect(unionMs([])).toBe(0);
});

test("buildMetrics keeps its old keys and adds records, and the document validates", () => {
  const db = db0();
  ticket(db, 1);
  const doc = buildMetrics(db, NOW) as any;
  expect(Object.keys(doc).sort()).toEqual(["agreement", "generated_at", "ranges"]);
  for (const k of ["headline", "prs_opened", "prs_merged", "cycle", "merged_per_day", "opened_per_day", "days", "usd_per_day", "usd_by_stage", "usd_by_model", "quality", "recent_prs", "reviews", "target", "ci_pass_rate_per_day"])
    expect(doc.ranges["7"]).toHaveProperty(k);
  expect(doc.ranges["7"].records).toHaveProperty("stuck");
  expect(doc.ranges["30"].records.cost.total_usd).toBe(0);
  expect(validateMetrics(doc)).toEqual([]);
});
