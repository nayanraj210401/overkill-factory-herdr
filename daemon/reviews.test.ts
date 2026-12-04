// Reviews (reviews.ts): the intake poll queues teammates' PRs waiting on you, scores
// their risk, and reviews.json is built from the open queue and checked against the
// lib/reviews.js contract before it is written. `factory review approve` approves on
// GitHub, stamps the queue, and the PR leaves the doc.
import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIGRATIONS, open, setRepo } from "./db.ts";
import { sh, type Run } from "./runner.ts";
import { buildStatus } from "./status.ts";
import { validateStatus } from "../lib/status.js";
import { validateReviews } from "../lib/reviews.js";
import { approvePr, buildReviews, estimateReview, mayStart, pollReviews, prBudget, refreshTeams, reviewGate, reviewQueueCount, scorePr, writeReviews } from "./reviews.ts";
import { remember } from "./memory.ts";
import { setMeta } from "./db.ts";

const T0 = "2026-11-25T10:00:00Z", T1 = "2026-11-25T10:10:00Z";
const ME = "you";

// One open PR as `gh pr list --json` reports it.
const pr = (o: { number: number; author?: string; title?: string; additions?: number; deletions?: number;
  draft?: boolean; requested?: boolean; team?: string; body?: string; files?: string[]; rollup?: any[] }) => ({
  number: o.number, title: o.title ?? `PR ${o.number}`, author: { login: o.author ?? "sam" },
  url: `https://github.com/acme/api/pull/${o.number}`, additions: o.additions ?? 50, deletions: o.deletions ?? 10,
  isDraft: o.draft ?? false, state: "OPEN",
  body: o.body, reviewRequests: o.requested ? [{ login: ME }] : o.team ? [{ __typename: "Team", slug: o.team, name: o.team }] : [], files: (o.files ?? []).map((path) => ({ path })),
  statusCheckRollup: o.rollup ?? [],
});

// A gh that answers from a per-test list: your login, the open PRs, and every PR's
// pending review (the list's rollup carries checks, not reviews, so the poll reads each).
function ghOf(list: any[], pending: number[] = [], extra: { teams?: Record<string, string[]>; merged?: any[] } = {}) {
  const calls: string[][] = [];
  const run: Run = (argv) => {
    calls.push(argv);
    if (argv[0] === "gh" && argv[1] === "api" && argv[2].startsWith("user/teams"))
      return { code: 0, out: JSON.stringify(Object.keys(extra.teams ?? {}).map((t) => ({ slug: t, organization: { login: "acme" } }))) };
    const members = argv[2].match(/^orgs\/acme\/teams\/([^/]+)\/members/);
    if (argv[0] === "gh" && argv[1] === "api" && members) return { code: 0, out: JSON.stringify((extra.teams?.[members[1]] ?? []).map((login) => ({ login }))) };
    if (argv[0] === "gh" && argv[1] === "api") return { code: 0, out: ME };
    if (argv[0] === "gh" && argv[2] === "list" && argv.includes("merged")) return { code: 0, out: JSON.stringify(extra.merged ?? []) };
    if (argv[0] === "gh" && argv[2] === "list") return { code: 0, out: JSON.stringify(list) };
    if (argv[0] === "gh" && argv[2] === "view") {
      const n = Number(argv[3]);
      return { code: 0, out: JSON.stringify({ reviews: pending.includes(n) ? [{ author: { login: ME }, state: "PENDING" }] : [] }) };
    }
    return sh(argv);
  };
  return { run, calls };
}

function setup(factoryYaml = "name: t\n") {
  process.env.FACTORY_HOME = mkdtempSync(join(tmpdir(), "home-"));
  const repo = mkdtempSync(join(tmpdir(), "repo-"));
  mkdirSync(join(repo, ".factory"), { recursive: true });
  writeFileSync(join(repo, ".factory/factory.yaml"), factoryYaml);
  const dir = mkdtempSync(join(tmpdir(), "factory-"));
  const db = open(join(dir, "factory.db"));
  setRepo(db, { slug: "acme/api", path: repo, lead: true });
  return { db, dir, repo };
}

const rows = (db: any, slug = "acme/api") =>
  (db.query("SELECT * FROM review_queue WHERE repo = ? ORDER BY number").all(slug) as any[]);
const row = (db: any, n: number) => rows(db).find((r) => r.number === n)!;

test("the migration makes review_queue, with its open-rows index", () => {
  const s = setup();
  const names = (s.db.query("SELECT name FROM sqlite_master WHERE type IN ('table', 'index') AND name LIKE 'review_queue%'").all() as { name: string }[]).map((n) => n.name);
  expect(names).toContain("review_queue");
  expect(names).toContain("review_queue_open");
  expect(MIGRATIONS.length).toBeGreaterThan(39); // append-only: never renumbered
});

test("the risk score: size by band, +25 when a check fails, +30 on a never_low_risk path; low_risk needs under 30, clean checks and clean paths", () => {
  expect(scorePr({ additions: 100, deletions: 50, files: [], failing: 0, globs: [] })).toMatchObject({ score: 20, low_risk: true, reasons: [] });
  expect(scorePr({ additions: 199, deletions: 0, files: [], failing: 0, globs: [] })).toMatchObject({ score: 20, low_risk: true });
  expect(scorePr({ additions: 200, deletions: 0, files: [], failing: 0, globs: [] })).toMatchObject({ score: 40, low_risk: false });
  expect(scorePr({ additions: 350, deletions: 250, files: [], failing: 0, globs: [] }).score).toBe(40);
  expect(scorePr({ additions: 700, deletions: 90, files: [], failing: 0, globs: [] }).score).toBe(40);
  expect(scorePr({ additions: 800, deletions: 0, files: [], failing: 0, globs: [] })).toMatchObject({ score: 60, low_risk: false });
  // a failing check alone lands under 60 but never in the fast lane, even with a small diff
  expect(scorePr({ additions: 50, deletions: 0, files: [], failing: 1, globs: [] })).toMatchObject({ score: 45, low_risk: false, reasons: ["a check is failing"] });
  // a sensitive path does the same; ** crosses directories like a lesson's area
  expect(scorePr({ additions: 50, deletions: 0, files: ["src/auth/login.ts"], failing: 0, globs: ["src/auth/**"] }))
    .toMatchObject({ score: 50, low_risk: false, reasons: ["touches a never_low_risk path"] });
});

test("the intake queues what asks for your review, skips drafts and your own PRs, and keeps requested_at from the first sight", () => {
  const s = setup();
  const { run } = ghOf([
    pr({ number: 88, requested: true, rollup: [{ name: "tests", conclusion: "SUCCESS", description: "128 of 128" }] }),
    pr({ number: 91, requested: true, draft: true }), // drafts never queue
    pr({ number: 93, author: ME, requested: true }), // your own PR never queues
    pr({ number: 95, requested: false }), // nobody asked: out, by default
    pr({ number: 90, requested: true }), // gone after the first poll: its row goes with it
  ]);
  expect(pollReviews(s.db, { repos: [{ slug: "acme/api", path: s.repo }], run, now: T0 })).toBe(2);
  const kept = rows(s.db);
  expect(kept.map((r) => r.number)).toEqual([88, 90]);
  expect(kept.every((r) => r.requested_at === T0)).toBe(true);
  expect(row(s.db, 88)).toMatchObject({ title: "PR 88", author: "sam", url: "https://github.com/acme/api/pull/88",
    additions: 50, deletions: 10, low_risk: 1, pending_review: 0 });
  expect(JSON.parse(row(s.db, 88).checks)).toEqual([{ name: "tests", status: "pass", detail: "128 of 128" }]);
});

test("a re-poll upserts: the score follows the PR, requested_at stays, and a vanished PR's row is deleted", () => {
  const s = setup();
  const first = ghOf([pr({ number: 88, requested: true }), pr({ number: 90, requested: true })]);
  pollReviews(s.db, { repos: [{ slug: "acme/api", path: s.repo }], run: first.run, now: T0 });
  // 88 grew (and a check failed), 90 vanished, and 95 asks for your review now.
  const second = ghOf([
    pr({ number: 88, requested: true, additions: 400, rollup: [{ name: "tests", conclusion: "FAILURE" }] }),
    pr({ number: 95, requested: true }),
  ]);
  pollReviews(s.db, { repos: [{ slug: "acme/api", path: s.repo }], run: second.run, now: T1 });
  const kept = rows(s.db);
  expect(kept.map((r) => r.number)).toEqual([88, 95]);
  expect(row(s.db, 88)).toMatchObject({ requested_at: T0, updated_at: T1, risk: 65, low_risk: 0 }); // 40 + 25
  expect(row(s.db, 95)).toMatchObject({ requested_at: T1, low_risk: 1 });
});

test("review.queue: [teammates] adds the repo's other open PRs; a pending review of yours and a sensitive path read through", () => {
  const s = setup('name: t\nreview: { queue: [teammates], never_low_risk: ["src/auth/**"] }\n');
  const { run, calls } = ghOf([
    pr({ number: 88, requested: true, files: ["src/auth/login.ts"], rollup: [{ name: "tests", conclusion: "SUCCESS" }] }),
    pr({ number: 91, draft: true }), // still skipped under teammates
    pr({ number: 93, author: ME }), // your own is still skipped
    pr({ number: 95 }), // nobody asked, teammates: queued
  ], [88]);
  expect(pollReviews(s.db, { repos: [{ slug: "acme/api", path: s.repo }], run, now: T0 })).toBe(2);
  expect(row(s.db, 95)).toMatchObject({ low_risk: 1 }); // 60 lines, clean checks, clean paths
  expect(row(s.db, 88)).toMatchObject({ low_risk: 0, pending_review: 1 }); // 20 + 30 sensitive
  // one list call, one reviews call per queued PR
  expect(calls.filter((a) => a[2] === "view").map((a) => a[3])).toEqual(["88", "95"]);
});

test("the built doc holds the contract: validateReviews passes, the gate comes from factory.yaml, and approved rows are out", () => {
  const s = setup('name: t\nreview: { gate: auto }\n');
  pollReviews(s.db, { repos: [{ slug: "acme/api", path: s.repo }], now: T0, run: ghOf([
    pr({ number: 88, requested: true }), pr({ number: 90, requested: true }),
  ]).run });
  const doc = buildReviews(s.db);
  expect(validateReviews(doc)).toEqual([]);
  expect(doc).toMatchObject({ version: 1, source: "daemon", low_risk: { gate: "auto" } });
  expect(doc.prs.map((p) => `${p.repo}#${p.number}`).sort()).toEqual(["acme/api#88", "acme/api#90"]);
  expect(doc.prs.every((p) => p.summary === null && p.evidence === "none" && p.findings.length === 0)).toBe(true);
  expect(doc.prs.every((p) => p.ticket === null)).toBe(true); // not started
  s.db.query("INSERT INTO tickets (id, title, blueprint, updated_at) VALUES (10080, 'r', 'peer-review', ?)").run(T0);
  s.db.query("UPDATE review_queue SET ticket = 10080 WHERE number = 88").run();
  const started = buildReviews(s.db);
  expect(validateReviews(started)).toEqual([]);
  expect(started.prs.find((p) => p.number === 88)!.ticket).toBe(10080);
  // approved: stamped, then out of the doc and the count
  s.db.query("UPDATE review_queue SET approved_at = ? WHERE number = 90").run(T1);
  expect(buildReviews(s.db).prs.map((p) => p.number)).toEqual([88]);
  expect(reviewQueueCount(s.db)).toBe(1);
});

test("the gate is human unless the factory.yaml says auto; a missing factory.yaml reads human", () => {
  expect(reviewGate(setup().db)).toBe("human");
  expect(reviewGate(setup("name: t\nreview: { gate: auto }\n").db)).toBe("auto");
});

test("writeReviews writes reviews.json atomically, and only what holds the contract", () => {
  const s = setup();
  pollReviews(s.db, { repos: [{ slug: "acme/api", path: s.repo }], now: T0, run: ghOf([pr({ number: 88, requested: true })]).run });
  writeReviews(s.db, s.dir);
  const doc = JSON.parse(readFileSync(join(s.dir, "reviews.json"), "utf8"));
  expect(validateReviews(doc)).toEqual([]);
  // writing again changes nothing the page would notice
  writeReviews(s.db, s.dir, new Date(Date.parse(T0) + 60_000));
  expect(JSON.parse(readFileSync(join(s.dir, "reviews.json"), "utf8"))).toEqual(doc);
  // a queue row with a broken url can't land in the file
  s.db.query("UPDATE review_queue SET url = 'nope' WHERE number = 88").run();
  expect(() => writeReviews(s.db, s.dir)).toThrow(/break the contract/);
});

test("approve runs gh pr review --approve, stamps the queue, and refuses a PR that isn't queued", () => {
  const s = setup();
  pollReviews(s.db, { repos: [{ slug: "acme/api", path: s.repo }], now: T0, run: ghOf([pr({ number: 88, requested: true })]).run });
  const calls: string[][] = [];
  const run: Run = (argv) => (calls.push(argv), { code: 0, out: "" });
  approvePr(s.db, { slug: "acme/api", number: 88, run, now: T1, commit: (fn) => s.db.transaction(fn)() });
  expect(calls[0]).toEqual(["gh", "pr", "review", "88", "--approve", "--repo", "acme/api", "--body", "approved from the factory's review queue"]);
  expect(row(s.db, 88).approved_at).toBe(T1);
  expect(reviewQueueCount(s.db)).toBe(0);
  // already approved, or never queued: refused
  expect(() => approvePr(s.db, { slug: "acme/api", number: 88, run, now: T1, commit: (fn) => s.db.transaction(fn)() })).toThrow(/already approved/);
  expect(() => approvePr(s.db, { slug: "acme/api", number: 91, run, now: T1, commit: (fn) => s.db.transaction(fn)() })).toThrow(/not in the review queue/);
  // a gh that fails doesn't stamp anything
  const bad: Run = () => ({ code: 1, out: "gh: not signed in" });
  pollReviews(s.db, { repos: [{ slug: "acme/api", path: s.repo }], now: T0, run: ghOf([pr({ number: 95, requested: true })]).run });
  expect(() => approvePr(s.db, { slug: "acme/api", number: 95, run: bad, now: T1, commit: (fn) => s.db.transaction(fn)() })).toThrow(/gh pr review failed/);
  expect(row(s.db, 95).approved_at).toBeNull();
});

test("status.json's to_review is the open queue, and status still holds its contract", () => {
  const s = setup();
  expect(buildStatus(s.db).to_review).toBe(0);
  pollReviews(s.db, { repos: [{ slug: "acme/api", path: s.repo }], now: T0, run: ghOf([pr({ number: 88, requested: true }), pr({ number: 90, requested: true })]).run });
  const status = buildStatus(s.db);
  expect(status.to_review).toBe(2);
  expect(validateStatus(status)).toEqual([]);
});

test("the reviewer's file fills a PR's verdict and findings in reviews.json; a broken one leaves it as queued", () => {
  const s = setup();
  pollReviews(s.db, { repos: [{ slug: "acme/api", path: s.repo }], now: T0, run: ghOf([pr({ number: 88, requested: true }), pr({ number: 90, requested: true })]).run });
  mkdirSync(join(s.dir, "reviews"));
  writeFileSync(join(s.dir, "reviews", "acme-api-88.json"), JSON.stringify({ verdict: "request-changes", summary: "Double charge.", evidence: "failed",
    findings: [{ severity: "blocker", text: "no idempotency key", file: "retry.ts", line: 42, evidence: "not reproduced", vote: "kept" }] }));
  writeFileSync(join(s.dir, "reviews", "acme-api-90.json"), "{ nope");
  const doc = writeReviews(s.db, s.dir);
  const by = (n: number) => doc.prs.find((p: any) => p.number === n) as any;
  expect(by(88)).toMatchObject({ verdict: "request-changes", summary: "Double charge.", evidence: "failed", findings: [{ kind: "must-fix", severity: "blocker", vote: "kept" }] });
  expect(by(90)).toMatchObject({ summary: null, findings: [] });
});

const polled = (s: any, run: Run, now = T0) => pollReviews(s.db, { repos: [{ slug: "acme/api", path: s.repo }], run, now });

test("risk adds 10 for a body with no evidence and 15 for an author new to the area; either keeps a PR out of the fast lane", () => {
  expect(scorePr({ additions: 10, deletions: 0, files: [], failing: 0, globs: [], noEvidence: true }))
    .toMatchObject({ score: 30, low_risk: false, reasons: ["no evidence in the PR body"] });
  expect(scorePr({ additions: 10, deletions: 0, files: [], failing: 0, globs: [], newToArea: true }))
    .toMatchObject({ score: 35, low_risk: false, reasons: ["author new to the area"] });
});

test("the poll reads evidence from the PR body and new-to-area from the author's merged PRs; no merged history says nothing", () => {
  const s = setup();
  const merged = [{ author: { login: "sam" }, files: [{ path: "src/api/a.ts" }] }];
  const list = [
    pr({ number: 1, requested: true, body: "## Evidence\nPASS tests", files: ["src/api/x.ts"] }), // sam knows src/api
    pr({ number: 2, requested: true, body: "fixes a thing", files: ["src/api/x.ts"] }), // no evidence
    pr({ number: 3, requested: true, body: "## Test plan\nran it", files: ["src/pay/x.ts"] }), // sam never touched src/pay
  ];
  polled(s, ghOf(list, [], { merged }).run);
  expect(JSON.parse(row(s.db, 1).reasons)).toEqual([]);
  expect(JSON.parse(row(s.db, 2).reasons)).toEqual(["no evidence in the PR body"]);
  expect(JSON.parse(row(s.db, 3).reasons)).toEqual(["author new to the area"]);
  const t2 = setup();
  polled(t2, ghOf(list, [], { merged: [] }).run); // no history: nobody is "new"
  expect(JSON.parse(row(t2.db, 3).reasons)).toEqual([]);
});

test("teams: read once a day, a request for your team queues, teammates means your teams' members", () => {
  const s = setup('name: t\nreview: { queue: [teammates] }\n');
  const g = ghOf([
    pr({ number: 1, author: "stranger", team: "acme/backend" }), // not a member, but asks your team (org/team, as gh writes it)
    pr({ number: 2, author: "priya" }), // a member of your team
    pr({ number: 3, author: "stranger" }), // not on your teams: out
    pr({ number: 4, author: "stranger", team: "acme/design" }), // asks a team that isn't yours: out
    pr({ number: 5, author: "stranger", team: "other/backend" }), // another org's team of the same name: out
  ], [], { teams: { backend: ["sam", "priya", ME] } });
  expect(polled(s, g.run)).toBe(2);
  expect(rows(s.db).map((r) => r.number)).toEqual([1, 2]);
  const teamCalls = () => g.calls.filter((a) => a[2].startsWith("user/teams")).length;
  expect(teamCalls()).toBe(1);
  polled(s, g.run, "2026-11-25T20:00:00Z"); // same day: the cache stands
  expect(teamCalls()).toBe(1);
  polled(s, g.run, "2026-11-26T10:00:01Z"); // a day on: read again
  expect(teamCalls()).toBe(2);
});

test("a failing teams read keeps the cached teams and tries again next poll; with no teams known teammates is every other PR", () => {
  const s = setup('name: t\nreview: { queue: [teammates] }\n');
  const ok = ghOf([pr({ number: 2, author: "priya" })], [], { teams: { backend: ["priya"] } });
  refreshTeams(s.db, { run: ok.run, now: T0 });
  const down: Run = (argv) => (argv[2]?.startsWith("user/teams") ? { code: 1, out: "boom" } : ok.run(argv));
  const logs: string[] = [];
  refreshTeams(s.db, { run: down, now: "2026-11-27T10:00:00Z", log: (l) => logs.push(l) });
  expect(logs[0]).toContain("reading your teams");
  expect((s.db.query("SELECT COUNT(*) AS n FROM review_team_members").get() as any).n).toBe(1);
  const bare = setup('name: t\nreview: { queue: [teammates] }\n');
  expect(polled(bare, ghOf([pr({ number: 7, author: "anyone" })]).run)).toBe(1);
});

test("the cost estimate: lines until three past reviews, then their median scaled by size", () => {
  const s = setup();
  expect(estimateReview(s.db, "acme/api", 100)).toBe(40_000 + 12_000);
  for (const tokens of [50_000, 90_000, 70_000]) remember(s.db, { agent: "reviewer", repo: "acme/api", kind: "review-comment", pr: 5, tokens, at: T0 });
  expect(estimateReview(s.db, "acme/api", 300)).toBe(70_000); // a typical PR costs the median
  expect(estimateReview(s.db, "acme/api", 1500)).toBe(Math.round(70_000 * (40_000 + 180_000) / 76_000));
  expect(estimateReview(s.db, "other/repo", 300)).toBe(76_000); // another repo's history doesn't count
});

test("fit: against what the 5-hour window, the week, today and per_pr have left; nothing starts while it doesn't fit", () => {
  const s = setup("name: t\nreview: { budget: { per_pr: 400k/40k } }\nbudget: { per_day: { input: 2M, output: 200k } }\n");
  const now = new Date(T0);
  const b = (lines: number, path: string | undefined = s.repo) => prBudget(s.db, { slug: "acme/api", number: 1, lines, path, now });
  expect(b(100)).toMatchObject({ estimate: 52_000, limit: 440_000, fits: true, short_by: null, over: null });
  setMeta(s.db, "plan_5h", "1000000");
  setMeta(s.db, "plan_week", "10000000");
  s.db.query("INSERT INTO tickets (id, title, blueprint, updated_at) VALUES (1, 't', 'feature', ?)").run(T0);
  s.db.query("INSERT INTO usage (message_id, ticket, at, model, input, cache_write_5m, cache_write_1h, cache_read, output, usd) VALUES ('m1', 1, '2026-11-25T09:00:00Z', 'm', 970000, 0, 0, 0, 0, 0)").run();
  // 97% of the 1M window is gone: 30k left against a 52k estimate. Today's cap (2M in) still has room.
  const tight = b(100);
  expect(tight).toMatchObject({ fits: false, over: "the 5-hour window", short_by: 22_000 });
  expect(mayStart(tight)).toBe(false);
  expect(mayStart(tight, true)).toBe(true); // "run anyway"
  // per_pr: what this PR's reviews already spent counts against its own limit
  const roomy = setup("name: t\nreview: { budget: { per_pr: 60k/0 } }\n");
  remember(roomy.db, { agent: "reviewer", repo: "acme/api", kind: "review-comment", pr: 1, tokens: 20_000, at: T0 });
  expect(prBudget(roomy.db, { slug: "acme/api", number: 1, lines: 100, path: roomy.repo, now }))
    .toMatchObject({ used: 20_000, limit: 60_000, fits: false, over: "review.budget.per_pr", short_by: 12_000 });
});

test("reviews.json carries each PR's budget and still holds the contract", () => {
  const s = setup();
  polled(s, ghOf([pr({ number: 88, requested: true })]).run);
  const doc = buildReviews(s.db, new Date(T0));
  expect(doc.prs[0].budget).toMatchObject({ used: 0, limit: null, estimate: 40_000 + 120 * 60, fits: true });
  expect(validateReviews(doc)).toEqual([]);
  expect(validateReviews({ ...doc, prs: [{ ...doc.prs[0], budget: { used: 0, estimate: 1, fits: "yes" } }] })[0]).toContain("budget");
});
