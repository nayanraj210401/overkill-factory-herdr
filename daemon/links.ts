// PR links: which PRs belong to a ticket. Nothing goes in PR bodies or commit messages; the daemon
// links a PR when its head branch is the ticket's worktree branch (whoever opened it), or when a run
// of the ticket ran `gh pr create` (any repo, any branch), and you can link one by hand. Where the
// ticket lead drives (lead.ts), these passes run; elsewhere the old engine (tryPr) owns PR numbers.
import type { Database } from "bun:sqlite";
import { listRepos, ticketRepos } from "./db.ts";
import { emit } from "./events.ts";
import { leadDrives } from "./lead.ts";
import { readPrSync } from "./prsync.ts";

export type LinkBy = "branch" | "gh-pr-create" | "you";
export type PrLink = { ticket: number; kind: "pr"; target: string; by: LinkBy; at: string };

export const target = (repo: string, number: number) => `${repo}#${number}`;

// `owner/repo#12` or a PR URL, as {repo, number}.
export function parsePr(text: string): { repo: string; number: number } | null {
  const m = text.trim().match(/^(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)(?:#|\/pull\/)(\d+)\/?$/);
  return m ? { repo: m[1], number: Number(m[2]) } : null;
}

const WHY: Record<LinkBy, string> = { branch: "opened from its branch", "gh-pr-create": "opened by a run", you: "linked by you" };

// Links a PR to a ticket. Idempotent: returns true only when the link is new, and only then emits.
// A PR in a repo the ticket works in, whose row has no PR yet, also becomes that row's PR
// (watched), so the window shows it. The ticket's state is never changed.
export function linkPr(db: Database, o: { ticket: number; repo: string; number: number; by: LinkBy; now: string; why?: string }): boolean {
  const t = target(o.repo, o.number);
  // You unlinked it: the daemon's passes leave it alone; only you can link it again.
  if (o.by === "you") db.query("DELETE FROM ticket_links WHERE ticket = ? AND kind = 'pr-unlinked' AND target = ?").run(o.ticket, t);
  else if (db.query("SELECT 1 FROM ticket_links WHERE ticket = ? AND kind = 'pr-unlinked' AND target = ?").get(o.ticket, t)) return false;
  const r = db.query("INSERT OR IGNORE INTO ticket_links (ticket, kind, target, by, at) VALUES (?, 'pr', ?, ?, ?)").run(o.ticket, t, o.by, o.now);
  if (!r.changes) return false;
  db.query("UPDATE ticket_repos SET pr_number = ?, pr_watched = 1 WHERE ticket = ? AND repo = ? AND pr_number IS NULL").run(o.number, o.ticket, o.repo);
  emit(db, { ticket: o.ticket, kind: "pr-linked", text: `PR ${t} linked (${o.why ?? WHY[o.by]})`, ref: `pr:${t}`, at: o.now });
  return true;
}

// Removes a link and remembers that you did (kind 'pr-unlinked'), so the next tick doesn't link it again.
export function unlinkPr(db: Database, ticket: number, tgt: string, now = new Date().toISOString()): boolean {
  const gone = db.query("DELETE FROM ticket_links WHERE ticket = ? AND kind = 'pr' AND target = ?").run(ticket, tgt).changes > 0;
  if (gone) db.query("INSERT OR IGNORE INTO ticket_links (ticket, kind, target, by, at) VALUES (?, 'pr-unlinked', ?, 'you', ?)").run(ticket, tgt, now);
  return gone;
}

export function linkedPrs(db: Database, ticket?: number): PrLink[] {
  return db.query(`SELECT ticket, kind, target, by, at FROM ticket_links WHERE kind = 'pr' ${ticket != null ? "AND ticket = ?" : ""} ORDER BY at, target`)
    .all(...(ticket != null ? [ticket] : [])) as PrLink[];
}

// The repo directories where the lead drives, by slug; a ticket's lead repo decides for its tickets.
const driving = (db: Database) => new Map(listRepos(db).map((r) => [r.slug, leadDrives(r.path)]));
const ticketDrives = (db: Database, ticket: number, drives: Map<string, boolean>) => {
  try { return drives.get(ticketRepos(db, ticket)[0].repo) === true; } catch { return false; }
};

// An open PR whose head branch is a ticket's worktree branch, from the last PR sync. Returns the new links.
export function linkFromPrSync(db: Database, now: string): number {
  const prs = readPrSync(db)?.prs ?? [];
  if (!prs.length) return 0;
  const drives = driving(db);
  let n = 0;
  const rows = db.query("SELECT ticket, repo, branch FROM ticket_repos WHERE branch IS NOT NULL").all() as { ticket: number; repo: string; branch: string }[];
  for (const w of rows) {
    if (!drives.get(w.repo)) continue;
    for (const p of prs) {
      if (p.repo !== w.repo || p.branch !== w.branch) continue;
      if (linkPr(db, { ticket: w.ticket, repo: p.repo, number: p.number, by: "branch", now, why: `opened from branch ${w.branch}` })) n++;
    }
  }
  return n;
}

// PRs a run's `gh pr create` printed (toolcalls.ts): the repo and number come from that URL.
export function linkFromToolCalls(db: Database, now: string): number {
  const rows = db.query("SELECT ticket, pr FROM tool_calls WHERE pr IS NOT NULL ORDER BY at, rowid").all() as { ticket: number; pr: string }[];
  if (!rows.length) return 0;
  const drives = driving(db);
  let n = 0;
  for (const c of rows) {
    const pr = parsePr(c.pr);
    if (!pr || !db.query("SELECT 1 FROM tickets WHERE id = ?").get(c.ticket) || !ticketDrives(db, c.ticket, drives)) continue;
    if (linkPr(db, { ticket: c.ticket, ...pr, by: "gh-pr-create", now })) n++;
  }
  return n;
}
