// Review outcomes: each posted comment and verdict settles against what GitHub says later.
import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open } from "./db.ts";
import { listMemories } from "./memory.ts";
import type { Run } from "./runner.ts";
import { changedRanges, outcomesBlock, recordReview, reviewDigest, reviewMetrics, settleReviews } from "./review-outcomes.ts";
import { memoryBlock } from "./memory.ts";
import { learnerDigest } from "./learner.ts";
import { validateMetrics } from "../lib/metrics.js";

const POSTED = "2026-11-23T09:00:00Z";
const SUBMITTED = "2026-11-23T09:12:00Z";
const NOW = "2026-11-25T10:00:00Z";
const fresh = () => open(join(mkdtempSync(join(tmpdir(), "ro-")), "factory.db"));

type Gh = { view?: any; reviews?: any[]; comments?: any[]; threads?: any[]; commits?: Record<string, any[]>; path?: Record<string, any[]> };
// A gh that answers the calls review-outcomes makes, from one canned PR.
const gh = (g: Gh, calls: string[] = []): Run => (argv) => {
  const s = argv.join(" ");
  calls.push(s);
  if (s === "gh api user -q .login") return { code: 0, out: "me" };
  if (s.startsWith("gh pr view")) return { code: 0, out: JSON.stringify(g.view) };
  if (s.includes("/reviews")) return { code: 0, out: JSON.stringify([g.reviews ?? []]) };
  if (s.includes("/pulls/") && s.includes("/comments")) return { code: 0, out: JSON.stringify([g.comments ?? []]) };
  if (s.startsWith("gh api graphql")) return { code: 0, out: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: g.threads ?? [] } } } } }) };
  const c = s.match(/gh api repos\/acme\/api\/commits\/(\w+)$/);
  if (c) return { code: 0, out: JSON.stringify({ files: g.commits?.[c[1]] ?? [] }) };
  const p = s.match(/commits\?path=([^&]+)/);
  if (p) return { code: 0, out: JSON.stringify(g.path?.[decodeURIComponent(p[1])] ?? []) };
  return { code: 1, out: `unexpected: ${s}` };
};

const view = (o: any = {}) => ({ state: "OPEN", mergedAt: null, closedAt: null, author: { login: "pat" }, commits: [], files: [], ...o });
const sent = (state = "COMMENTED") => ({ id: 7, user: { login: "me" }, state, submitted_at: SUBMITTED });
const mine = (path: string, line: number, body: string, id = 100) => ({ id, pull_request_review_id: 7, path, line, body, user: { login: "me" } });

function seed(db: any, verdict = "comment") {
  recordReview(db, { agent: "reviewer", repo: "acme/api", pr: 5, verdict, tokens: 300_000, at: POSTED, comments: [
    { path: "a.ts", line: 10, text: "Guard the null here.", hunk: "@@ -8 +8 @@" },
    { path: "b.ts", line: 20, text: "Rename this variable." },
    { path: "c.ts", line: 30, text: "Add a test for the empty case." },
    { path: "d.ts", line: 40, text: "This loop is quadratic." },
  ] });
}
const outcomes = (db: any) => Object.fromEntries(listMemories(db, { kinds: ["review-comment", "verdict"], limit: 20 }).map((m) => [m.kind === "verdict" ? "verdict" : m.ref, m.outcome]));

test("nothing settles while your review is still pending", () => {
  const db = fresh();
  seed(db);
  const n = settleReviews(db, { run: gh({ view: view(), reviews: [{ ...sent(), state: "PENDING" }] }), now: NOW });
  expect(n).toBe(0);
  expect(Object.values(outcomes(db))).toEqual([null, null, null, null, null]);
});

test("a submitted review settles kept, edited and deleted, and the verdict agreed", () => {
  const db = fresh();
  seed(db);
  const run = gh({ view: view(), reviews: [sent()], comments: [mine("a.ts", 10, "Guard the null here."), mine("b.ts", 20, "Rename `x` to `count`.", 101), mine("c.ts", 30, "Add a test for the empty case.", 102)] });
  settleReviews(db, { run, now: NOW });
  expect(outcomes(db)).toEqual({ "a.ts:10": "kept", "b.ts:20": "edited", "c.ts:30": "kept", "d.ts:40": "deleted", verdict: "agreed" });
  const v = listMemories(db, { kinds: ["verdict"] })[0];
  expect(v.ref).toBe(`submitted ${SUBMITTED}`);
  expect(v.outcome_at).toBe(SUBMITTED);
});

test("a changed verdict is recorded as changed", () => {
  const db = fresh();
  seed(db, "approve");
  settleReviews(db, { run: gh({ view: view(), reviews: [sent("CHANGES_REQUESTED")] }), now: NOW });
  expect(outcomes(db).verdict).toBe("changed");
});

test("a later commit that changes the comment's lines makes it accepted; a reply or a resolved thread makes it pushed back", () => {
  const db = fresh();
  seed(db);
  const g: Gh = {
    view: view({ commits: [{ oid: "old1", committedDate: "2026-11-23T08:00:00Z" }, { oid: "fix1", committedDate: "2026-11-24T08:00:00Z" }] }),
    reviews: [sent()],
    comments: [mine("a.ts", 10, "Guard the null here."), mine("b.ts", 20, "Rename this variable.", 101), mine("c.ts", 30, "Add a test for the empty case.", 102), mine("d.ts", 40, "This loop is quadratic.", 103),
      { id: 900, in_reply_to_id: 101, user: { login: "pat" }, body: "I like x." }, { id: 901, in_reply_to_id: 102, user: { login: "other" }, body: "+1" }],
    threads: [{ isResolved: true, comments: { nodes: [{ databaseId: 103 }] } }],
    commits: { old1: [{ filename: "a.ts", patch: "@@ -10,1 +10,1 @@" }], fix1: [{ filename: "a.ts", patch: "@@ -9,3 +9,4 @@\n x" }, { filename: "c.ts", patch: "@@ -200,2 +200,2 @@" }] },
  };
  settleReviews(db, { run: gh(g), now: NOW });
  // a.ts: fixed after the review (old1 predates it); b.ts: the author replied; c.ts: a commit far from line 30 and a reply by someone else; d.ts: resolved with no change.
  expect(outcomes(db)).toMatchObject({ "a.ts:10": "accepted", "b.ts:20": "pushed-back", "c.ts:30": "kept", "d.ts:40": "pushed-back" });
});

test("a fix landing on a passed PR's files after the merge marks the verdict missed; a request for changes can't be missed", () => {
  const merged = view({ state: "MERGED", mergedAt: "2026-11-24T12:00:00Z", commits: [{ oid: "own", committedDate: "2026-11-23T08:00:00Z" }], files: [{ path: "a.ts" }] });
  const path = { "a.ts": [{ sha: "own", commit: { message: "fix: the PR's own commit" } }, { sha: "later", commit: { message: "Fix crash when the list is empty\n\nbody" } }] };
  const db = fresh();
  seed(db);
  settleReviews(db, { run: gh({ view: merged, reviews: [sent()], path }), now: NOW });
  expect(outcomes(db).verdict).toBe("missed");

  const db2 = fresh();
  seed(db2, "request-changes");
  settleReviews(db2, { run: gh({ view: merged, reviews: [sent("CHANGES_REQUESTED")], path }), now: NOW });
  expect(outcomes(db2).verdict).toBe("agreed");

  const db3 = fresh();
  seed(db3);
  settleReviews(db3, { run: gh({ view: merged, reviews: [sent()], path: { "a.ts": [{ sha: "later", commit: { message: "Add a changelog entry" } }] } }), now: NOW });
  expect(outcomes(db3).verdict).toBe("agreed");
});

test("a PR closed over 14 days ago, or rows over 30 days old, cost no more gh calls", () => {
  const db = fresh();
  seed(db);
  const calls: string[] = [];
  const old = view({ state: "MERGED", mergedAt: "2026-11-01T00:00:00Z" });
  settleReviews(db, { run: gh({ view: old, reviews: [sent()] }, calls), now: NOW });
  expect(calls.filter((c) => c.includes("/reviews"))).toEqual([]);
  expect(outcomes(db).verdict).toBeNull();
  calls.length = 0;
  expect(settleReviews(db, { run: gh({ view: view() }, calls), now: "2027-02-01T00:00:00Z" })).toBe(0);
  expect(calls).toEqual([]);
});

test("a PR gh can't read is logged and the others still settle; re-running changes nothing", () => {
  const db = fresh();
  seed(db);
  recordReview(db, { agent: "reviewer", repo: "acme/api", pr: 6, verdict: "comment", comments: [], at: POSTED });
  const good = gh({ view: view(), reviews: [sent()], comments: [mine("a.ts", 10, "Guard the null here.")] });
  const run: Run = (argv) => (argv.join(" ").includes(" 6 ") ? { code: 1, out: "boom" } : good(argv));
  const log: string[] = [];
  const first = settleReviews(db, { run, now: NOW, log: (s) => log.push(s) });
  expect(first).toBeGreaterThan(0);
  expect(log.join()).toContain("acme/api#6");
  expect(settleReviews(db, { run, now: NOW })).toBe(0);
});

test("changedRanges reads the old side of each hunk", () => {
  expect(changedRanges("@@ -12,3 +12,5 @@\n x\n@@ -40 +42,2 @@\n y")).toEqual([[12, 14], [40, 40]]);
});

test("reviewMetrics counts outcomes, verdict agreement, tokens per review and capped minutes a day", () => {
  const db = fresh();
  seed(db);
  settleReviews(db, { run: gh({ view: view(), reviews: [sent()], comments: [mine("a.ts", 10, "Guard the null here."), mine("b.ts", 20, "Rename `x`.", 101)] }), now: NOW });
  const m = reviewMetrics(db, new Date(NOW), 7);
  expect(m.comments).toEqual({ total: 4, settled: 4, kept: 1, edited: 1, deleted: 2, accepted: 0, pushed_back: 0 });
  expect(m.verdicts).toEqual({ total: 1, agreed: 1, changed: 0, missed: 0, rate: 1 });
  expect(m.cost_per_review).toEqual({ tokens: 300_000, reviews: 1 });
  expect(m.days.at(-1)).toBe("2026-11-25");
  expect(m.minutes_per_day[m.days.indexOf("2026-11-23")]).toBe(12); // 09:00 → 09:12
  expect(m.minutes_per_day.reduce((a, b) => a + b, 0)).toBe(12);
  // the shape lib/metrics.js accepts
  const r = { days: m.days, reviews: { ...m, minutes_cap: 45 } };
  const doc = { ranges: { 7: { ...r, headline: { time_to_pr_min: [0, 0], cost_per_pr_usd: [0, 0], interactions_per_pr: [0, 0], revert_rate: [0, 0] }, merged_per_day: m.days.map(() => 0) } } };
  expect(validateMetrics(doc)).toEqual([]);
});

test("the reviewer's brief carries past outcomes, and the memory block leaves review rows out", () => {
  const db = fresh();
  seed(db);
  settleReviews(db, { run: gh({ view: view(), reviews: [sent()], comments: [mine("a.ts", 10, "Guard the null here.")] }), now: NOW });
  const ask = { agent: "reviewer", repo: "acme/api", query: "null guard, quadratic loop" };
  const block = outcomesBlock(db, ask);
  expect(block).toContain("Your past outcomes");
  expect(block).toContain("- [kept] a.ts:10: Guard the null here.");
  expect(block).toContain("- [deleted] d.ts:40");
  expect(memoryBlock(db, ask)).toBe("");
  expect(outcomesBlock(db, { ...ask, agent: "someone-else" })).toBe("");
});

test("the learner's digest carries review outcomes and the comments that didn't hold up", () => {
  const db = fresh();
  seed(db);
  settleReviews(db, { run: gh({ view: view(), reviews: [sent()], comments: [mine("a.ts", 10, "Guard the null here.")] }), now: NOW });
  const d = reviewDigest(db);
  expect(d.comments).toEqual({ kept: 1, deleted: 3 });
  expect(d.verdicts).toEqual({ agreed: 1 });
  expect(d.examples.map((e) => e.text)).toContain("This loop is quadratic.");
  expect(learnerDigest(db, "/nowhere").reviews).toEqual(d);
});
