// M3 PR watcher (plan: the babysitter; PRD 6.5). Every factory PR waiting on you is
// read on GitHub: merged or closed there, the ticket follows; new review comments
// from other people go into REVIEW.md and send the ticket back to its fix stage,
// whose agent fixes each one or replies with its reasoning. The factory acts as your
// gh account, so what it posts carries a hidden marker (comments.ts FACTORY_MARK) and only
// that is skipped: your own review comments on your own PRs count like anyone's.
import type { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { finishPr, readFactory, reviewBack, type Run } from "./runner.ts";
import { commentsNote, fromFactory, pushbackLimit, storeComments, type GhComment, type Row } from "./comments.ts";
import { reviewRoundsLeft } from "./away.ts";
import { closeRound, openRound, writeBrief } from "./round.ts";
import { prejudge } from "./prejudge.ts";
import { journal } from "./journal.ts";
import { prConflict } from "./recover.ts";
import { getMeta, listRepos, setMeta, setWork, ticketRepos, type TicketRepo } from "./db.ts";
import { emit } from "./events.ts";
import { leadDrives } from "./lead.ts";
import { linkedPrs, parsePr } from "./links.ts";
import { ciOf } from "../lib/prs.js";
import { storePrTimes } from "./prtimes.ts";

function ghJson(run: Run, argv: string[]) {
  const r = run(argv);
  if (r.code !== 0) throw new Error(`${argv.slice(0, 3).join(" ")} failed: ${r.out.slice(0, 200)}`);
  return JSON.parse(r.out);
}

// One poll's checks into the history (ci_checks): a PR polled twice in the same instant stores once.
export function storeChecks(db: Database, o: { ticket: number; repo: string; pr: number; checks: { state: string; name: string }[]; at: string }) {
  for (const c of o.checks) if (c.name)
    db.query("INSERT OR IGNORE INTO ci_checks (ticket, repo, pr, name, conclusion, at) VALUES (?, ?, ?, ?, ?, ?)").run(o.ticket, o.repo, o.pr, c.name, c.state, o.at);
}

// `factory ci`: read the checks of every watched PR (of one ticket, or all) now, outside the poll
// cycle, and store the snapshot. Returns each PR's latest rollup.
export function ciHistory(db: Database, o: { run: Run; now: string; ticket?: number }) {
  const rows = db.query(`SELECT ticket, repo, pr_number FROM ticket_repos WHERE pr_watched = 1 AND pr_number IS NOT NULL AND merged_at IS NULL ${o.ticket ? "AND ticket = ?" : ""} ORDER BY ticket, repo`)
    .all(...(o.ticket ? [o.ticket] : [])) as { ticket: number; repo: string; pr_number: number }[];
  return rows.map((r) => {
    const view = ghJson(o.run, ["gh", "pr", "view", String(r.pr_number), "--repo", r.repo, "--json", "statusCheckRollup"]);
    const { ci, fail, checks } = ciOf(view.statusCheckRollup);
    db.transaction(() => {
      storeChecks(db, { ticket: r.ticket, repo: r.repo, pr: r.pr_number, checks, at: o.now });
      setWork(db, r.ticket, { pr_ci: ci as any, pr_ci_fail: fail }, r.repo);
    })();
    return { ticket: r.ticket, repo: r.repo, pr: r.pr_number, ci, checks };
  });
}

// Conversation comments, review summaries with a body, and inline comments on lines.
export function prComments(run: Run, slug: string, pr: number) {
  const view = ghJson(run, ["gh", "pr", "view", String(pr), "--repo", slug, "--json", "state,isDraft,mergeable,createdAt,mergedAt,closedAt,comments,reviews,statusCheckRollup"]);
  const inline = ghJson(run, ["gh", "api", `repos/${slug}/pulls/${pr}/comments`, "--paginate"]) as any[];
  const { ci, fail, checks } = ciOf(view.statusCheckRollup);
  // An inline reply's thread is its root comment; anything else is a thread of its own.
  const comments: GhComment[] = [
    ...(view.comments ?? []).map((c: any) => ({ ghId: `c${c.id}`, thread: `c${c.id}`, author: c.author?.login ?? "", body: c.body ?? "", at: c.createdAt, place: null, url: c.url ?? null })),
    ...(view.reviews ?? []).filter((r: any) => r.body?.trim()).map((r: any) => ({ ghId: `r${r.id}`, thread: `r${r.id}`, author: r.author?.login ?? "", body: r.body, at: r.submittedAt, place: r.state === "CHANGES_REQUESTED" ? "changes requested" : null, url: null })),
    ...inline.map((c: any) => ({ ghId: `i${c.id}`, thread: `i${c.in_reply_to_id ?? c.id}`, author: c.user?.login ?? "", body: c.body ?? "", at: c.created_at, place: c.path ? `${c.path}${c.line ? `:${c.line}` : ""}` : null, url: c.html_url ?? null, hunk: c.diff_hunk ?? null })),
  ];
  return { createdAt: view.createdAt ?? null, mergedAt: view.mergedAt ?? null, closedAt: view.closedAt ?? null, draft: !!view.isDraft, conflict: view.mergeable === "CONFLICTING", state: view.state as "OPEN" | "MERGED" | "CLOSED", ci, ciFail: fail, checks, comments: comments.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)) };
}

// Every repo's PR of each ready, watched ticket. Merged or closed there, its repo is done;
// when every PR is, the ticket follows (merged only if they all merged). New comments on
// any of them go back to the fix stage together, as one review round.
// A PR that conflicts with its base goes back to the fix stage like a review comment does,
// with a note to rebase. Three tries per ticket, then it parks: a conflict the builder can't
// settle is a person's call.
const CONFLICT_TRIES = 3;
// The ref a PR's branch is merged into: origin's default branch, develop when git can't say.
const baseRef = (run: Run, worktree: string) => run(["git", "-C", worktree, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).out.trim() || "origin/develop";
export const conflictNote = (name: string, base: string | null) =>
  `${name} has merge conflicts with ${base ?? "its base branch"}. Rebase this branch on ${base ?? "the base branch"} (git fetch, then git rebase), resolve every conflict keeping both sides' intent, run the affected tests, and push with --force-with-lease. Change nothing else.`;

export function watchPrs(db: Database, o: { dir: string; repo: string; me: string | null; run: Run; now: string; log?: (s: string) => void }) {
  const ids = (db.query(`SELECT DISTINCT t.id FROM tickets t JOIN ticket_repos r ON r.ticket = t.id
    WHERE t.state = 'ready' AND r.pr_watched = 1 AND r.pr_number IS NOT NULL ORDER BY t.id`).all() as { id: number }[]).map((r) => r.id);
  const out: { id: number; event: string }[] = [];
  const drives = leadDrivesBy(db);
  for (const id of ids) {
    if (drives(id)) continue; // where the lead drives, observePrs reads its PRs and the ticket never moves here
    const repos = ticketRepos(db, id).filter((r) => r.pr_number != null);
    const name = (r: TicketRepo) => (repos.length > 1 ? `${r.repo}#${r.pr_number}` : `PR #${r.pr_number}`);
    try {
      // A round whose fixes are pushed gets its replies and summary; one that couldn't post last time tries again.
      closeRound(db, { ticket: id, run: o.run, now: o.now, log: o.log });
      // GitHub first, outside the transaction; a repo merged earlier isn't asked again.
      const prs = repos.map((r) => ({ r, pr: r.merged_at ? null : prComments(o.run, r.repo, r.pr_number!) }));
      db.transaction(() => {
        for (const { r, pr } of prs) if (pr) storePrTimes(db, { repo: r.repo, number: r.pr_number!, ticket: id, ...pr });
        for (const { r, pr } of prs) if (pr?.state === "MERGED") setWork(db, id, { merged_at: o.now }, r.repo);
        // What GitHub says of each PR, for the window's links, and its CI checks for the sidebar's dot.
        for (const { r, pr } of prs) if (pr) setWork(db, id, { pr_state: pr.state === "OPEN" ? (pr.draft ? "draft" : "open") : (pr.state.toLowerCase() as "merged" | "closed"), pr_ci: pr.ci, pr_ci_fail: pr.ciFail }, r.repo);
        for (const { r, pr } of prs) if (pr) storeChecks(db, { ticket: id, repo: r.repo, pr: r.pr_number!, checks: pr.checks, at: o.now });
        const open = prs.filter((p) => p.pr?.state === "OPEN");
        if (!open.length) {
          const all = prs.every((p) => p.r.merged_at || p.pr?.state === "MERGED");
          finishPr(db, { repo: o.repo, id, run: o.run, now: o.now, state: all ? "merged" : "closed", why: "on GitHub", who: "daemon" });
          return out.push({ id, event: all ? "merged" : "closed" });
        }
        for (const p of prs) if (p.pr && p.pr.state !== "OPEN") out.push({ id, event: `${name(p.r)} ${p.pr.state.toLowerCase()}` });
        // New is "not stored yet", not "after the last check": the pr stage moves the check
        // time when it updates the PR, and a comment made during the fix must still count.
        const limit = pushbackLimit((readFactory(o.repo) as any).review);
        const stored: { pr: number; rows: Row[] }[] = [];
        let count = 0;
        for (const { r, pr } of open) {
          const fresh = pr!.comments.filter((c) => c.body.trim() && !fromFactory(c.body));
          setWork(db, id, { pr_checked_at: o.now }, r.repo);
          const rows = storeComments(db, { ticket: id, pr: r.pr_number!, comments: fresh, limit, repo: r.repo, round: () => openRound(db, id, o.now) });
          if (rows.length) stored.push({ pr: r.pr_number!, rows });
          count += rows.length;
        }
        // Conflicts: with no comments this poll, a conflict alone sends the ticket back; with comments, its note rides along.
        const conflicts = open.filter((p) => p.pr!.conflict);
        const tried = conflicts.length ? (db.query("SELECT COUNT(*) AS n FROM ticket_events WHERE ticket = ? AND kind = 'conflict'").get(id) as { n: number }).n : 0;
        if (!count && conflicts.length) {
          const on = conflicts.map((p) => name(p.r)).join(", ");
          // Recovery on: it names the clashing files, tells the builder to merge the base in, and has its own cap.
          const rec = prConflict(db, { repo: o.repo, slug: repos.find((r) => r.lead === 1)?.repo ?? repos[0].repo, id, run: o.run, now: o.now, on,
            worktrees: conflicts.filter((p) => p.r.worktree).map((p) => ({ worktree: p.r.worktree!, base: baseRef(o.run, p.r.worktree!) })) });
          if (rec && "parked" in rec) return void out.push({ id, event: "merge conflicts, parked" });
          const note = rec?.note ?? conflicts.map((p) => conflictNote(name(p.r), null)).join("\n\n");
          const park = rec ? undefined : tried >= CONFLICT_TRIES ? `${on} still conflicts after ${CONFLICT_TRIES} rebase tries` : reviewRoundsLeft(db, o.repo, id) <= 0 ? `merge conflicts on ${on}; away.review_rounds is used up while you're away` : undefined;
          journal(db, { ticket: id, kind: "conflict", text: `${on}: merge conflicts${park ? `; parked: ${park}` : ", sent back to rebase"}`, at: o.now, who: "daemon" });
          reviewBack(db, { dir: o.dir, repo: o.repo, id, run: o.run, now: o.now, park, text: note, heading: `merge conflicts on ${on} · ${o.now.slice(0, 16).replace("T", " ")}` });
          return void out.push({ id, event: `merge conflicts${park ? ", parked" : ""}` });
        }
        if (!count) return;
        // A cheap model proposes a verdict for each; the notes show it, and the fix brief starts from the fix ones.
        for (const s of stored) prejudge(db, { repo: o.repo, ticket: id, rows: s.rows, run: o.run, now: o.now });
        writeBrief(db, { dir: o.dir, ticket: id, round: openRound(db, id, o.now), repo: o.repo, now: o.now });
        const notes = stored.map((s) => commentsNote({ ticket: id, pr: s.pr, rows: s.rows, limit }));
        if (conflicts.length && tried < CONFLICT_TRIES) {
          notes.push(conflicts.map((p) => conflictNote(name(p.r), null)).join("\n\n"));
          journal(db, { ticket: id, kind: "conflict", text: `${conflicts.map((p) => name(p.r)).join(", ")}: merge conflicts, sent back with the comments`, at: o.now, who: "daemon" });
        }
        const on = open.length > 1 ? open.map((p) => name(p.r)).join(", ") : name(open[0].r);
        const park = reviewRoundsLeft(db, o.repo, id) <= 0 ? `${count} new review comment${count > 1 ? "s" : ""} on ${on}; away.review_rounds is used up while you're away` : undefined;
        reviewBack(db, { dir: o.dir, repo: o.repo, id, run: o.run, now: o.now, park, text: notes.join("\n\n"),
          heading: `${count} review comment${count > 1 ? "s" : ""} on ${on} · ${o.now.slice(0, 16).replace("T", " ")}` });
        out.push({ id, event: `${count} comment${count > 1 ? "s" : ""}${park ? ", parked (away)" : ""}` });
      })();
    } catch (e) {
      o.log?.(`factory: #${id}: watching ${repos.map(name).join(", ")}: ${(e as Error).message}`);
    }
  }
  return out;
}

// Whether the lead drives a ticket: its first repo's factory has ticket_lead on. Read once per repo.
export function leadDrivesBy(db: Database) {
  const by = new Map(listRepos(db).map((r) => [r.slug, leadDrives(r.path)]));
  return (ticket: number) => { try { return by.get(ticketRepos(db, ticket)[0].repo) === true; } catch { return false; } };
}

// Tickets whose linked PRs observePrs reads: the lead drives and the ticket isn't settled.
export function observedTickets(db: Database): number[] {
  const drives = leadDrivesBy(db);
  const ids = [...new Set(linkedPrs(db).map((l) => l.ticket))];
  return ids.filter((id) => {
    const t = db.query("SELECT state FROM tickets WHERE id = ?").get(id) as { state: string } | null;
    return t && !["merged", "closed", "cancelled"].includes(t.state) && drives(id);
  }).sort((a, b) => a - b);
}

const kvKey = (id: number, target: string, what: string) => `obs:${what}:${id}:${target}`;
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

// Where the lead drives, linked PRs are observed, not gated: each is read like watchPrs reads one, and
// what it finds goes to the lead as pr-* events. The ticket's state and stage never change here, nothing
// is parked, no fix round is started, and there is no attempt or round cap: the lead decides. One
// exception, on purpose: when every linked PR has merged on GitHub the ticket is settled as merged,
// the same as `factory merge`. Closed PRs are shown (pr_state) but never close the ticket and emit nothing.
// Dedupe is a value in meta per ticket and PR (obs:ci, obs:conflict, obs:merged): an event goes out when
// the value changes to a new red set, a conflict that had cleared, or the first merge.
export function observePrs(db: Database, o: { dir: string; repo: string; run: Run; now: string; log?: (s: string) => void }) {
  const out: { id: number; event: string }[] = [];
  for (const id of observedTickets(db)) {
    const links = linkedPrs(db, id).map((l) => ({ target: l.target, pr: parsePr(l.target) })).filter((l): l is { target: string; pr: { repo: string; number: number } } => !!l.pr);
    try {
      closeRound(db, { ticket: id, run: o.run, now: o.now, log: o.log });
      // GitHub first, outside the transaction; a PR seen merged isn't asked again.
      const seen = links.map((l) => ({ ...l, merged: getMeta(db, kvKey(id, l.target, "merged")) === "1" }));
      const prs = seen.map((l) => ({ ...l, view: l.merged ? null : prComments(o.run, l.pr.repo, l.pr.number) }));
      db.transaction(() => {
        const rows = ticketRepos(db, id);
        const limit = pushbackLimit((readFactory(o.repo) as any).review);
        for (const l of prs) {
          const v = l.view;
          if (!v) continue;
          storePrTimes(db, { repo: l.pr.repo, number: l.pr.number, ticket: id, ...v });
          const row = rows.find((r) => r.repo === l.pr.repo && r.pr_number === l.pr.number);
          if (row) {
            setWork(db, id, { pr_state: v.state === "OPEN" ? (v.draft ? "draft" : "open") : (v.state.toLowerCase() as "merged" | "closed"), pr_ci: v.ci, pr_ci_fail: v.ciFail, ...(v.state === "MERGED" ? { merged_at: o.now } : {}) }, row.repo);
            storeChecks(db, { ticket: id, repo: row.repo, pr: l.pr.number, checks: v.checks, at: o.now });
          }
          if (v.state === "MERGED") {
            setMeta(db, kvKey(id, l.target, "merged"), "1");
            l.merged = true;
            emit(db, { ticket: id, kind: "pr-merged", text: `PR ${l.target} merged on GitHub`, ref: `pr:${l.target}:merged`, at: o.now });
            out.push({ id, event: `${l.target} merged` });
            continue;
          }
          if (v.state !== "OPEN") continue;
          // CI: red is a set of failing checks; a new set (or red again after green) is news.
          const red = v.ci === "fail" ? [...new Set(v.checks.filter((c) => c.state === "fail" && c.name).map((c) => c.name))].sort().join(", ") || "unnamed" : "";
          if (red && red !== getMeta(db, kvKey(id, l.target, "ci"))) {
            emit(db, { ticket: id, kind: "pr-ci-red", text: `CI is red on PR ${l.target}: failing ${red}. Start a babysit run with the log: gh run view --log-failed --repo ${l.pr.repo}, then factory run start ${id} babysitter --step babysit --brief "<the failing log>".`, ref: `pr:${l.target}:ci:${red}`, at: o.now });
            out.push({ id, event: `${l.target} CI red` });
          }
          setMeta(db, kvKey(id, l.target, "ci"), red);
          // Conflict: once per episode.
          const was = getMeta(db, kvKey(id, l.target, "conflict")) === "1";
          if (v.conflict && !was) {
            const base = row?.worktree ? baseRef(o.run, row.worktree) : "its base branch";
            emit(db, { ticket: id, kind: "pr-conflict", text: `PR ${l.target} has merge conflicts with ${base}. Start a builder run to merge ${base} in: factory run start ${id} builder --step merge-base.`, ref: `pr:${l.target}:conflict`, at: o.now });
            out.push({ id, event: `${l.target} conflicts` });
          }
          setMeta(db, kvKey(id, l.target, "conflict"), v.conflict ? "1" : "0");
        }
        // New comments from others on any open PR: stored, prejudged, briefed, told to the lead as one event.
        const stored: { target: string; rows: Row[] }[] = [];
        for (const l of prs) {
          if (l.view?.state !== "OPEN") continue;
          const row = rows.find((r) => r.repo === l.pr.repo && r.pr_number === l.pr.number);
          const fresh = l.view.comments.filter((c) => c.body.trim() && !fromFactory(c.body));
          if (row) setWork(db, id, { pr_checked_at: o.now }, row.repo);
          const added = storeComments(db, { ticket: id, pr: l.pr.number, comments: fresh, limit, repo: l.pr.repo, round: () => openRound(db, id, o.now) });
          if (added.length) stored.push({ target: l.target, rows: added });
        }
        const count = stored.reduce((n, s) => n + s.rows.length, 0);
        if (count) {
          for (const s of stored) prejudge(db, { repo: o.repo, ticket: id, rows: s.rows, run: o.run, now: o.now });
          const round = openRound(db, id, o.now);
          mkdirSync(join(o.dir, "tickets", String(id)), { recursive: true });
          writeBrief(db, { dir: o.dir, ticket: id, round, repo: o.repo, now: o.now });
          const brief = join(o.dir, "tickets", String(id), `REVIEW-ROUND-${round}.md`);
          const verdicts = stored.flatMap((s) => s.rows).map((c) => `C${c.n} ${c.suggested ?? "unjudged"}`).join(", ");
          const on = [...new Set(stored.map((s) => s.target))].join(", ");
          emit(db, { ticket: id, kind: "pr-comments", text: `${plural(count, "new review comment")} on ${on} (prejudged: ${verdicts}). Brief: ${brief}. Read it, then start a babysit run: factory run start ${id} babysitter --step babysit --brief "work from ${brief}".`, ref: `pr:${on}:comments:round-${round}`, at: o.now });
          out.push({ id, event: plural(count, "comment") });
        }
        // Every linked PR merged: a GitHub merge counts like `factory merge`.
        if (prs.length && prs.every((l) => l.merged)) {
          finishPr(db, { repo: o.repo, id, run: o.run, now: o.now, state: "merged", why: "on GitHub", who: "daemon" });
          out.push({ id, event: "merged" });
        }
      })();
    } catch (e) {
      o.log?.(`factory: #${id}: observing ${links.map((l) => l.target).join(", ")}: ${(e as Error).message}`);
    }
  }
  return out;
}
