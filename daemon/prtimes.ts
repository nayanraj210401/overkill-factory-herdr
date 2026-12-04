// PR times (pr_times): when each PR was opened, merged and closed, by GitHub's own clock where the
// daemon has read the PR (watchPrs, observePrs: one `gh pr view`), else by the decision strings of
// before ('opened PR #n', 'merged PR #n'). The Metrics page counts PRs from here, so a PR an agent
// opened with `gh pr create` or one merged on GitHub shows, with or without a lead.
import type { Database } from "bun:sqlite";

// GitHub says "no time" as null, "" or the year-1 date, depending on the gh version.
export const ghTime = (t: unknown): string | null => (typeof t === "string" && t && Date.parse(t) > Date.parse("2000-01-01") ? t : null);

// A read of one PR. GitHub's times overwrite whatever the backfill wrote; a PR the backfill filed
// under 'unknown' (a ticket with no repo row) is replaced by this one, which knows the repo.
export function storePrTimes(db: Database, o: { repo: string; number: number; ticket: number | null; createdAt: unknown; mergedAt: unknown; closedAt: unknown }) {
  db.query("DELETE FROM pr_times WHERE repo = 'unknown' AND number = ? AND ticket IS ?").run(o.number, o.ticket);
  db.query(`INSERT INTO pr_times (repo, number, ticket, created_at, merged_at, closed_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(repo, number) DO UPDATE SET ticket = COALESCE(excluded.ticket, ticket), created_at = COALESCE(excluded.created_at, created_at), merged_at = excluded.merged_at, closed_at = excluded.closed_at`)
    .run(o.repo, o.number, o.ticket, ghTime(o.createdAt), ghTime(o.mergedAt), ghTime(o.closedAt));
}

// History from the decision strings, so PRs from before pr_times keep counting: 'opened PR #n'
// (the daemon's) is the open time, 'merged PR #n' (yours, or the daemon's "on GitHub") the merge
// time. Idempotent, and never overwrites a time already there. Calls no gh.
export function backfillPrTimes(db: Database) {
  db.query(`INSERT INTO pr_times (repo, number, ticket, created_at, merged_at)
    SELECT x.repo, x.n, x.ticket, MIN(x.opened), MIN(x.merged) FROM (
      SELECT d.ticket, COALESCE((SELECT r.repo FROM ticket_repos r WHERE r.ticket = d.ticket AND r.lead = 1), 'unknown') AS repo,
        CAST(substr(d.what, 12) AS INTEGER) AS n,
        CASE WHEN d.what LIKE 'opened PR #%' THEN d.at END AS opened, CASE WHEN d.what LIKE 'merged PR #%' THEN d.at END AS merged
      FROM decisions d WHERE (d.who = 'daemon' AND d.what LIKE 'opened PR #%') OR d.what LIKE 'merged PR #%') x
    WHERE x.n > 0 AND NOT EXISTS (SELECT 1 FROM pr_times p WHERE p.ticket = x.ticket AND p.number = x.n AND p.repo != x.repo)
    GROUP BY x.repo, x.n
    ON CONFLICT(repo, number) DO UPDATE SET created_at = COALESCE(created_at, excluded.created_at), merged_at = COALESCE(merged_at, excluded.merged_at)`).run();
}

// One row per ticket from its PRs: first opened, last merged, and whether it counts as merged.
// A ticket is merged when it has a merged PR and every PR that wasn't closed unmerged merged
// (a multi-PR ticket is not merged until its last PR is).
export const TICKET_PRS = `SELECT ticket, MIN(created_at) AS pr_at, MAX(merged_at) AS merged_at,
    (SUM(merged_at IS NOT NULL) > 0 AND SUM(merged_at IS NULL AND closed_at IS NULL) = 0) AS is_merged
  FROM pr_times WHERE ticket IS NOT NULL GROUP BY ticket`;
