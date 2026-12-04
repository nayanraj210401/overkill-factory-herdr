// The numbers Home and the status bar show that aren't plain sums: the plan meters,
// human interactions per PR, and the revert rate.
import type { Database } from "bun:sqlite";
import { getMeta, leadRepo, setMeta } from "./db.ts";
import { agreementMetrics } from "./agreement.ts";
import { reviewMetrics } from "./review-outcomes.ts";
import type { Run } from "./runner.ts";
import { planFile, readPlan, usedNow } from "./planline.ts";
import { readAccount } from "./account.ts";
import { parseTokens } from "../lib/model.js";
import { ticketCi, ticketMetric } from "./learner.ts";
import { globalSpend } from "./global-usage.ts";
import { factoryHome } from "./globals.ts";
import { recordMetrics } from "./records.ts";
import { backfillPrTimes, TICKET_PRS } from "./prtimes.ts";

const HOUR = 3_600_000;

// The plan meters. First choice: Claude Code's own reading of your account's 5-hour and
// weekly windows, which every factory agent's status line saves to <FACTORY_HOME>/plan.json
// (daemon/planline.ts); a window past its reset reads 0. Without one, the old estimate:
// this factory's tokens in the last 5 hours and 7 days against the limits
// `factory plan 20M 400M` keeps in meta (your sessions outside the factory unseen).
export function planMeters(db: Database, now: Date) {
  const r = readPlan(planFile());
  const five = usedNow(r?.five_hour, now);
  const week = usedNow(r?.seven_day, now);
  const est = estimatedMeters(db, now);
  const source = five != null ? "claude" : limitsSet(db) ? "estimate" : "none";
  return { window_5h: five ?? est.window_5h, week: week ?? est.week, source, as_of: source === "claude" ? r!.at : null };
}

// The plan's limits in tokens, 0 where none is set: what a fraction of a window is worth.
export const planLimits = (db: Database) => ({
  five_hour: Number(getMeta(db, "plan_5h") ?? 0) || tokenCount(readAccount().plan?.limits?.five_hour),
  week: Number(getMeta(db, "plan_week") ?? 0) || tokenCount(readAccount().plan?.limits?.week),
});

// Whether the meters have anything to go on: a reading, or limits set by hand.
export const planKnown = (db: Database) => Boolean(readPlan(planFile())?.five_hour) || limitsSet(db);

// Limits for the estimate: `factory plan` (this factory), else config.yaml's plan.limits (the account).
const tokenCount = (v: unknown) => (typeof v === "number" ? v : parseTokens(String(v ?? ""))) || 0;
const limitsSet = (db: Database) => Number(getMeta(db, "plan_5h") ?? 0) > 0 || tokenCount(readAccount().plan?.limits?.five_hour) > 0;

function estimatedMeters(db: Database, now: Date) {
  const used = (ms: number) => (db.query("SELECT SUM(input + cache_write_5m + cache_write_1h + output) AS n FROM usage WHERE at >= ?")
    .get(new Date(now.getTime() - ms).toISOString()) as { n: number | null }).n ?? 0;
  const own = readAccount().plan?.limits;
  const fallback: Record<string, unknown> = { plan_5h: own?.five_hour, plan_week: own?.week };
  const frac = (key: string, ms: number) => {
    const limit = Number(getMeta(db, key) ?? 0) || tokenCount(fallback[key]);
    return limit > 0 ? +(used(ms) / limit).toFixed(3) : 0;
  };
  return { window_5h: frac("plan_5h", 5 * HOUR), week: frac("plan_week", 7 * 24 * HOUR) };
}

// Times you stepped in before a ticket's PR opened: answers, budgets, pauses, send-backs.
// Adding the ticket and merging it are the expected touchpoints, so they don't count.
export function interactionsBefore(db: Database, ticket: number, at: string) {
  return (db.query(`SELECT COUNT(*) AS n FROM decisions WHERE ticket = ? AND who = 'you' AND at <= ?
      AND what NOT LIKE 'added %' AND what NOT LIKE 'merged PR %'`).get(ticket, at) as { n: number }).n;
}

// Of the factory PRs merged in the last 30 days, the share a later merged PR reverted.
export function revertRate(db: Database, now: Date) {
  const since = new Date(now.getTime() - 30 * 24 * HOUR).toISOString();
  backfillPrTimes(db);
  const r = db.query(`SELECT COUNT(*) AS merged, SUM(t.reverted_by IS NOT NULL) AS reverted FROM tickets t JOIN (${TICKET_PRS}) p ON p.ticket = t.id
    WHERE t.state = 'merged' AND p.is_merged AND p.merged_at >= ?`)
    .get(since) as { merged: number; reverted: number | null };
  return r.merged ? +((r.reverted ?? 0) / r.merged).toFixed(3) : 0;
}

// GitHub's Revert button opens a PR titled `Revert "…"` whose body says
// "Reverts owner/repo#123". The daemon looks every 10 minutes.
export function findReverts(db: Database, o: { repo: string; run: Run; now: string }) {
  const merged = db.query("SELECT id, pr_number FROM ticket_lead WHERE state = 'merged' AND pr_number IS NOT NULL AND reverted_by IS NULL").all() as { id: number; pr_number: number }[];
  if (!merged.length || o.repo === "unknown") return [];
  const r = o.run(["gh", "pr", "list", "--repo", o.repo, "--state", "merged", "--search", "Revert in:title", "--json", "number,body", "--limit", "100"]);
  if (r.code !== 0) throw new Error(`gh pr list failed: ${r.out.slice(0, 200)}`);
  const reverts = JSON.parse(r.out) as { number: number; body: string }[];
  const found: number[] = [];
  for (const t of merged) {
    const by = reverts.find((p) => new RegExp(`\\bReverts\\s+${o.repo.replace(/[.]/g, "\\.")}#${t.pr_number}\\b`, "i").test(p.body ?? ""));
    if (!by) continue;
    db.query("UPDATE tickets SET reverted_by = ? WHERE id = ?").run(by.number, t.id);
    db.query("INSERT INTO decisions (ticket, who, what, at) VALUES (?, 'daemon', ?, ?)").run(t.id, `PR #${t.pr_number} was reverted by #${by.number}`, o.now);
    found.push(t.id);
  }
  return found;
}

export function setPlan(db: Database, fiveHour: number, week: number) {
  setMeta(db, "plan_5h", String(fiveHour));
  setMeta(db, "plan_week", String(week));
}

// metrics.json, beside status.json: the Metrics page's numbers for the last 7 and 30
// days, each against the period before it. Pickup is a ticket's first stage. Throughput is
// repo-agent ticket work: the maintainer's factory requests (blueprint 'factory') are left out.
const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const round = (n: number, d = 2) => +n.toFixed(d);

function period(db: Database, from: Date, to: Date) {
  const [a, b] = [from.toISOString(), to.toISOString()];
  // From pr_times (GitHub's times, else the decisions' for history): a ticket opened its PR at its
  // first PR's creation and merged when its last PR did, once every PR (but those closed unmerged) had.
  const opened = db.query(`SELECT p.ticket, p.pr_at AS at, (SELECT MIN(started_at) FROM stages s WHERE s.ticket = p.ticket) AS began,
      (SELECT COALESCE(SUM(usd), 0) FROM usage u WHERE u.ticket = p.ticket) AS usd
    FROM (${TICKET_PRS}) p JOIN tickets t ON t.id = p.ticket WHERE t.blueprint != 'factory' AND p.pr_at >= ? AND p.pr_at < ?`).all(a, b) as { ticket: number; at: string; began: string | null; usd: number }[];
  const merged = db.query(`SELECT p.ticket, p.merged_at AS at, (SELECT MIN(started_at) FROM stages s WHERE s.ticket = p.ticket) AS began,
      p.pr_at, t.blueprint, t.reverted_by, t.retries
    FROM (${TICKET_PRS}) p JOIN tickets t ON t.id = p.ticket WHERE t.blueprint != 'factory' AND p.is_merged AND p.merged_at >= ? AND p.merged_at < ?`).all(a, b) as
    { ticket: number; at: string; began: string | null; pr_at: string | null; blueprint: string; reverted_by: number | null; retries: number }[];
  const mins = (x: string | null, y: string | null) => (x && y ? (Date.parse(y) - Date.parse(x)) / 60000 : null);
  const some = (xs: (number | null)[]) => xs.filter((x): x is number => x != null);
  return {
    opened, merged,
    time_to_pr_min: Math.round(median(some(opened.map((o) => mins(o.began, o.at))))),
    cost_per_pr_usd: round(mean(opened.map((o) => o.usd))),
    interactions_per_pr: round(mean(opened.map((o) => interactionsBefore(db, o.ticket, o.at))), 1),
    revert_rate: merged.length ? round(merged.filter((m) => m.reverted_by != null).length / merged.length, 3) : 0,
    cycle: {
      pickup_to_pr_min: Math.round(median(some(merged.map((m) => mins(m.began, m.pr_at))))),
      pr_to_merge_min: Math.round(median(some(merged.map((m) => mins(m.pr_at, m.at))))),
      pickup_to_merge_min: Math.round(median(some(merged.map((m) => mins(m.began, m.at))))),
    },
  };
}

// Spend per day split by a key (an agent, a model): one series per key, a day without spend 0.
function spendSeries(db: Database, keyExpr: string, from: Date, dates: string[]) {
  const rows = db.query(`SELECT ${keyExpr} AS k, substr(u.at, 1, 10) AS day, SUM(u.usd) AS usd FROM usage u LEFT JOIN sessions s ON s.id = u.session
    WHERE u.at >= ? GROUP BY k, day`).all(from.toISOString()) as { k: string; day: string; usd: number }[];
  return [...new Set(rows.map((r) => r.k))].sort().map((k) => ({ name: k, values: dates.map((d) => round(rows.find((r) => r.k === k && r.day === d)?.usd ?? 0)) }));
}

// Review pressure and CI of one ticket's PR. comments: every stored review comment; change_requests:
// the reviews that asked for changes; rounds: fix rounds run. ci: 1 when the latest poll of every
// PR had all checks passing, 0 when one failed, null with no checks or still running.
export function prQuality(db: Database, ticket: number) {
  const one = (sql: string) => (db.query(sql).get(ticket) as { n: number }).n;
  return {
    comments: one("SELECT COUNT(*) AS n FROM comments WHERE ticket = ?"),
    change_requests: one("SELECT COUNT(*) AS n FROM comments WHERE ticket = ? AND place = 'changes requested'"),
    rounds: one("SELECT COUNT(*) AS n FROM review_rounds WHERE ticket = ?"),
    ci: ticketCi(db, ticket),
    tool_calls: one("SELECT COUNT(*) AS n FROM tool_calls WHERE ticket = ?"),
    tool_errors: one("SELECT COALESCE(SUM(error), 0) AS n FROM tool_calls WHERE ticket = ?"),
    tool_output_kb: round(one("SELECT COALESCE(SUM(output_bytes), 0) AS n FROM tool_calls WHERE ticket = ?") / 1024, 1),
  };
}

// What tool outputs added to the context each day, in KB.
function toolKbPerDay(db: Database, from: Date, dates: string[]) {
  const rows = db.query("SELECT substr(at, 1, 10) AS day, SUM(output_bytes) AS b FROM tool_calls WHERE at >= ? GROUP BY day").all(from.toISOString()) as { day: string; b: number }[];
  return dates.map((d) => round((rows.find((r) => r.day === d)?.b ?? 0) / 1024, 1));
}

// Tool calls per day by tool (toolcalls.ts): one series per tool, a day without calls 0.
function toolSeries(db: Database, from: Date, dates: string[]) {
  const rows = db.query("SELECT tool AS k, substr(at, 1, 10) AS day, COUNT(*) AS n FROM tool_calls WHERE at >= ? GROUP BY k, day").all(from.toISOString()) as { k: string; day: string; n: number }[];
  return [...new Set(rows.map((r) => r.k))].sort().map((k) => ({ name: k, values: dates.map((d) => rows.find((r) => r.k === k && r.day === d)?.n ?? 0) }));
}
const orNull = (xs: number[], f: (xs: number[]) => number) => (xs.length ? f(xs) : null);

// The learning target's mean over merged work tickets (the factory's own requests left out),
// null with none to measure.
function targetMean(db: Database, target: string, merged: { ticket: number; blueprint: string }[]) {
  const xs = merged.filter((m) => m.blueprint !== "factory").map((m) => ticketMetric(db, m.ticket, target)).filter((x): x is number => x != null);
  return xs.length ? round(mean(xs)) : null;
}

// The PRs opened or merged in range, worst first (reverted, CI failed, most comments), up to 15.
function recentPrs(db: Database, xs: { ticket: number }[], q: Map<number, ReturnType<typeof prQuality>>) {
  const ids = [...new Set(xs.map((x) => x.ticket))];
  const rows = ids.map((id) => {
    const t = db.query("SELECT id, title, blueprint, pr_number, retries, reverted_by FROM ticket_lead WHERE id = ?").get(id) as { id: number; title: string; blueprint: string; pr_number: number | null; retries: number; reverted_by: number | null } | null;
    const x = q.get(id)!;
    return t && { ticket: t.id, pr: t.pr_number, title: t.title, blueprint: t.blueprint, comments: x.comments, change_requests: x.change_requests, rounds: x.rounds, ci_pass: x.ci == null ? null : x.ci === 1, first_try: !t.retries, reverted: t.reverted_by != null };
  }).filter((r): r is NonNullable<typeof r> => !!r);
  const bad = (r: (typeof rows)[number]) => (r.reverted ? 4e6 : 0) + (r.ci_pass === false ? 2e6 : 0) + r.comments;
  return rows.sort((a, b) => bad(b) - bad(a) || b.ticket - a.ticket).slice(0, 15);
}

// tokenCap: the day's input-token cap (budget.per_day), drawn as a level on the tokens chart.
// target: learn.target, whose daily mean the Learning tab draws.
export function buildMetrics(db: Database, now = new Date(), tokenCap: number | null = null, target = "cost_per_pr") {
  backfillPrTimes(db);
  const day = 86_400_000;
  const ranges: Record<string, unknown> = {};
  for (const days of [7, 30]) {
    const from = new Date(now.getTime() - days * day);
    const cur = period(db, from, now);
    const prev = period(db, new Date(from.getTime() - days * day), from);
    const dates = Array.from({ length: days }, (_, i) => new Date(from.getTime() + (i + 1) * day).toISOString().slice(0, 10));
    const onDay = (at: string) => at.slice(0, 10);
    const spend = db.query(`SELECT substr(u.at, 1, 10) AS day, SUM(u.usd) AS usd FROM usage u WHERE u.at >= ? GROUP BY day`).all(from.toISOString()) as { day: string; usd: number }[];
    const tokens = db.query(`SELECT substr(at, 1, 10) AS day, SUM(input + cache_write_5m + cache_write_1h) AS n FROM usage WHERE at >= ? GROUP BY day`).all(from.toISOString()) as { day: string; n: number }[];
    const byStage = db.query(`SELECT COALESCE(s.stage, 'other') AS k, SUM(u.usd) AS usd FROM usage u LEFT JOIN sessions s ON s.id = u.session WHERE u.at >= ? GROUP BY k ORDER BY usd DESC`).all(from.toISOString()) as { k: string; usd: number }[];
    const byModel = db.query(`SELECT model AS k, SUM(usd) AS usd FROM usage WHERE at >= ? GROUP BY k ORDER BY usd DESC`).all(from.toISOString()) as { k: string; usd: number }[];
    // Learning apart from work: the learner's runs and benchmark runs (budget.learning's two spenders).
    const learn = (col: string) => {
      const out = new Map<string, number>();
      for (const t of ["learner_runs", "bench_runs"]) {
        try { for (const r of db.query(`SELECT substr(started_at, 1, 10) AS day, SUM(${col}) AS n FROM ${t} WHERE started_at >= ? GROUP BY day`).all(from.toISOString()) as { day: string; n: number | null }[]) out.set(r.day, (out.get(r.day) ?? 0) + (r.n ?? 0)); } catch { /* an older database */ }
      }
      return dates.map((d) => out.get(d) ?? 0);
    };
    // Review pressure and CI per PR opened or merged in range, and CI per day from the poll history.
    const q = new Map<number, ReturnType<typeof prQuality>>();
    for (const t of [...cur.opened, ...cur.merged, ...prev.opened]) if (!q.has(t.ticket)) q.set(t.ticket, prQuality(db, t.ticket));
    const qOf = (xs: { ticket: number }[]) => xs.map((x) => q.get(x.ticket)!);
    const passes = (xs: { ticket: number }[]) => qOf(xs).map((x) => x.ci).filter((x): x is number => x != null);
    const meanOn = (xs: { ticket: number }[], k: "comments" | "change_requests" | "tool_calls") => orNull(qOf(xs).map((x) => x[k]), (v) => round(mean(v), 2));
    const snaps = db.query(`SELECT c.name, c.conclusion, substr(c.at, 1, 10) AS day, c.ticket, c.repo, c.pr, c.at FROM ci_checks c WHERE c.at >= ? ORDER BY c.at`).all(from.toISOString()) as
      { name: string; conclusion: string; day: string; ticket: number; repo: string; pr: number; at: string }[];
    // A PR's state on a day: its last snapshot that day, all pass (1), any fail (0), or still running (left out).
    const ciOnDay = (d: string) => {
      const last = new Map<string, { at: string; cs: string[] }>();
      for (const c of snaps.filter((c) => c.day === d)) {
        const k = `${c.ticket}/${c.repo}/${c.pr}`;
        if (last.get(k)?.at !== c.at) last.set(k, { at: c.at, cs: [] });
        last.get(k)!.cs.push(c.conclusion);
      }
      return [...last.values()].map((v) => (v.cs.includes("running") ? null : v.cs.includes("fail") ? 0 : 1)).filter((x): x is number => x != null);
    };
    const byCheck = new Map<string, { fails: number; total: number }>();
    for (const c of snaps) if (c.conclusion !== "running" && c.conclusion !== "none") {
      const e = byCheck.get(c.name) ?? { fails: 0, total: 0 };
      e.total++; if (c.conclusion === "fail") e.fails++;
      byCheck.set(c.name, e);
    }
    const blueprints = [...new Set(cur.merged.map((m) => m.blueprint))].sort();
    let shifts: { day: string }[] = [];
    try { shifts = db.query("SELECT substr(at, 1, 10) AS day FROM experiment_shifts WHERE at >= ?").all(from.toISOString()) as { day: string }[]; } catch { /* an older database */ }
    ranges[String(days)] = {
      headline: {
        time_to_pr_min: [cur.time_to_pr_min, prev.time_to_pr_min], cost_per_pr_usd: [cur.cost_per_pr_usd, prev.cost_per_pr_usd],
        interactions_per_pr: [cur.interactions_per_pr, prev.interactions_per_pr], revert_rate: [cur.revert_rate, prev.revert_rate],
        comments_per_pr: [meanOn(cur.opened, "comments"), meanOn(prev.opened, "comments")],
        change_requests_per_pr: [meanOn(cur.opened, "change_requests"), meanOn(prev.opened, "change_requests")],
        tool_calls_per_pr: [meanOn(cur.opened, "tool_calls"), meanOn(prev.opened, "tool_calls")],
        ci_pass_rate: [orNull(passes(cur.opened), (v) => round(mean(v), 3)), orNull(passes(prev.opened), (v) => round(mean(v), 3))],
      },
      prs_opened: cur.opened.length, prs_merged: cur.merged.length,
      cycle: cur.cycle,
      merged_per_day: dates.map((d) => cur.merged.filter((m) => onDay(m.at) === d).length),
      opened_per_day: dates.map((d) => cur.opened.filter((o) => onDay(o.at) === d).length),
      // Per day, null where there was nothing to measure: the chart's line breaks there.
      time_to_pr_per_day: dates.map((d) => {
        const ms = cur.opened.filter((o) => onDay(o.at) === d && o.began).map((o) => (Date.parse(o.at) - Date.parse(o.began!)) / 60000);
        return ms.length ? Math.round(median(ms)) : null;
      }),
      revert_rate_per_day: dates.map((d) => {
        const ms = cur.merged.filter((m) => onDay(m.at) === d);
        return ms.length ? round(ms.filter((m) => m.reverted_by != null).length / ms.length, 3) : null;
      }),
      first_try_per_day: dates.map((d) => {
        const ms = cur.merged.filter((m) => onDay(m.at) === d);
        return ms.length ? round(ms.filter((m) => !m.retries).length / ms.length, 3) : null;
      }),
      tool_calls_per_day: dates.map((d) => meanOn(cur.opened.filter((o) => onDay(o.at) === d), "tool_calls")),
      tool_output_kb_per_day: toolKbPerDay(db, from, dates),
      calls_by_tool_per_day: toolSeries(db, from, dates),
      comments_per_day: dates.map((d) => meanOn(cur.opened.filter((o) => onDay(o.at) === d), "comments")),
      change_requests_per_day: dates.map((d) => meanOn(cur.opened.filter((o) => onDay(o.at) === d), "change_requests")),
      ci_pass_rate_per_day: dates.map((d) => orNull(ciOnDay(d), (v) => round(mean(v), 3))),
      ci_failures_per_day: dates.map((d) => snaps.filter((c) => c.day === d && c.conclusion === "fail").length),
      ci_by_check: [...byCheck].filter(([, e]) => e.fails).map(([name, e]) => ({ name, fails: e.fails, rate: round(e.fails / e.total, 3) }))
        .sort((a, b) => b.rate - a.rate || b.fails - a.fails || a.name.localeCompare(b.name)).slice(0, 5),
      tokens_in_per_day: dates.map((d) => tokens.find((t) => t.day === d)?.n ?? 0),
      // The Learning tab: learn.target over merged work tickets, now and the period before, per
      // day (null with nothing merged), and the days a tuning shift happened.
      target: { name: target, value: [targetMean(db, target, cur.merged), targetMean(db, target, prev.merged)] },
      target_per_day: dates.map((d) => targetMean(db, target, cur.merged.filter((m) => onDay(m.at) === d))),
      shifts_per_day: dates.map((d) => shifts.filter((x) => x.day === d).length),
      learning_tokens_in_per_day: learn("tokens_in"),
      learning_usd_per_day: learn("usd").map((n) => round(n)),
      tokens_in_cap: tokenCap && Number.isFinite(tokenCap) ? tokenCap : null,
      usd_by_agent_per_day: spendSeries(db, "COALESCE(s.agent, s.stage, 'other')", from, dates),
      usd_by_model_per_day: spendSeries(db, "u.model", from, dates),
      // The global agents' own spend (not in usage: no ticket). The All factories view adds it, once.
      global_usd_per_day: globalSpend(db, factoryHome(), from, dates),
      interactions_per_day: dates.map((d) => {
        const o = cur.opened.filter((x) => onDay(x.at) === d);
        return o.length ? round(mean(o.map((x) => interactionsBefore(db, x.ticket, x.at))), 1) : null;
      }),
      days: dates,
      usd_per_day: dates.map((d) => round(spend.find((s) => s.day === d)?.usd ?? 0)),
      usd_by_stage: byStage.map((r) => ({ name: r.k, usd: round(r.usd) })),
      usd_by_model: byModel.map((r) => ({ name: r.k, usd: round(r.usd) })),
      quality: blueprints.map((b) => {
        const ms = cur.merged.filter((m) => m.blueprint === b);
        return { blueprint: b, merged: ms.length, reverted: ms.filter((m) => m.reverted_by != null).length, retries_per_ticket: round(mean(ms.map((m) => m.retries)), 1),
          comments_per_pr: round(mean(qOf(ms).map((x) => x.comments)), 2), rounds_per_pr: round(mean(qOf(ms).map((x) => x.rounds)), 1), ci_pass_rate: orNull(passes(ms), (v) => round(mean(v), 3)) };
      }),
      recent_prs: recentPrs(db, [...cur.opened, ...cur.merged], q),
      records: recordMetrics(db, from, now), // daemon/records.ts: cost, attention, quality, stuck time, from records
      reviews: reviewMetrics(db, now, days), // the Reviews tab: what became of the comments and verdicts you sent
    };
  }
  // The babysitter's agreement with you: not per range, it is the latest benchmark run.
  return { generated_at: now.toISOString(), ranges, agreement: agreementMetrics(db, leadRepo(db)?.path ?? null) };
}
