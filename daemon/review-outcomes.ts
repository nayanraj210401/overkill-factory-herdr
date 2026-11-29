// Review outcomes (plan: Peer review → Learning from reviews). Every comment and verdict the
// reviewer agent posts as your pending review is a memory row, and what happens to it is
// read back from GitHub on the daemon's 10-minute pass, with no step from you:
//
//   review-comment row  agent, repo, pr, ref "path:line", input the hunk, output the comment
//   verdict row         agent, repo, pr, ref null, output the verdict word (request-changes|comment|approve)
//
// (the posting stage writes them with recordReview; `at` is when the pending review went up.)
//
//   kept / edited / deleted  your submitted review's comment on that path and line, against the pending one
//   agreed / changed         the verdict you submitted against the agent's
//   accepted                 kept or edited, then a later commit changes those lines
//   pushed-back              the author replied in the thread, or resolved it, with no such commit
//   missed                   on a merged PR the review passed (agreed or changed, not a request for
//                            changes): within 14 days a fix, hotfix or revert commit lands on a file it covered
//
// Line matching for accepted is by the diff's hunk header on the old side, within SLACK lines of
// the comment: a later commit's patch is against its parent, which is where the comment's line sits.
// missed is by file, not line: the commits API can't say which lines a bug lived on.
import type { Database } from "bun:sqlite";
import { BRIEF_BYTES, recall, remember, type Memory } from "./memory.ts";
import { login } from "./intake.ts";
import type { Run } from "./runner.ts";

export const WATCH_DAYS = 14; // after a PR closes, or after its review was posted, whichever is later
export const SLACK = 3;
const DAY = 86_400_000;
const VERDICT_OF: Record<string, string> = { APPROVED: "approve", CHANGES_REQUESTED: "request-changes", COMMENTED: "comment" };
const FIX = /\b(fix(es|ed)?|hotfix|revert|bug|regression)\b/i;

export type PostedComment = { path: string; line: number; text: string; hunk?: string };

// What the posting stage calls once the pending review is on GitHub.
export function recordReview(db: Database, o: { agent: string; repo: string; pr: number; ticket?: number | null; verdict: string; comments: PostedComment[]; tokens?: number | null; at: string }) {
  remember(db, { agent: o.agent, repo: o.repo, kind: "verdict", pr: o.pr, ticket: o.ticket ?? null, output: o.verdict, tokens: o.tokens ?? null, at: o.at });
  for (const c of o.comments) remember(db, { agent: o.agent, repo: o.repo, kind: "review-comment", pr: o.pr, ticket: o.ticket ?? null, ref: `${c.path}:${c.line}`, input: c.hunk ?? "", output: c.text, at: o.at });
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();
const day = (iso: string) => iso.slice(0, 10);

const api = (run: Run, argv: string[]): any => {
  const r = run(["gh", "api", ...argv]);
  if (r.code !== 0) throw new Error(`gh api ${argv[0]} failed: ${r.out.slice(0, 200)}`);
  return JSON.parse(r.out);
};
// --paginate --slurp wraps each page in an array; flatten to the rows.
const paged = (run: Run, path: string): any[] => (api(run, [path, "--paginate", "--slurp"]) as any[]).flat();

// The old-side line ranges a patch changes: "@@ -12,3 +12,5 @@" is lines 12 to 14.
export function changedRanges(patch: string | undefined): [number, number][] {
  const out: [number, number][] = [];
  for (const m of (patch ?? "").matchAll(/^@@ -(\d+)(?:,(\d+))? \+/gm)) {
    const start = Number(m[1]), len = m[2] === undefined ? 1 : Number(m[2]);
    out.push([start, start + Math.max(len, 1) - 1]);
  }
  return out;
}
const touches = (patch: string | undefined, line: number) => changedRanges(patch).some(([a, b]) => line >= a - SLACK && line <= b + SLACK);

type Thread = { resolved: boolean; ids: number[] };
const THREADS = "query($o:String!,$n:String!,$p:Int!){repository(owner:$o,name:$n){pullRequest(number:$p){reviewThreads(first:100){nodes{isResolved comments(first:50){nodes{databaseId}}}}}}}";
function threads(run: Run, slug: string, pr: number): Thread[] {
  const [o, n] = slug.split("/");
  const r = run(["gh", "api", "graphql", "-f", `query=${THREADS}`, "-F", `o=${o}`, "-F", `n=${n}`, "-F", `p=${pr}`]);
  if (r.code !== 0) return []; // threads are a nicety; a reply still says pushed back
  const nodes = JSON.parse(r.out)?.data?.repository?.pullRequest?.reviewThreads?.nodes ?? [];
  return nodes.map((t: any) => ({ resolved: !!t.isResolved, ids: (t.comments?.nodes ?? []).map((c: any) => c.databaseId) }));
}

const setRow = (db: Database, id: number, outcome: string, source: string, at: string, ref?: string) => {
  const r = ref === undefined
    ? db.query("UPDATE memories SET outcome = ?, outcome_source = ?, outcome_at = ? WHERE id = ? AND COALESCE(outcome, '') != ?").run(outcome, source, at, id, outcome)
    : db.query("UPDATE memories SET outcome = ?, outcome_source = ?, outcome_at = ?, ref = ? WHERE id = ? AND COALESCE(outcome, '') != ?").run(outcome, source, at, ref, id, outcome);
  return r.changes;
};

// One PR's rows against what GitHub says now. Returns how many rows changed.
function settlePr(db: Database, o: { slug: string; pr: number; rows: Memory[]; me: string; run: Run; now: string }): number {
  const { slug, pr, run, now } = o;
  const meta = JSON.parse((() => {
    const r = run(["gh", "pr", "view", String(pr), "--repo", slug, "--json", "state,mergedAt,closedAt,author,commits,files"]);
    if (r.code !== 0) throw new Error(`gh pr view failed: ${r.out.slice(0, 200)}`);
    return r.out;
  })());
  const ended = meta.mergedAt ?? meta.closedAt ?? null;
  if (ended && Date.parse(now) - Date.parse(ended) > WATCH_DAYS * DAY) return 0; // long settled: no more calls
  const author = String(meta.author?.login ?? "").toLowerCase();
  const reviews = paged(run, `repos/${slug}/pulls/${pr}/reviews`);
  const mine = reviews.filter((r) => r.user?.login?.toLowerCase() === o.me.toLowerCase() && r.state !== "PENDING" && VERDICT_OF[r.state]);
  const sent = mine.sort((a, b) => String(a.submitted_at).localeCompare(String(b.submitted_at))).at(-1);
  if (!sent) return 0; // still your pending review (or none): nothing has happened yet
  const submittedAt = String(sent.submitted_at);
  const comments = paged(run, `repos/${slug}/pulls/${pr}/comments`);
  const theirs = comments.filter((c) => c.pull_request_review_id === sent.id);
  const at = (c: any) => Number(c.line ?? c.original_line ?? 0);
  let changed = 0;

  // Verdicts: your submitted review against the agent's; missed is checked below.
  const verdicts = o.rows.filter((r) => r.kind === "verdict");
  for (const v of verdicts) {
    const got = VERDICT_OF[sent.state] === norm(v.output).toLowerCase() ? "agreed" : "changed";
    if (v.outcome !== "missed") changed += setRow(db, v.id, got, "review", submittedAt, `submitted ${submittedAt}`);
  }

  // Comments: kept, edited or deleted, then accepted or pushed back once the author or a commit answers.
  const later = (meta.commits ?? []).filter((c: any) => String(c.committedDate) > submittedAt);
  const patches = new Map<string, any[]>();
  const filesOf = (oid: string): any[] => {
    if (!patches.has(oid)) patches.set(oid, api(run, [`repos/${slug}/commits/${oid}`]).files ?? []);
    return patches.get(oid)!;
  };
  const th = threads(run, slug, pr);
  for (const m of o.rows.filter((r) => r.kind === "review-comment" && r.ref)) {
    const [path, ln] = [m.ref!.slice(0, m.ref!.lastIndexOf(":")), Number(m.ref!.slice(m.ref!.lastIndexOf(":") + 1))];
    const c = theirs.find((x) => x.path === path && at(x) === ln);
    if (!c) { changed += setRow(db, m.id, "deleted", "review", submittedAt); continue; }
    let got = norm(c.body ?? "") === norm(m.output) ? "kept" : "edited";
    const fixed = later.some((k: any) => filesOf(k.oid).some((f) => f.filename === path && touches(f.patch, ln)));
    const answered = comments.some((x) => x.in_reply_to_id === c.id && x.user?.login?.toLowerCase() === author);
    const resolved = th.some((t) => t.resolved && t.ids.includes(c.id));
    if (fixed) got = "accepted";
    else if (answered || resolved) got = "pushed-back";
    changed += setRow(db, m.id, got, "review", got === "kept" || got === "edited" ? submittedAt : now);
  }

  // missed: a review that passed the PR, a fix landing on its files soon after the merge.
  if (meta.mergedAt && VERDICT_OF[sent.state] !== "request-changes") {
    const own = new Set((meta.commits ?? []).map((c: any) => c.oid));
    const until = new Date(Date.parse(meta.mergedAt) + WATCH_DAYS * DAY).toISOString();
    const hit = (meta.files ?? []).slice(0, 20).some((f: any) =>
      (api(run, [`repos/${slug}/commits?path=${encodeURIComponent(f.path)}&since=${meta.mergedAt}&until=${until}&per_page=30`]) as any[])
        .some((k) => !own.has(k.sha) && FIX.test(String(k.commit?.message ?? "").split("\n")[0])));
    if (hit) for (const v of verdicts) changed += setRow(db, v.id, "missed", "later-fix", now);
  }
  return changed;
}

// The daemon's pass: every PR with a review row still moving gets one look. A PR gh can't
// read waits for the next pass. Returns how many rows changed.
export function settleReviews(db: Database, o: { run: Run; now: string; log?: (s: string) => void }): number {
  const since = new Date(Date.parse(o.now) - 30 * DAY).toISOString();
  const rows = db.query(`SELECT * FROM memories WHERE kind IN ('review-comment', 'verdict') AND pr IS NOT NULL AND at >= ?
    AND (outcome IS NULL OR outcome IN ('kept', 'edited', 'agreed', 'changed', 'pushed-back', 'accepted')) ORDER BY id`).all(since) as Memory[];
  if (!rows.length) return 0;
  const me = login(db, o.run, "me");
  let n = 0;
  for (const [key, group] of Map.groupBy(rows, (r) => `${r.repo}#${r.pr}`)) {
    const [slug, pr] = [group[0].repo, group[0].pr!];
    try { n += settlePr(db, { slug, pr, rows: group, me, run: o.run, now: o.now }); }
    catch (e) { o.log?.(`factory: review outcomes ${key}: ${(e as Error).message}`); }
  }
  return n;
}

// ---- what Metrics and the learner read ---------------------------------------------------

export const MINUTES_CAP = 20; // a review's minutes: its pending-to-submitted gap, at most this

export type ReviewMetrics = {
  comments: { total: number; settled: number; kept: number; edited: number; deleted: number; accepted: number; pushed_back: number };
  verdicts: { total: number; agreed: number; changed: number; missed: number; rate: number | null };
  reviews: number;
  cost_per_review: { tokens: number | null; reviews: number };
  minutes_per_day: number[]; // one per day in `days`
  days: string[];
};

export function reviewMetrics(db: Database, now: Date, days: number): ReviewMetrics {
  const from = new Date(now.getTime() - days * DAY).toISOString();
  const dates = Array.from({ length: days }, (_, i) => new Date(now.getTime() - (days - 1 - i) * DAY).toISOString().slice(0, 10));
  const rows = db.query("SELECT kind, outcome, outcome_at, ref, tokens, at FROM memories WHERE kind IN ('review-comment', 'verdict') AND at >= ?").all(from) as
    { kind: string; outcome: string | null; outcome_at: string | null; ref: string | null; tokens: number | null; at: string }[];
  const cs = rows.filter((r) => r.kind === "review-comment"), vs = rows.filter((r) => r.kind === "verdict");
  const n = (xs: typeof rows, ...o: string[]) => xs.filter((r) => o.includes(r.outcome ?? "")).length;
  const agreed = n(vs, "agreed", "missed"), changed = n(vs, "changed");
  const costed = vs.filter((v) => v.tokens != null);
  const minutes = new Map<string, number>();
  for (const v of vs) {
    const sub = v.ref?.startsWith("submitted ") ? v.ref.slice(10) : null;
    if (!sub) continue;
    const gap = Math.min(MINUTES_CAP, Math.max(0, (Date.parse(sub) - Date.parse(v.at)) / 60_000));
    minutes.set(day(sub), (minutes.get(day(sub)) ?? 0) + gap);
  }
  return {
    comments: { total: cs.length, settled: cs.filter((r) => r.outcome).length, kept: n(cs, "kept"), edited: n(cs, "edited"), deleted: n(cs, "deleted"), accepted: n(cs, "accepted"), pushed_back: n(cs, "pushed-back") },
    verdicts: { total: vs.length, agreed, changed, missed: n(vs, "missed"), rate: agreed + changed ? +(agreed / (agreed + changed)).toFixed(3) : null },
    reviews: vs.length,
    cost_per_review: { tokens: costed.length ? Math.round(costed.reduce((a, v) => a + v.tokens!, 0) / costed.length) : null, reviews: costed.length },
    minutes_per_day: dates.map((d) => Math.round(minutes.get(d) ?? 0)),
    days: dates,
  };
}

// The reviewer's brief: similar comments it wrote before and what became of each, so it stops
// repeating the ones you delete. Bounded like the memory block; "" when there are none.
export function outcomesBlock(db: Database, o: { agent: string; repo: string; query: string }): string {
  const lines: string[] = [];
  let bytes = 0;
  for (const m of recall(db, { agent: o.agent, repo: o.repo, query: o.query, limit: 6, kinds: ["review-comment"], open: 0 })) {
    const l = `- [${m.outcome}] ${m.ref ?? ""}: ${norm(m.output).slice(0, 160)}`;
    const n = Buffer.byteLength(l) + 1;
    if (bytes + n > BRIEF_BYTES) break;
    lines.push(l); bytes += n;
  }
  return lines.length ? `Your past outcomes: comments like yours from earlier reviews, and what you did with each (kept, edited and accepted held up; deleted and pushed-back did not, so don't repeat those):\n${lines.join("\n")}` : "";
}

// The learner's digest: counts by outcome, and the comments you keep deleting or the author keeps pushing back on.
export function reviewDigest(db: Database) {
  const by = db.query(`SELECT kind, outcome, COUNT(*) AS n FROM memories WHERE kind IN ('review-comment', 'verdict') AND outcome IS NOT NULL GROUP BY kind, outcome`).all() as { kind: string; outcome: string; n: number }[];
  const bad = db.query(`SELECT outcome, output FROM memories WHERE kind = 'review-comment' AND outcome IN ('deleted', 'edited', 'pushed-back') ORDER BY id DESC LIMIT 12`).all() as { outcome: string; output: string }[];
  return {
    comments: Object.fromEntries(by.filter((r) => r.kind === "review-comment").map((r) => [r.outcome, r.n])),
    verdicts: Object.fromEntries(by.filter((r) => r.kind === "verdict").map((r) => [r.outcome, r.n])),
    examples: bad.map((b) => ({ outcome: b.outcome, text: norm(b.output).slice(0, 200) })),
  };
}
