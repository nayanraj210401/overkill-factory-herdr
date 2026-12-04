// reviews.json: teammates' PRs waiting on you (plan: Reviewing teammates' PRs, M6 wave 1).
// The intake poll reads each repo's open PRs from GitHub on its ~10-minute clock and queues
// the ones asking for your review — and, when the repo's factory.yaml sets
// review.queue: [teammates], every other open non-draft PR there too (drafts and your own
// PRs never queue). Each PR gets a risk score:
//   start at 0; +20 under 200 changed lines, +40 under 800, +60 at 800 or more;
//   +25 when any check fails; +30 when a changed file matches a review.never_low_risk
//   glob (factory.yaml, matched like a lesson's area: ** crosses directories);
//   +10 when the PR body shows no evidence (tests run, a test plan); +15 when the author has
//   no merged PR in any of the areas (a file's first two folders) the PR changes.
// Teams: `gh api user/teams` and each team's members, read once a day (refreshTeams) into
// review_team_members. review.queue's requested also takes a request for one of your teams;
// teammates takes the open PRs of those teams' members (every open PR while none is known).
// Cost: each PR carries a budget (prBudget): the tokens a review is estimated to take, what is
// left in the 5-hour window, the week and today's cap, and whether it fits. A PR that doesn't
// fit never starts on its own (mayStart); you run it anyway, or wait for the reset.
// low_risk = score under 30, no failing check and no sensitive path. Checks still running
// or skipped are left out, so a score only reads finished news. requested_at is when the
// poll first saw the PR (a review request's own time isn't exposed), kept across polls.
// The Reviews page and `factory review approve` act on the queue; findings, verdict, story and
// cost come from the reviewer agent's file per PR (outcomeOf), empty until it has run. The doc's shape is lib/reviews.js's contract.
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { writeIfChanged } from "./files.ts";
import { getMeta, leadRepo, setMeta } from "./db.ts";
import { accountDayCap, dayCap, tokensToday } from "./budget.ts";
import { planKnown, planLimits, planMeters } from "./metrics.ts";
import { parseTokens } from "../lib/model.js";
import { login } from "./intake.ts";
import { readFactory, type Run } from "./runner.ts";
import { validateReviews, parseOutcome } from "../lib/reviews.js";
import { existsSync, readFileSync } from "node:fs";
import { storyUrl } from "./review-run.ts";

// The risk score, pure so tests can pin it. `globs` are the repo's review.never_low_risk
// patterns; `failing` the failing checks' names (one is enough to know).
export function scorePr(o: { additions: number; deletions: number; files: string[]; failing: number; globs: string[]; noEvidence?: boolean; newToArea?: boolean }) {
  const lines = o.additions + o.deletions;
  const size = lines < 200 ? 20 : lines < 800 ? 40 : 60;
  const failing = o.failing > 0;
  const globs = o.globs.map((g) => new Bun.Glob(g.endsWith("/") ? `${g}**` : g));
  const sensitive = o.files.some((f) => globs.some((g) => g.match(f)));
  const reasons: string[] = [];
  if (failing) reasons.push("a check is failing");
  if (sensitive) reasons.push("touches a never_low_risk path");
  if (o.noEvidence) reasons.push("no evidence in the PR body");
  if (o.newToArea) reasons.push("author new to the area");
  const score = size + (failing ? 25 : 0) + (sensitive ? 30 : 0) + (o.noEvidence ? 10 : 0) + (o.newToArea ? 15 : 0);
  return { score, reasons, low_risk: score < 30 && !failing && !sensitive, size };
}

const ghJson = (run: Run, argv: string[]) => {
  const r = run(argv);
  if (r.code !== 0) throw new Error(`${argv.slice(0, 3).join(" ")} failed: ${r.out.slice(0, 200)}`);
  return JSON.parse(r.out);
};

// statusCheckRollup's two shapes: a check run (conclusion) and a plain status (state).
// Running (QUEUED, IN_PROGRESS, PENDING) and skipped checks say nothing yet: left out.
const checksOf = (rollup: any[]) => rollup.flatMap((c) => {
  const name = c.name ?? c.context;
  if (!name) return [];
  const pass = c.conclusion === "SUCCESS" || c.state === "SUCCESS";
  const fail = ["FAILURE", "TIMED_OUT", "CANCELLED", "ERROR"].includes(c.conclusion) || ["FAILURE", "ERROR"].includes(c.state);
  if (!pass && !fail) return [];
  return [{ name, status: pass ? "pass" : "fail", detail: typeof c.description === "string" && c.description ? c.description.slice(0, 200) : null }];
});

// A review request's reviewer: gh flattens it to { login }, but a bot or team keeps its
// own shape, so the login is read wherever it sits.
// A team request carries the team's full name, org/team ("acme/backend"): it counts when that
// team is one of yours. The org is part of the match, so another org's "backend" never counts.
const requestedOf = (requests: any[], me: string, teams: Set<string> = new Set()) => requests.some((r) =>
  [r?.login, r?.requestedReviewer?.login].some((l) => typeof l === "string" && l.toLowerCase() === me.toLowerCase())
  || (typeof r?.slug === "string" && (r.slug.toLowerCase() === me.toLowerCase() || teams.has(r.slug.toLowerCase()))));

// `gh api --paginate` on a list prints one array per page, back to back.
const ghPages = (run: Run, argv: string[]): any[] => {
  const r = run([...argv, "--paginate"]);
  if (r.code !== 0) throw new Error(`${argv.slice(0, 3).join(" ")} failed: ${r.out.slice(0, 200)}`);
  const v = JSON.parse(r.out.trim().replace(/\]\s*\[/g, ","));
  if (!Array.isArray(v)) throw new Error(`${argv[2]}: expected a list`);
  return v;
};

const DAY_MS = 86_400_000;

// Your teams and their members, replaced whole once a day. Any failure keeps what was
// cached and tries again on the next poll. Returns the cache: team names (org/team, as a
// review request writes them) and member logins.
export function refreshTeams(db: Database, o: { run: Run; now: string; log?: (s: string) => void }) {
  const at = getMeta(db, "review_teams_at");
  if (!at || Date.parse(o.now) - Date.parse(at) >= DAY_MS) {
    try {
      const rows: [string, string][] = [];
      for (const t of ghPages(o.run, ["gh", "api", "user/teams?per_page=100"])) {
        const org = t?.organization?.login, slug = t?.slug;
        if (typeof org !== "string" || typeof slug !== "string") continue;
        for (const m of ghPages(o.run, ["gh", "api", `orgs/${org}/teams/${slug}/members?per_page=100`]))
          if (typeof m?.login === "string") rows.push([`${org}/${slug}`.toLowerCase(), m.login.toLowerCase()]);
      }
      db.query("DELETE FROM review_team_members").run();
      for (const [team, member] of rows) db.query("INSERT OR IGNORE INTO review_team_members (team, login) VALUES (?, ?)").run(team, member);
      setMeta(db, "review_teams_at", o.now);
    } catch (e) { o.log?.(`factory: reading your teams: ${(e as Error).message}`); }
  }
  const all = db.query("SELECT team, login FROM review_team_members").all() as { team: string; login: string }[];
  return { names: new Set(all.map((r) => r.team)), members: new Set(all.map((r) => r.login)) };
}

// A file's area: its first two folders; the repo's root files share ".".
const areaOf = (path: string) => path.split("/").slice(0, -1).slice(0, 2).join("/") || ".";
// The areas each author has merged PRs in, from the repo's recent merged PRs.
const areasByAuthor = (merged: any[]) => {
  const by = new Map<string, Set<string>>();
  for (const p of merged) {
    const who = String(p.author?.login ?? "").toLowerCase();
    if (!who) continue;
    const set = by.get(who) ?? new Set<string>();
    for (const f of p.files ?? []) set.add(areaOf(f.path));
    by.set(who, set);
  }
  return by;
};
// What counts as evidence in a PR body: a section or line that says what was run or checked.
const hasEvidence = (body: string) => /evidence|test plan|tested|verified|how to test|PASS\b/i.test(body);

// The open PRs waiting on you, one repo at a time. Writes to review_queue; the caller
// wraps it in its transaction (change), and stamps the clock itself, so a failing gh
// waits its turn like a working one. Returns how many PRs the queue holds.
export function pollReviews(db: Database, o: { repos: { slug: string; path: string }[]; run: Run; now: string; log?: (s: string) => void }) {
  const me = login(db, o.run, "me");
  const teams = refreshTeams(db, o);
  let queued = 0;
  for (const repo of o.repos) {
    const cfg = readFactory(repo.path).review ?? {};
    const teammates = (cfg.queue ?? []).includes("teammates");
    const globs = cfg.never_low_risk ?? [];
    let listed: any[];
    try {
      listed = ghJson(o.run, ["gh", "pr", "list", "--repo", repo.slug, "--state", "open", "--limit", "200",
        "--json", "number,title,author,url,additions,deletions,isDraft,state,reviewRequests,files,statusCheckRollup,body"]) as any[];
    } catch (e) { o.log?.(`factory: ${repo.slug}: reading open PRs: ${(e as Error).message}`); continue; }
    // With none of your teams known, teammates means every other open PR, as before teams.
    const fromTeam = (p: any) => teammates && (!teams.members.size || teams.members.has(String(p.author?.login ?? "").toLowerCase()));
    const kept = listed.filter((p) => p.state === "OPEN" && !p.isDraft && p.author?.login?.toLowerCase() !== me.toLowerCase())
      .filter((p) => requestedOf(p.reviewRequests ?? [], me, teams.names) || fromTeam(p));
    // Who has worked where: the repo's recent merged PRs. Unreadable or empty says nothing,
    // so no PR is called "new to the area" on no history at all.
    let history: Map<string, Set<string>> | null = null;
    if (kept.length) {
      try {
        const merged = ghJson(o.run, ["gh", "pr", "list", "--repo", repo.slug, "--state", "merged", "--limit", "100", "--json", "author,files"]) as any[];
        if (merged.length) history = areasByAuthor(merged);
      } catch (e) { o.log?.(`factory: ${repo.slug}: reading merged PRs: ${(e as Error).message}`); }
    }
    const seen: number[] = [];
    for (const p of kept) {
      // A review you started but haven't submitted is only readable per PR (the list's
      // rollup carries checks, not reviews); one that can't be read waits for the next poll.
      let pending = false;
      try {
        pending = (ghJson(o.run, ["gh", "pr", "view", String(p.number), "--repo", repo.slug, "--json", "reviews"]).reviews ?? [])
          .some((r: any) => r.author?.login?.toLowerCase() === me.toLowerCase() && r.state === "PENDING");
      } catch (e) { o.log?.(`factory: ${repo.slug}#${p.number}: reading its reviews: ${(e as Error).message}`); continue; }
      const files = (p.files ?? []).map((f: any) => f.path);
      const checks = checksOf(p.statusCheckRollup ?? []);
      const seenAreas = history?.get(String(p.author?.login ?? "").toLowerCase());
      const s = scorePr({
        additions: p.additions ?? 0, deletions: p.deletions ?? 0, files, failing: checks.filter((c: any) => c.status === "fail").length, globs,
        noEvidence: typeof p.body === "string" && !hasEvidence(p.body),
        newToArea: !!history && files.length > 0 && !files.some((f: string) => seenAreas?.has(areaOf(f))),
      });
      db.query(`INSERT INTO review_queue (repo, number, requested_at, low_risk, risk, reasons, title, author, url, additions, deletions, pending_review, checks, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(repo, number) DO UPDATE SET low_risk = excluded.low_risk, risk = excluded.risk, reasons = excluded.reasons,
            title = excluded.title, author = excluded.author, url = excluded.url, additions = excluded.additions, deletions = excluded.deletions,
            pending_review = excluded.pending_review, checks = excluded.checks, updated_at = excluded.updated_at`)
        .run(repo.slug, p.number, o.now, s.low_risk ? 1 : 0, s.score, JSON.stringify(s.reasons), p.title, p.author?.login ?? "", p.url,
          p.additions ?? 0, p.deletions ?? 0, pending ? 1 : 0, JSON.stringify(checks), o.now);
      seen.push(p.number);
    }
    // A row whose PR is gone from the open list (merged, closed, or no longer waiting on
    // you) has no place in the queue, however it got there; approved rows included.
    const del = seen.length
      ? db.query(`DELETE FROM review_queue WHERE repo = ? AND number NOT IN (${seen.map(() => "?").join(",")})`)
      : db.query("DELETE FROM review_queue WHERE repo = ?");
    del.run(...(seen.length ? [repo.slug, ...seen] : [repo.slug]));
    queued += seen.length;
  }
  return queued;
}

// The doc's low_risk.gate: review.gate in the lead repo's factory.yaml, human unless it says auto.
export const reviewGate = (db: Database) => {
  const lead = leadRepo(db);
  return lead && readFactory(lead.path).review?.gate === "auto" ? "auto" : "human";
};

// What the reviewer agent wrote for a PR: reviews/<owner>-<repo>-<number>.json beside reviews.json
// (lib/reviews.js parseOutcome). No file, or one that breaks the contract, leaves the PR as queued.
export function outcomeOf(dir: string, slug: string, number: number, log?: (s: string) => void) {
  const file = join(dir, "reviews", `${slug.replace("/", "-")}-${number}.json`);
  if (!existsSync(file)) return {};
  const r = parseOutcome(readFileSync(file, "utf8"));
  if (r.error) log?.(`factory: ${file}: ${r.error}`);
  return r.out ?? {};
}

// What a review of this PR is estimated to cost in tokens (input and output together). With
// MIN_PAST reviews recorded in the memory store (kind review-*, their tokens) the estimate is
// their median, scaled by the PR's size against a typical 300-line one; with fewer, it is
// BASE_TOKENS plus PER_LINE for every changed line.
export const MIN_PAST = 3, BASE_TOKENS = 40_000, PER_LINE = 120, TYPICAL_LINES = 300;
export function estimateReview(db: Database, repo: string, lines: number) {
  const past = (db.query("SELECT tokens FROM memories WHERE repo = ? AND kind LIKE 'review-%' AND tokens > 0 ORDER BY tokens").all(repo) as { tokens: number }[]).map((r) => r.tokens);
  const here = BASE_TOKENS + PER_LINE * lines;
  if (past.length < MIN_PAST) return here;
  const median = past[Math.floor(past.length / 2)];
  return Math.round(median * Math.min(3, Math.max(0.3, here / (BASE_TOKENS + PER_LINE * TYPICAL_LINES))));
}

const sumCap = (c: { input: number; output: number }, used: { input: number; output: number }) =>
  [c.input - used.input, c.output - used.output].filter(Number.isFinite).reduce((n, v) => n + Math.max(0, v), 0);

// The doc's budget for a PR: used (tokens spent on it by review-* memories), limit (review.budget.per_pr,
// "400k/40k", in and out added, or null), estimate, and fits against what is left in the 5-hour
// window, the week, today's cap (the repo's and the account's) and the limit. `over` names the
// tightest one that doesn't fit and short_by how many tokens it lacks. A window with no limit
// known (no reading, none set) can't say no.
export function prBudget(db: Database, o: { slug: string; number: number; lines: number; path?: string; now: Date }) {
  const used = (db.query("SELECT SUM(tokens) AS n FROM memories WHERE repo = ? AND pr = ? AND kind LIKE 'review-%'").get(o.slug, o.number) as { n: number | null }).n ?? 0;
  const estimate = estimateReview(db, o.slug, o.lines);
  const per = (o.path ? (readFactory(o.path).review as any)?.budget?.per_pr : null) as unknown;
  const [pi, po] = String(per ?? "").split("/").map((v) => parseTokens(v));
  const limit = pi ? pi + (po ?? 0) : null;
  const left: [string, number][] = [];
  if (planKnown(db)) {
    const lim = planLimits(db), m = planMeters(db, o.now);
    if (lim.five_hour > 0) left.push(["the 5-hour window", Math.max(0, (1 - m.window_5h) * lim.five_hour)]);
    if (lim.week > 0) left.push(["the week", Math.max(0, (1 - m.week) * lim.week)]);
  }
  const day = o.path ? dayCap(o.path) : null;
  if (day) left.push(["today's budget", sumCap(day, tokensToday(db, o.now))]);
  const all = accountDayCap();
  if (all) left.push(["today's budget, every factory", sumCap(all, tokensToday(db, o.now, true))]);
  if (limit) left.push(["review.budget.per_pr", Math.max(0, limit - used)]);
  const worst = left.map(([name, n]) => ({ name, short: estimate - n })).filter((x) => x.short > 0).sort((a, b) => b.short - a.short)[0];
  return { used, limit, estimate, fits: !worst, short_by: worst ? Math.round(worst.short) : null, over: worst?.name ?? null };
}

// Whether a review may start on its own: only when it fits. `anyway` is you saying run it.
export const mayStart = (b: { fits: boolean }, anyway = false) => anyway || b.fits;


// What the review ticket knows that the agent's file doesn't: the story's claude.ai link, and
// the tokens and dollars the ticket really used (the daemon counts them; the agent's own figure is a guess).
function ticketFacts(db: Database, id: number | null) {
  if (id == null) return {};
  const t = db.query("SELECT tokens_in + tokens_out AS tokens, usd FROM tickets WHERE id = ?").get(id) as { tokens: number; usd: number } | null;
  const url = storyUrl(db, id);
  return { ...(url ? { story_url: url } : {}), ...(t && t.tokens > 0 ? { cost: { tokens: t.tokens, usd: t.usd } } : {}) };
}

// The doc lib/reviews.js validates, from the open queue only.
export function buildReviews(db: Database, now = new Date(), dir?: string) {
  const rows = db.query("SELECT * FROM review_queue WHERE approved_at IS NULL ORDER BY risk DESC, requested_at").all() as any[];
  const paths = new Map((db.query("SELECT slug, path FROM repos").all() as { slug: string; path: string }[]).map((r) => [r.slug, r.path]));
  return {
    version: 1,
    generated_at: now.toISOString(),
    source: "daemon" as const,
    low_risk: { gate: reviewGate(db) },
    prs: rows.map((r) => ({
      repo: r.repo, number: r.number, title: r.title, author: r.author, url: r.url,
      additions: r.additions, deletions: r.deletions, requested_at: r.requested_at,
      low_risk: !!r.low_risk, risk: { score: r.risk, reasons: JSON.parse(r.reasons ?? "[]") },
      summary: null, pending_review: !!r.pending_review, evidence: "none" as const, findings: [],
      checks: JSON.parse(r.checks ?? "[]"),
      budget: prBudget(db, { slug: r.repo, number: r.number, lines: r.additions + r.deletions, path: paths.get(r.repo), now }),
      ...(dir ? outcomeOf(dir, r.repo, r.number) : {}),
      ticket: (r.ticket ?? null) as number | null,
      ...ticketFacts(db, r.ticket),
    })),
  };
}

// reviews.json beside status.json, atomic, and never written unless it would hold the contract.
export function writeReviews(db: Database, dir: string, now = new Date()) {
  const doc = buildReviews(db, now, dir);
  const errors = validateReviews(doc);
  if (errors.length) throw new Error(`reviews.json would break the contract:\n${errors.join("\n")}`);
  writeIfChanged(join(dir, "reviews.json"), JSON.stringify(doc, null, 2) + "\n");
  return doc;
}

// The sidebar's To review number: the open queue's size.
export const reviewQueueCount = (db: Database) =>
  (db.query("SELECT COUNT(*) AS n FROM review_queue WHERE approved_at IS NULL").get() as { n: number }).n;

// `factory review approve`: approve on GitHub first, outside the transaction, then the
// caller's commit stamps approved_at, which takes the PR out of reviews.json.
export function approvePr(db: Database, o: { slug: string; number: number; run: Run; now: string; commit: (fn: () => void) => void }) {
  const row = db.query("SELECT * FROM review_queue WHERE repo = ? AND number = ?").get(o.slug, o.number) as { approved_at: string | null } | null;
  if (!row) throw new Error(`${o.slug}#${o.number} is not in the review queue; reviews.json only holds what the daemon found`);
  if (row.approved_at) throw new Error(`${o.slug}#${o.number} is already approved`);
  const r = o.run(["gh", "pr", "review", String(o.number), "--approve", "--repo", o.slug, "--body", "approved from the factory's review queue"]);
  if (r.code !== 0) throw new Error(`gh pr review failed: ${r.out.slice(0, 200)}`);
  o.commit(() => {
    db.query("UPDATE review_queue SET approved_at = ?, updated_at = ? WHERE repo = ? AND number = ?").run(o.now, o.now, o.slug, o.number);
  });
}
