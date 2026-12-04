// Record-based metrics (plan Phase 4): cost, attention, quality and stuck time, computed from the
// rows the daemon and you left (sessions, usage, decisions, asks, questions, comments, ci_checks,
// ticket_events, ticket_links), never from parsing what the daemon's decisions say. metrics.ts adds
// the result to each range as `records`. Everything is over the window [from, to).
//
// Definitions
//  cost        usage.usd in the window, summed per ticket, per step (sessions.stage; 'other' with no
//              session) and per PR: the cost of tickets with at least one linked PR, divided by those
//              tickets' PR count (ticket_links kind 'pr' and ticket_repos.pr_number, each PR once).
//  attention   your actions in the window per ticket merged in it (tickets.state = 'merged', at the lead
//              repo's merged_at, else updated_at). Actions = decisions who = 'you' + asks from you
//              (`factory msg`). Answers you gave to questions are listed apart: the answering command
//              also writes a decision, so adding them would count one act twice.
//  quality     first_ci_green: of the PRs first polled in the window, the share whose first finished poll
//              (no check running) had no failure. comments_per_pr: review comments stored in the window
//              per PR seen (polled or commented). babysit: sessions started in the window whose agent or
//              stage is babysitter/babysit, per active ticket. conflicts: journal events 'pr-conflict' and
//              the legacy 'conflict', per active ticket. reverted: merged tickets of the window with
//              tickets.reverted_by set (the field the revert rate reads).
//              Active ticket = one with a run started in the window.
//  stuck       A ticket's span runs from its first run's start to now (to its last update once merged or
//              closed), clipped to the window. Busy time is the union of its runs (sessions, the lead's
//              included; an open one lasts to `to`) and of the cover each action by you gets: ACTION_COVER_MIN
//              minutes from the action. Stuck minutes = span minus busy time: time with no live run and no
//              lead or you action. A 30-minute gap between two runs with nothing in it is 30 stuck minutes.
import type { Database } from "bun:sqlite";

export const ACTION_COVER_MIN = 60;
const MIN = 60_000;
const round = (n: number, d = 2) => +n.toFixed(d);
const share = (n: number, of: number, d = 2) => (of ? round(n / of, d) : null);
const tableExists = (db: Database, name: string) => !!db.query("SELECT 1 FROM sqlite_master WHERE name = ?").get(name);

type Win = { a: string; b: string };

function prsOf(db: Database): Map<number, Set<string>> {
  const out = new Map<number, Set<string>>();
  const add = (t: number, k: string) => out.set(t, (out.get(t) ?? new Set()).add(k));
  for (const r of db.query("SELECT ticket, repo, pr_number FROM ticket_repos WHERE pr_number IS NOT NULL").all() as { ticket: number; repo: string; pr_number: number }[]) add(r.ticket, `${r.repo}#${r.pr_number}`);
  if (tableExists(db, "ticket_links")) for (const r of db.query("SELECT ticket, target FROM ticket_links WHERE kind = 'pr'").all() as { ticket: number; target: string }[]) add(r.ticket, r.target);
  return out;
}

export function costMetrics(db: Database, w: Win) {
  const per = db.query("SELECT ticket, SUM(usd) AS usd FROM usage WHERE at >= ? AND at < ? GROUP BY ticket ORDER BY usd DESC").all(w.a, w.b) as { ticket: number; usd: number }[];
  const prs = prsOf(db);
  const byStep = db.query(`SELECT COALESCE(s.stage, 'other') AS name, SUM(u.usd) AS usd FROM usage u LEFT JOIN sessions s ON s.id = u.session
    WHERE u.at >= ? AND u.at < ? GROUP BY name ORDER BY usd DESC`).all(w.a, w.b) as { name: string; usd: number }[];
  const withPr = per.filter((p) => prs.get(p.ticket)?.size);
  const nPrs = withPr.reduce((n, p) => n + prs.get(p.ticket)!.size, 0);
  return {
    total_usd: round(per.reduce((n, p) => n + p.usd, 0)),
    per_ticket: per.slice(0, 10).map((p) => ({ ticket: p.ticket, usd: round(p.usd), prs: prs.get(p.ticket)?.size ?? 0 })),
    per_step: byStep.map((s) => ({ name: s.name, usd: round(s.usd) })),
    per_pr_usd: nPrs ? round(withPr.reduce((n, p) => n + p.usd, 0) / nPrs) : null,
    prs: nPrs,
  };
}

export function attentionMetrics(db: Database, w: Win) {
  const one = (sql: string, ...a: string[]) => (db.query(sql).get(...a) as { n: number }).n;
  const merged = one(`SELECT COUNT(*) AS n FROM ticket_lead WHERE state = 'merged' AND COALESCE(merged_at, updated_at) >= ? AND COALESCE(merged_at, updated_at) < ?`, w.a, w.b);
  const decisions = one("SELECT COUNT(*) AS n FROM decisions WHERE who = 'you' AND at >= ? AND at < ?", w.a, w.b);
  const messages = one("SELECT COUNT(*) AS n FROM asks WHERE from_agent = 'you' AND at >= ? AND at < ?", w.a, w.b);
  const answers = one("SELECT COUNT(*) AS n FROM questions WHERE answered_by = 'you' AND answered_at >= ? AND answered_at < ?", w.a, w.b);
  const actions = decisions + messages;
  return { merged, actions, decisions, messages, answers, per_merged: share(actions, merged, 1) };
}

// First poll of each PR that finished (no check running, some check with a result), green when none failed.
function firstCi(db: Database, w: Win) {
  const rows = db.query("SELECT ticket, repo, pr, conclusion, at FROM ci_checks ORDER BY at, id").all() as { ticket: number; repo: string; pr: number; conclusion: string; at: string }[];
  const prs = new Map<string, { first: string; polls: Map<string, string[]> }>();
  for (const r of rows) {
    const k = `${r.ticket}/${r.repo}/${r.pr}`;
    const e = prs.get(k) ?? { first: r.at, polls: new Map() };
    e.polls.set(r.at, [...(e.polls.get(r.at) ?? []), r.conclusion]);
    prs.set(k, e);
  }
  const seen: string[] = [];
  let green = 0, decided = 0;
  for (const [k, e] of prs) {
    if (e.first < w.a || e.first >= w.b) continue;
    seen.push(k);
    const done = [...e.polls.values()].find((cs) => !cs.includes("running") && cs.some((c) => c !== "none"));
    if (!done) continue;
    decided++;
    if (!done.includes("fail")) green++;
  }
  return { green, decided, seen };
}

export function qualityMetrics(db: Database, w: Win) {
  const ci = firstCi(db, w);
  const commented = db.query("SELECT DISTINCT ticket, pr FROM comments WHERE at >= ? AND at < ?").all(w.a, w.b) as { ticket: number; pr: number }[];
  const comments = (db.query("SELECT COUNT(*) AS n FROM comments WHERE at >= ? AND at < ?").get(w.a, w.b) as { n: number }).n;
  const prCount = new Set([...ci.seen.map((k) => k.replace(/^(\d+)\/.*\/(\d+)$/, "$1#$2")), ...commented.map((c) => `${c.ticket}#${c.pr}`)]).size;
  const active = (db.query("SELECT COUNT(DISTINCT ticket) AS n FROM sessions WHERE started_at >= ? AND started_at < ?").get(w.a, w.b) as { n: number }).n;
  const babysit = (db.query("SELECT COUNT(*) AS n FROM sessions WHERE started_at >= ? AND started_at < ? AND (agent IN ('babysitter', 'babysit') OR stage IN ('babysitter', 'babysit'))").get(w.a, w.b) as { n: number }).n;
  const conflicts = (db.query("SELECT COUNT(*) AS n FROM ticket_events WHERE kind IN ('pr-conflict', 'conflict') AND at >= ? AND at < ?").get(w.a, w.b) as { n: number }).n;
  const m = db.query(`SELECT COUNT(*) AS merged, COALESCE(SUM(reverted_by IS NOT NULL), 0) AS reverted FROM ticket_lead
    WHERE state = 'merged' AND COALESCE(merged_at, updated_at) >= ? AND COALESCE(merged_at, updated_at) < ?`).get(w.a, w.b) as { merged: number; reverted: number };
  return {
    prs: prCount,
    first_ci_green: share(ci.green, ci.decided, 3), first_ci_prs: ci.decided,
    comments, comments_per_pr: share(comments, prCount),
    active_tickets: active,
    babysit_runs: babysit, babysit_per_ticket: share(babysit, active),
    conflicts, conflicts_per_ticket: share(conflicts, active),
    merged: m.merged, reverted: m.reverted,
  };
}

// Length of the union of intervals [start, end), in ms.
export function unionMs(xs: [number, number][]) {
  let total = 0, end = -Infinity, start = 0;
  for (const [s, e] of [...xs].filter(([s, e]) => e > s).sort((p, q) => p[0] - q[0])) {
    if (s > end) { if (end > start) total += end - start; start = s; end = e; }
    else if (e > end) end = e;
  }
  return total + (end > start ? end - start : 0);
}

export function stuckMetrics(db: Database, w: Win) {
  const lo = Date.parse(w.a), hi = Date.parse(w.b);
  const ms = (t: string | null, fallback: number) => (t ? Date.parse(t) : fallback);
  const tickets = db.query(`SELECT t.id, t.title, t.state, t.updated_at FROM tickets t
    WHERE EXISTS (SELECT 1 FROM sessions s WHERE s.ticket = t.id AND s.started_at < ?)`).all(w.b) as { id: number; title: string; state: string; updated_at: string }[];
  const out: { ticket: number; title: string; minutes: number }[] = [];
  for (const t of tickets) {
    const runs = (db.query("SELECT started_at, ended_at FROM sessions WHERE ticket = ?").all(t.id) as { started_at: string; ended_at: string | null }[])
      .map((s) => [Date.parse(s.started_at), ms(s.ended_at, hi)] as [number, number]);
    const first = Math.min(...runs.map((r) => r[0]));
    const settled = t.state === "merged" || t.state === "closed";
    const span: [number, number] = [Math.max(lo, first), Math.min(hi, settled ? Date.parse(t.updated_at) : hi)];
    if (span[1] <= span[0]) continue;
    const acts = (db.query("SELECT at FROM decisions WHERE ticket = ? AND who = 'you'").all(t.id) as { at: string }[]).map((d) => [Date.parse(d.at), Date.parse(d.at) + ACTION_COVER_MIN * MIN] as [number, number]);
    const busy = [...runs, ...acts].map(([s, e]) => [Math.max(s, span[0]), Math.min(e, span[1])] as [number, number]);
    out.push({ ticket: t.id, title: t.title, minutes: Math.round((span[1] - span[0] - unionMs(busy)) / MIN) });
  }
  out.sort((a, b) => b.minutes - a.minutes || a.ticket - b.ticket);
  return { tickets: out.length, total_min: out.reduce((n, x) => n + x.minutes, 0), per_ticket: out.filter((x) => x.minutes > 0).slice(0, 10) };
}

export function recordMetrics(db: Database, from: Date, to: Date) {
  const w = { a: from.toISOString(), b: to.toISOString() };
  return { cost: costMetrics(db, w), attention: attentionMetrics(db, w), quality: qualityMetrics(db, w), stuck: stuckMetrics(db, w) };
}
