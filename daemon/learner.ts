// The learner talks to the maintainer (plan: What the learner learns). Two halves:
//   - code, deterministic: overrides held for learn.promote_after tickets and lessons that
//     keep firing become requests (promoteOverrides, every 10 minutes);
//   - the learner agent (learner.md): on a schedule, one claude -p call reads a digest the
//     daemon builds and returns proposals in a fixed format, each filed as a request
//     (runLearner). It spends only from budget.learning.
// It never writes a
// file: an override that held for learn.promote_after merged tickets, a lesson that keeps
// firing, or any change outside learn.tunable becomes a request to the maintainer carrying
// its evidence (`factory ask maintainer`, ask.ts), from the learner. One request per
// override, and none while another for the same setting is still open.
import type { Database } from "bun:sqlite";
import { getMeta, setMeta } from "./db.ts";
import { ask, doneAsk, notesSection, openAsks, takeNotes } from "./ask.ts";
import { appendDecision, appendNotes, forRun, MEMORY_DECLINED_DAYS, MEMORY_MAX_KB } from "./learnermemory.ts";
import { interactionsBefore, planKnown, planMeters } from "./metrics.ts";
import { readFactory, type Run } from "./runner.ts";
import { factoryMap, loadAgent } from "./agents.ts";
import { accountDayCap, dayCap, learningSplit, learningUsage, scriptsSplit, scriptsUsage, tokensToday } from "./budget.ts";
import { pinModel } from "./models.ts";
import { reviewDigest } from "./review-outcomes.ts";
import { parseTokens } from "../lib/model.js";
import { toolStats } from "./toolcalls.ts";
import type { Param as CandidateParam, StoredCandidate } from "./candidates/types.ts";
import { readAccount } from "./account.ts";
import { archiveScript, listScripts, needsApproval, scriptsConfig, type ScriptsSettings } from "./scripts.ts";
import { badSkillName } from "./skills.ts";
import { scriptStats } from "./scriptstats.ts";
import { addCandidate, bySaving, coveredBy, listCandidates, occurrenceCalls, refreshPool, setCandidateState } from "./candidates/pool.ts";
import { buildExamples, enqueue, fixExamples, listJobs, MAX_EXAMPLES, parseParams, type Example, type Job, type Spec } from "./scriptjobs.ts";

export const PROMOTE_AFTER = 30;
const TARGET = "cost_per_pr";
const FINISHED = ["merged", "closed"];

// Whether a ticket's PRs passed CI at their last poll: 1 when every check passed, 0 when one failed,
// null with no checks yet or while one still runs (ci_checks, watch.ts).
export function ticketCi(db: Database, id: number): number | null {
  const cs = (db.query(`SELECT c.conclusion FROM ci_checks c WHERE c.ticket = ? AND c.at = (SELECT MAX(at) FROM ci_checks x WHERE x.ticket = c.ticket AND x.repo = c.repo AND x.pr = c.pr)`).all(id) as { conclusion: string }[]).map((c) => c.conclusion);
  return !cs.length || cs.includes("running") ? null : cs.includes("fail") ? 0 : 1;
}

// A ticket's value on learn.target; null when it has none (no PR, no usage recorded).
export function ticketMetric(db: Database, id: number, target: string): number | null {
  const opened = (db.query("SELECT MIN(at) AS at FROM decisions WHERE ticket = ? AND who = 'daemon' AND what LIKE 'opened PR #%'").get(id) as { at: string | null }).at;
  if (target === "cost_per_pr") return (db.query("SELECT SUM(usd) AS usd FROM usage WHERE ticket = ?").get(id) as { usd: number | null }).usd;
  if (target === "time_to_pr") {
    const began = (db.query("SELECT MIN(started_at) AS at FROM stages WHERE ticket = ?").get(id) as { at: string | null }).at;
    return opened && began ? (Date.parse(opened) - Date.parse(began)) / 60000 : null;
  }
  if (target === "interactions_per_pr") return opened ? interactionsBefore(db, id, opened) : null;
  if (target === "review_rounds_per_pr") return (db.query("SELECT COUNT(*) AS n FROM review_rounds WHERE ticket = ?").get(id) as { n: number }).n;
  if (target === "tool_calls_per_pr") return (db.query("SELECT COUNT(*) AS n FROM tool_calls WHERE ticket = ?").get(id) as { n: number }).n || null;
  if (target === "ci_pass_rate") return ticketCi(db, id);
  return null;
}

const avgOf = (db: Database, ids: number[], target: string) => {
  const xs = ids.map((id) => ticketMetric(db, id, target)).filter((x): x is number => x != null);
  return xs.length ? { avg: xs.reduce((a, b) => a + b, 0) / xs.length, n: xs.length } : null;
};
const show = (target: string, v: number) => (target === "cost_per_pr" ? `$${v.toFixed(2)}` : target === "time_to_pr" ? `${Math.round(v)} min` : v.toFixed(1));

// The request this key filed, while it's open; `ever` counts a handled one too. (An id from
// before requests were notes is a ticket's: open while that ticket is.)
function filed(db: Database, key: string, ever = false) {
  const id = getMeta(db, `learner:${key}`);
  if (!id) return false;
  if (id.startsWith("note:")) {
    const a = db.query("SELECT done_at FROM asks WHERE id = ?").get(Number(id.slice(5))) as { done_at: string | null } | null;
    return !!a && (ever || a.done_at == null);
  }
  const t = db.query("SELECT state FROM tickets WHERE id = ?").get(Number(id)) as { state: string } | null;
  return !!t && (ever || !FINISHED.includes(t.state));
}

function file(db: Database, o: { keys: string[]; text: string; evidence: string; slug: string; run: Run; now: string; to?: string }) {
  const r = ask(db, { to: o.to ?? "maintainer", text: o.text, why: o.evidence, from: "learner", slug: o.slug, run: o.run, now: o.now });
  for (const k of o.keys) setMeta(db, `learner:${k}`, `note:${r.ask.id}`);
  return { id: r.ask.id, title: r.ask.text };
}

// Every 10 minutes: overrides that held, and lessons that keep firing, go to the maintainer.
export function promoteOverrides(db: Database, o: { repo: string; slug: string; run: Run; now: string }) {
  const learn = readFactory(o.repo).learn ?? {};
  const after = learn.promote_after ?? PROMOTE_AFTER;
  const target = learn.target ?? TARGET;
  const out: { id: number; title: string }[] = [];
  // Work tickets the factory started (they carry a settings snapshot), not requests themselves.
  const merged = (db.query("SELECT id, settings FROM tickets WHERE state = 'merged' AND settings IS NOT NULL AND blueprint != 'factory' ORDER BY id").all() as { id: number; settings: string }[])
    .map((t) => { try { return { id: t.id, on: JSON.parse(t.settings) as Record<string, unknown> }; } catch { return { id: t.id, on: {} }; } });
  const overrides = db.query("SELECT id, key, value, reason, created_at FROM overrides WHERE undone_at IS NULL ORDER BY id").all() as { id: number; key: string; value: string; reason: string | null; created_at: string }[];
  for (const ov of overrides) {
    if (filed(db, `override:${ov.id}`, true) || filed(db, `setting:${ov.key}`)) continue;
    const held = merged.filter((t) => ov.key in t.on && JSON.stringify(t.on[ov.key]) === ov.value).map((t) => t.id);
    if (held.length < after) continue;
    const others = merged.map((t) => t.id).filter((id) => !held.includes(id));
    const withIt = avgOf(db, held, target), before = avgOf(db, others, target);
    const evidence = [
      `- Override #${ov.id}: \`${ov.key}\` = \`${ov.value}\`, set ${ov.created_at.slice(0, 10)}${ov.reason ? ` (${ov.reason})` : ""}.`,
      `- Held for ${held.length} merged tickets (learn.promote_after: ${after}).`,
      `- Metric (learn.target): ${target}. Before: ${before ? `${show(target, before.avg)} over ${before.n} tickets` : "no tickets without it to compare"}. After: ${withIt ? `${show(target, withIt.avg)} over ${withIt.n} tickets` : "not measured"}.`,
      `- Make it permanent where the setting lives (\`factory learn export\` prints the edit); then the override matches the file and can be undone.`,
    ].join("\n");
    out.push(file(db, { keys: [`override:${ov.id}`, `setting:${ov.key}`], text: `Make ${ov.key} = ${ov.value} permanent (override #${ov.id}, held for ${held.length} tickets)`, evidence, ...o }));
  }
  // A lesson loaded into many briefs is a mistake that keeps coming back: a check catches it for good.
  const lessons = db.query("SELECT id, area, text, source, hits FROM lessons WHERE retired_at IS NULL AND dup_of IS NULL AND hits >= ? ORDER BY id").all(after) as { id: number; area: string; text: string; source: string; hits: number }[];
  for (const l of lessons) {
    if (filed(db, `lesson:${l.id}`, true)) continue;
    const evidence = [
      `- Lesson #${l.id} (area \`${l.area}\`, from ${l.source}): ${l.text}`,
      `- Loaded into ${l.hits} ticket briefs (learn.promote_after: ${after}).`,
      "- A lint rule, test or ready rule would catch it without a brief; retire the lesson once the check is in.",
    ].join("\n");
    out.push(file(db, { keys: [`lesson:${l.id}`], text: `Turn lesson #${l.id} (${l.area}) into a lint rule or test`, evidence, ...o }));
  }
  return out;
}

// `factory learn suggest`: a change outside learn.tunable (a prompt, a stage, a check), with its evidence.
export function learnerSuggest(db: Database, o: { repo: string; slug: string; text: string; evidence: string; run: Run; now: string }) {
  if (!o.evidence.trim()) throw new Error('usage: factory learn suggest "<the change>" --why "<the evidence: metric, before/after, tickets>"');
  const key = `suggest:${o.text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()}`;
  if (filed(db, key)) return null;
  return file(db, { keys: [key], text: o.text, evidence: o.evidence, slug: o.slug, run: o.run, now: o.now });
}

// ---- the learner agent ----------------------------------------------------------------

export const REVIEW_EVERY = 10;
export const WARMUP_TICKETS = 20;
export const PAUSE_ABOVE = 0.7;
export const LEARNING_SHARE = "10%";
export const SCRIPTS_SHARE = "5%";
const DAY = 86_400_000;
const RETRY_AFTER = 3_600_000; // a failed call waits an hour, not a tick
const DIGEST_TICKETS = 100; // the newest finished work tickets the digest looks at
const MAX_PROPOSALS = 5;
const MAX_REMEMBER = 3;
type Tokens = { input: number; output: number };

const normal = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

// "70%" or 0.7 as a fraction; anything else is the default.
function share(v: unknown, dflt: number) {
  if (v == null || v === "") return dflt;
  const n = parseFloat(String(v));
  if (!(n >= 0)) return dflt;
  return String(v).includes("%") || n > 1 ? n / 100 : n;
}

// A budget key (budget.learning, budget.scripts): a share of the day's budget ("10%") or tokens
// ("2M", "2M/100k" for input/output). A share of no day cap is no cap.
function capOf(repo: string, key: "learning" | "scripts", dflt: string): Tokens | null {
  const v = String(((readFactory(repo) as any).budget ?? {})[key] ?? dflt).trim();
  if (v.endsWith("%")) {
    const day = dayCap(repo) ?? accountDayCap();
    const f = share(v, parseFloat(dflt) / 100);
    return day && f > 0 ? { input: day.input * f, output: day.output * f } : null;
  }
  const [input, output] = v.split("/").map((x) => parseTokens(x.trim()));
  return input || output ? { input: input || Infinity, output: output || Infinity } : null;
}
export const learningCap = (repo: string) => capOf(repo, "learning", LEARNING_SHARE);
export const scriptsCap = (repo: string) => capOf(repo, "scripts", SCRIPTS_SHARE);

// What learning spent today: learner runs and benchmarks together (budget.ts).
export const learningSpent = learningUsage;

// Why learning may spend no more today, or null: budget.learning used (with `need`, a run's estimated input).
export function learningHold(db: Database, repo: string, now: Date, need = 0): string | null {
  const cap = learningCap(repo);
  if (!cap) return null;
  const spent = learningSpent(db, now);
  if (spent.input + Math.max(need, 1) > cap.input || spent.output >= cap.output) return `budget.learning is spent for today (${Math.round(spent.input)}/${Math.round(cap.input)} in, ${Math.round(spent.output)}/${Math.round(cap.output)} out)`;
  return null;
}

// Why script work may take no more today, or null: budget.scripts used.
export function scriptsHold(db: Database, repo: string, now: Date): string | null {
  const cap = scriptsCap(repo);
  if (!cap) return null;
  const spent = scriptsUsage(db, now);
  if (spent.input >= cap.input || spent.output >= cap.output) return `budget.scripts is spent for today (${Math.round(spent.input)}/${Math.round(cap.input)} in, ${Math.round(spent.output)}/${Math.round(cap.output)} out)`;
  return null;
}

// Work tickets (not the maintainer's requests) that merged.
const mergedWork = (db: Database) => (db.query("SELECT COUNT(*) AS n FROM tickets WHERE state = 'merged' AND blueprint != 'factory'").get() as { n: number }).n;

const learnOf = (repo: string) => (readFactory(repo).learn ?? {}) as NonNullable<ReturnType<typeof readFactory>["learn"]>;

// Why the learner may not run now, or null: warmup, the 5-hour window or the day's budget
// past learn.pause_above, or budget.learning spent (with `need`, the run's estimated input).
export function learnerHold(db: Database, repo: string, now: Date, need = 0): string | null {
  const learn = learnOf(repo);
  const warmup = learn.warmup_tickets ?? WARMUP_TICKETS;
  const merged = mergedWork(db);
  if (merged < warmup) return `warming up: ${merged} of learn.warmup_tickets ${warmup} tickets merged, so only logging`;
  const pause = share(learn.pause_above, PAUSE_ABOVE);
  const pct = (f: number) => `${Math.round(f * 100)}%`;
  if (planKnown(db)) {
    const w = planMeters(db, now).window_5h;
    if (w >= pause) return `the 5-hour window is at ${pct(w)}, past learn.pause_above ${pct(pause)}`;
  }
  const day = dayCap(repo);
  if (day) {
    const used = tokensToday(db, now);
    const f = Math.max(used.input / day.input, used.output / day.output);
    if (f >= pause) return `the day's budget is at ${pct(f)}, past learn.pause_above ${pct(pause)}`;
  }
  return learningHold(db, repo, now, need);
}

type LastRun = { started_at: string; status: string; merged: number } | null;
const lastRun = (db: Database, done = false) =>
  db.query(`SELECT started_at, status, merged FROM learner_runs ${done ? "WHERE status != 'failed'" : ""} ORDER BY id DESC LIMIT 1`).get() as LastRun;

// When the learner runs: after every learn.review_every merged tickets (default 10), and
// once a day when anything merged since its last run. The first run comes after warmup.
export function learnerDue(db: Database, repo: string, now: Date): { due: boolean; why: string } {
  const every = learnOf(repo).review_every ?? REVIEW_EVERY;
  const merged = mergedWork(db);
  const any = lastRun(db);
  if (any?.status === "failed" && now.getTime() - Date.parse(any.started_at) < RETRY_AFTER) return { due: false, why: "the last run failed; it tries again an hour later" };
  const last = lastRun(db, true);
  if (!last) return { due: true, why: "first run" };
  if (merged - last.merged >= every) return { due: true, why: `${merged - last.merged} tickets merged since the last run (learn.review_every ${every})` };
  if (now.getTime() - Date.parse(last.started_at) >= DAY && merged > last.merged) return { due: true, why: "daily run" };
  return { due: false, why: merged > last.merged ? "ran less than a day ago" : "nothing merged since the last run" };
}

// ---- the digest ----

export type Digest = {
  target: string;
  tickets: { finished: number; merged: number; reverted: number; revert_rate: number };
  trend: { tickets: string; value: number | null; n: number }[];
  // learn.quality_floor against the digest's merged tickets: each configured bar, where the factory stands, and whether it holds.
  floor: { metric: string; bar: number; now: number | null; holds: boolean | null }[];
  settings: { key: string; value: string; tickets: number; merged: number; reverted: number; target: number | null }[];
  overrides: { id: number; key: string; value: string; since: string; reason: string | null }[];
  lessons: { id: number; area: string; text: string; hits: number }[];
  repeated_comments: { text: string; times: number; tickets: number }[];
  open_requests: { id: number; title: string; from: string }[];
  // The memory store (memory.ts), counted: the rows behind it are what `factory memory search` reads.
  memory: { agent: string; kind: string; outcome: string | null; rows: number }[];
  // What became of the reviewer's comments and verdicts on teammates' PRs (review-outcomes.ts), with the comments that didn't hold up.
  reviews: ReturnType<typeof reviewDigest>;
  // Tool calls (toolcalls.ts): totals and where they went, calls made again and again, the biggest outputs,
  // What one script could do instead is in `candidates`.
  tools: ReturnType<typeof toolStats> & { per_ticket: number | null };
  // The candidate pool (candidates/pool.ts): the top scripts.candidate_limit by estimated saving that are new, asked or building,
  // each with up to CANDIDATE_EXAMPLES occurrences and the whole commands they ran. Empty when scripts.enabled is off.
  candidates: DigestCandidate[];
  // Factory scripts (scriptstats.ts) with the numbers a verdict needs; empty when scripts.enabled is off.
  scripts: DigestScript[];
  // budget.learning today: the cap, what learning spent, what is left (null: no cap).
  budget: {
    limit: { input: number | null; output: number | null } | null; spent: Tokens; left: { input: number | null; output: number | null } | null;
    // spent, by spender: learner runs, and benchmarks and experiments; and when the day resets (UTC midnight).
    split: { learner: Tokens; benchmarks: Tokens }; resets_at: string;
  };
  // budget.scripts today, apart from learning: what the scripter's runs spent, by script. Read it for script decisions.
  scripts_budget: ScriptsBudget;
  // The scripter's newest jobs (scriptjobs.ts): what became of each build or fix, and what it cost. A failed job says why.
  script_jobs: { id: number; kind: string; name: string; status: string; runs: number; failures: number; tokens_in: number; tokens_out: number; result: string | null }[];
};
export type ScriptsBudget = {
  limit: { input: number | null; output: number | null } | null; spent: Tokens; left: { input: number | null; output: number | null } | null;
  resets_at: string; by_script: { name: string; input: number; output: number }[];
};
export type DigestScript = { name: string; scope: string; state: string; runs: number; error_rate: number | null; calls_saved: number; output_saved_kb: number | null; misses: number; adoption: number | null; tickets_since_trial: number; effects: string | null };

// Tickets that finished since the script's trial began (its state row, else its first run); 0 before either.
function ticketsSince(db: Database, name: string, scope: string): number {
  const t = (db.query("SELECT trial_at FROM script_state WHERE script = ? AND scope = ?").get(name, scope) as { trial_at: string | null } | null)?.trial_at
    ?? (db.query("SELECT MIN(at) AS at FROM script_runs WHERE script = ? AND scope = ?").get(name, scope) as { at: string | null }).at;
  return t ? (db.query("SELECT COUNT(*) AS n FROM tickets WHERE state IN ('merged', 'closed') AND blueprint != 'factory' AND updated_at >= ?").get(t) as { n: number }).n : 0;
}

// JSON has no Infinity: an unlimited side is null.
const side = (n: number) => (Number.isFinite(n) ? Math.round(n) : null);
export function learningBudget(db: Database, repo: string, now: Date): Digest["budget"] {
  const cap = learningCap(repo), spent = learningSpent(db, now);
  return {
    limit: cap && { input: side(cap.input), output: side(cap.output) },
    spent: { input: Math.round(spent.input), output: Math.round(spent.output) },
    left: cap && { input: side(Math.max(0, cap.input - spent.input)), output: side(Math.max(0, cap.output - spent.output)) },
    split: Object.fromEntries(Object.entries(learningSplit(db, now)).map(([k, t]) => [k, { input: Math.round(t.input), output: Math.round(t.output) }])) as Digest["budget"]["split"],
    resets_at: new Date(Date.parse(now.toISOString().slice(0, 10)) + 86400_000).toISOString(),
  };
}

export function scriptsBudget(db: Database, repo: string, now: Date): ScriptsBudget {
  const cap = scriptsCap(repo), spent = scriptsUsage(db, now);
  return {
    limit: cap && { input: side(cap.input), output: side(cap.output) },
    spent: { input: Math.round(spent.input), output: Math.round(spent.output) },
    left: cap && { input: side(Math.max(0, cap.input - spent.input)), output: side(Math.max(0, cap.output - spent.output)) },
    resets_at: new Date(Date.parse(now.toISOString().slice(0, 10)) + 86400_000).toISOString(),
    by_script: scriptsSplit(db, now).map((x) => ({ name: x.name, input: Math.round(x.input), output: Math.round(x.output) })),
  };
}

export const CANDIDATE_EXAMPLES = 3;
export type DigestCandidate = {
  id: number; intent: string; params: CandidateParam[]; output: string; span: string; state: string; found_by: string[];
  tickets: number; runs: number; estimate: StoredCandidate["estimate"];
  examples: { ticket: number; params: Record<string, string>; output_kb: number; commands: string[] }[];
};

// The commands of a call: a Bash command as it was, any other tool with its name.
export const commandOf = (c: { tool: string; input: string }) => (c.tool === "Bash" ? c.input : `${c.tool}: ${c.input}`);

// The pool, refreshed, without what a script already replaces or the person dismissed, best saving first.
function digestCandidates(db: Database, cfg: ScriptsSettings, repo: string, now: Date): DigestCandidate[] {
  const replaces = listScripts({ repo }).map((s) => s.replaces);
  return refreshPool(db, cfg, now)
    .filter((c) => ["new", "asked", "building"].includes(c.state) && !replaces.some((r) => coveredBy(c.intent, r)))
    .sort(bySaving).slice(0, cfg.candidate_limit)
    .map((c) => ({
      id: c.id, intent: c.intent, params: c.params, output: c.output, span: c.span, state: c.state, found_by: c.found_by,
      tickets: new Set(c.evidence.map((e) => e.ticket)).size, runs: c.evidence.length, estimate: c.estimate,
      examples: [...c.evidence].sort((a, b) => b.last.localeCompare(a.last)).slice(0, CANDIDATE_EXAMPLES)
        .map((e) => ({ ticket: e.ticket, params: e.params, output_kb: +(e.output_bytes / 1024).toFixed(1), commands: occurrenceCalls(db, e).map(commandOf) })),
    }));
}

const round = (v: number | null) => (v == null ? null : +v.toFixed(3));

// The compact view of the factory's history the learner reads, all from SQLite.
export function learnerDigest(db: Database, repo: string, now = new Date()): Digest {
  const learn = learnOf(repo);
  const cfg = scriptsConfig(readFactory(repo), readAccount());
  const stats = cfg.enabled ? scriptStats(db, { repo, now: now.toISOString() }).scripts : [];
  const effects = new Map(listScripts({ repo, all: true }).map((s) => [`${s.scope}/${s.name}`, s.effects ?? null]));
  const scripts: DigestScript[] = stats.map((s) => ({ name: s.name, scope: s.scope, state: s.state, runs: s.runs, error_rate: s.runs ? round(s.errors / s.runs) : null, calls_saved: s.calls_saved, output_saved_kb: s.output_saved_kb, misses: s.misses, adoption: s.adoption, tickets_since_trial: ticketsSince(db, s.name, s.scope), effects: effects.get(`${s.scope}/${s.name}`) ?? null }));
  const target = learn.target ?? TARGET;
  const every = learn.review_every ?? REVIEW_EVERY;
  const rows = (db.query(`SELECT id, state, settings, reverted_by FROM tickets WHERE state IN ('merged', 'closed') AND blueprint != 'factory' ORDER BY id DESC LIMIT ?`)
    .all(DIGEST_TICKETS) as { id: number; state: string; settings: string | null; reverted_by: number | null }[]).reverse();
  const t = rows.map((r) => {
    let on: Record<string, unknown> = {};
    try { on = JSON.parse(r.settings ?? "{}") ?? {}; } catch {}
    return { ...r, on, metric: r.state === "merged" ? ticketMetric(db, r.id, target) : null };
  });
  const merged = t.filter((x) => x.state === "merged");
  const reverted = merged.filter((x) => x.reverted_by != null).length;
  const avg = (xs: typeof t) => { const v = xs.map((x) => x.metric).filter((m): m is number => m != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
  // The target over consecutive groups of learn.review_every merged tickets, oldest first.
  const trend: Digest["trend"] = [];
  for (let i = 0; i < merged.length; i += every) {
    const g = merged.slice(i, i + every);
    trend.push({ tickets: `#${g[0].id}–#${g.at(-1)!.id}`, value: round(avg(g)), n: g.length });
  }
  // Outcomes by setting value: every key a ticket ran with, or learn.tunable names; a
  // ticket without it ran on the file's value.
  const keys = [...new Set([...(learn.tunable ?? []), ...t.flatMap((x) => Object.keys(x.on))])].sort();
  const settings: Digest["settings"] = keys.flatMap((key) => {
    const by = Map.groupBy(t, (x) => (key in x.on ? JSON.stringify(x.on[key]) : "(file)"));
    return [...by].map(([value, xs]) => {
      const m = xs.filter((x) => x.state === "merged");
      return { key, value, tickets: xs.length, merged: m.length, reverted: m.filter((x) => x.reverted_by != null).length, target: round(avg(m)) };
    });
  });
  const overrides = (db.query("SELECT id, key, value, reason, created_at FROM overrides WHERE undone_at IS NULL ORDER BY id").all() as any[])
    .map((o) => ({ id: o.id, key: o.key, value: o.value, since: String(o.created_at).slice(0, 10), reason: o.reason }));
  const lessons = db.query("SELECT id, area, text, hits FROM lessons WHERE retired_at IS NULL AND dup_of IS NULL ORDER BY hits DESC, id LIMIT 15").all() as Digest["lessons"];
  // A comment that came back on more than one ticket, by its words.
  const comments = db.query("SELECT ticket, body FROM comments").all() as { ticket: number; body: string }[];
  const groups = Map.groupBy(comments, (c) => normal(c.body).slice(0, 120));
  const repeated = [...groups].filter(([k, cs]) => k && new Set(cs.map((c) => c.ticket)).size >= 2)
    .map(([, cs]) => ({ text: cs[0].body.trim().replace(/\s+/g, " ").slice(0, 200), times: cs.length, tickets: new Set(cs.map((c) => c.ticket)).size }))
    .sort((a, b) => b.tickets - a.tickets || b.times - a.times).slice(0, 10);
  const mean = (xs: number[]) => (xs.length ? round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
  const bars = learn.quality_floor ?? {};
  const nowOf: Record<string, number | null> = {
    ci_pass_rate: mean(merged.map((x) => ticketCi(db, x.id)).filter((x): x is number => x != null)),
    first_try: mean(merged.map((x) => (db.query("SELECT 1 FROM evidence WHERE ticket = ? AND result = 'FAIL' LIMIT 1").get(x.id) ? 0 : 1))),
    max_revert_rate: merged.length ? round(reverted / merged.length) : null,
  };
  const floor = Object.entries(bars).map(([metric, bar]) => ({ metric, bar: bar as number, now: nowOf[metric] ?? null,
    holds: nowOf[metric] == null ? null : metric === "max_revert_rate" ? nowOf[metric]! <= (bar as number) : nowOf[metric]! >= (bar as number) }));
  const open = openAsks(db, "maintainer").map((a) => ({ id: a.id, title: a.text, from: a.from }));
  return {
    target, floor,
    tickets: { finished: t.length, merged: merged.length, reverted, revert_rate: merged.length ? round(reverted / merged.length)! : 0 },
    trend, settings, overrides, lessons, repeated_comments: repeated, open_requests: open,
    memory: db.query("SELECT agent, kind, outcome, COUNT(*) AS rows FROM memories GROUP BY agent, kind, outcome ORDER BY rows DESC, agent, kind LIMIT 30").all() as Digest["memory"],
    reviews: reviewDigest(db),
    tools: (() => {
      const s = toolStats(db, null);
      const n = (db.query("SELECT COUNT(DISTINCT ticket) AS n FROM tool_calls").get() as { n: number }).n;
      return { ...s, per_ticket: n ? +(s.calls / n).toFixed(1) : null };
    })(),
    candidates: cfg.enabled ? digestCandidates(db, cfg, repo, now) : [],
    scripts, budget: learningBudget(db, repo, now), scripts_budget: scriptsBudget(db, repo, now),
    script_jobs: listJobs(db).slice(-10).map((j) => ({ id: j.id, kind: j.kind, name: j.name, status: j.status, runs: j.runs, failures: j.failures, tokens_in: j.tokens_in, tokens_out: j.tokens_out, result: j.result })),
  };
}

// ---- the call and its answer ----

const VERDICTS = ["build", "keep", "fix", "promote", "archive", "ask"] as const;
type Verdict = (typeof VERDICTS)[number];
const CANDIDATE_VERDICTS = ["build", "ask", "skip", "dismiss"] as const;
type CandidateVerdictName = (typeof CANDIDATE_VERDICTS)[number];
const MAX_VERDICTS = 20;

const FORMAT = [
  "Answer in exactly this format and nothing else. For each change you propose, two lines:",
  "PROPOSAL: <the change, in one sentence>",
  "WHY: <the evidence from the digest, in one line: the metric, before and after, the ticket count, the override or lesson id>",
  `At most ${MAX_PROPOSALS} proposals. When nothing is worth proposing, answer with the single line NONE.`,
  "Scripts: for each script, one block (any number, besides the proposals):",
  `SCRIPT: <${VERDICTS.join(" | ")}> <name>`,
  "WHY: <the numbers behind it, in one line>",
  "For build, also: LEVEL: repo|global, REPLACES: <the run, calls joined by \" > \">, PARAMS: <name: meaning; name: meaning, or none>, OUTPUT: <the shape of the one short answer it prints>, SAVING: <calls and output saved>, EFFECTS: read|write, and optionally EXAMPLES: <ticket ids whose calls show the run best>.",
  "For ask, also: QUESTION: <what the person decides>.",
  "Candidates: for each candidate in the digest's candidates that you judge, one block:",
  `CANDIDATE: <${CANDIDATE_VERDICTS.join(" | ")}> <the candidate's id>`,
  "WHY: <the numbers behind it, in one line>",
  "For build, also NAME: <script name>, LEVEL, PARAMS, OUTPUT, SAVING, EFFECTS and optionally EXAMPLES as above (REPLACES defaults to the candidate's intent); for ask, NAME (optional) and QUESTION.",
  "A candidate you spot that the pool lacks: NEW-CANDIDATE: <intent, one sentence>, with PARAMS: <name: meaning; ...>, OUTPUT: <the one short answer>, EXAMPLES: <ticket ids that show it>.",
  `Memory: at most ${MAX_REMEMBER} lines of REMEMBER: <something your next run needs and the digest won't show>. They are added to Notes in your memory file.`,
];

export const learnerPrompt = (role: string, d: Digest) => [role.trim(), "", ...FORMAT, "", "The digest (JSON):", JSON.stringify(d)].join("\n");

// The learner's memory file (learnermemory.ts) as the run reads it: the newest entries that fit learn.memory_max_kb.
export const memorySection = (dir: string, learn: { memory_max_kb?: number }) =>
  ["Your memory (memory/learner.md)", "", forRun(dir, (learn.memory_max_kb ?? MEMORY_MAX_KB) * 1024)].join("\n");

// REMEMBER: lines, at most MAX_REMEMBER, for the Notes in the learner's memory file.
export function parseRemember(out: string): string[] {
  return out.split("\n").map((l) => l.trim().replace(/^[-*>\s`]+/, "").replace(/\*\*/g, "").trim()).map((l) => l.match(/^remember\s*:\s*(.+)$/i)?.[1].trim()).filter((x): x is string => !!x).slice(0, MAX_REMEMBER);
}

export type LearnerProposal = { change: string; why: string };

// Strict: PROPOSAL lines each followed by a WHY line, or NONE. A proposal without its WHY is
// dropped; an answer with neither a whole proposal nor NONE is unreadable (null).
export function parseProposals(out: string): LearnerProposal[] | null {
  const lines = out.split("\n").map((l) => l.trim().replace(/^[-*>\s`]+/, "").replace(/\*\*/g, "").trim()).filter(Boolean);
  const got: LearnerProposal[] = [];
  let none = false;
  for (let i = 0; i < lines.length; i++) {
    const p = lines[i].match(/^proposal\s*:\s*(.+)$/i);
    if (p) {
      const w = lines[i + 1]?.match(/^why\s*:\s*(.+)$/i);
      if (w) { got.push({ change: p[1].trim().slice(0, 300), why: w[1].trim().slice(0, 1000) }); i++; }
      continue;
    }
    if (/^none\.?$/i.test(lines[i])) none = true;
  }
  if (got.length) return got.slice(0, MAX_PROPOSALS);
  return none ? [] : null;
}

type Spec7 = Partial<Record<"level" | "replaces" | "params" | "output" | "saving" | "effects" | "examples", string>>;
export type ScriptVerdict = { verdict: Verdict; name: string; why: string; question: string; spec: Spec7 };
// CANDIDATE: <verdict> <id>. `name` is the script for a build or an ask (null: the daemon names it from the intent).
export type CandidateVerdict = { verdict: CandidateVerdictName; id: number; name: string | null; why: string; question: string; spec: Spec7 };
// NEW-CANDIDATE: <intent>: a candidate the learner adds to the pool, with the tickets that show it.
export type NewCandidate = { intent: string; params: string; output: string; tickets: number[] };
const FIELDS = ["why", "question", "level", "replaces", "params", "output", "saving", "effects", "examples", "name"] as const;
const FIELD_RE = /^(why|question|level|replaces|params|args|output|prints|saving|effects|examples|name)\s*:\s*(.*)$/i;
const ticketIds = (text: string | undefined) => (text ?? "").split(/[\s,#]+/).map(Number).filter((n) => Number.isInteger(n) && n > 0);

// SCRIPT: <verdict> <name> blocks, each with a WHY line (and the spec fields a build needs, the QUESTION an ask needs);
// CANDIDATE: <verdict> <id> blocks for the pool's candidates; NEW-CANDIDATE: <intent> blocks for ones the learner adds.
// A block that is missing something, names no known verdict or a bad name, is malformed: skipped and counted.
export function parseVerdicts(out: string): { verdicts: ScriptVerdict[]; candidates: CandidateVerdict[]; added: NewCandidate[]; malformed: number } {
  const lines = out.split("\n").map((l) => l.trim().replace(/^[-*>\s`]+/, "").replace(/\*\*/g, "").replace(/`+$/, "").trim()).filter(Boolean);
  const verdicts: ScriptVerdict[] = [];
  const candidates: CandidateVerdict[] = [];
  const added: NewCandidate[] = [];
  let malformed = 0;
  let cur: { kind: "script" | "candidate" | "new"; head: string; f: Partial<Record<(typeof FIELDS)[number], string>> } | null = null;
  const validBuild = (f: NonNullable<typeof cur>["f"], needsReplaces: boolean) =>
    ["repo", "global"].includes((f.level ?? "").toLowerCase()) && (!needsReplaces || f.replaces) && f.params && f.output && !(f.effects && !["read", "write"].includes(f.effects.toLowerCase()));
  const close = () => {
    if (!cur) return;
    const f = cur.f;
    const spec = { level: f.level?.toLowerCase(), replaces: f.replaces, params: f.params, output: f.output, saving: f.saving, effects: f.effects?.toLowerCase(), examples: f.examples };
    if (cur.kind === "new") {
      if (cur.head && f.params && f.output && ticketIds(f.examples).length) added.push({ intent: cur.head.slice(0, 300), params: f.params, output: f.output.slice(0, 300), tickets: ticketIds(f.examples) });
      else malformed++;
    } else if (cur.kind === "candidate") {
      const m = cur.head.match(/^(\w+)\s+#?(\d+)$/);
      const verdict = m?.[1].toLowerCase() as CandidateVerdictName | undefined;
      const bad = !m || !CANDIDATE_VERDICTS.includes(verdict!) || !f.why || (f.name && badSkillName(f.name))
        || (verdict === "ask" && !f.question) || (verdict === "build" && !validBuild(f, false));
      if (bad) malformed++;
      else candidates.push({ verdict: verdict!, id: Number(m![2]), name: f.name ?? null, why: f.why!.slice(0, 1000), question: (f.question ?? "").slice(0, 500), spec });
    } else {
      const m = cur.head.match(/^(\w+)\s+(\S+)$/);
      const verdict = m?.[1].toLowerCase() as Verdict | undefined;
      const bad = !m || !VERDICTS.includes(verdict!) || badSkillName(m[2]) || !f.why
        || (verdict === "ask" && !f.question)
        || (verdict === "build" && !validBuild(f, true));
      if (bad) malformed++;
      else verdicts.push({ verdict: verdict!, name: m![2], why: f.why!.slice(0, 1000), question: (f.question ?? "").slice(0, 500), spec });
    }
    cur = null;
  };
  for (const line of lines) {
    const h = line.match(/^(script|candidate|new-candidate)\s*:\s*(.*)$/i);
    if (h) { close(); cur = { kind: h[1].toLowerCase() === "script" ? "script" : h[1].toLowerCase() === "candidate" ? "candidate" : "new", head: h[2].trim(), f: {} }; continue; }
    if (/^(proposal\s*:|none\.?$)/i.test(line)) { close(); continue; }
    const k = cur && line.match(FIELD_RE);
    if (k && cur) { const key = k[1].toLowerCase(); cur.f[(key === "args" ? "params" : key === "prints" ? "output" : key) as (typeof FIELDS)[number]] ??= k[2].trim(); }
  }
  close();
  return { verdicts: verdicts.slice(0, MAX_VERDICTS), candidates: candidates.slice(0, MAX_VERDICTS), added: added.slice(0, MAX_VERDICTS), malformed: malformed + Math.max(0, verdicts.length - MAX_VERDICTS) + Math.max(0, candidates.length - MAX_VERDICTS) };
}

// claude -p --output-format json gives the answer and its usage; anything else is read as
// plain text, with tokens estimated from its length so the budget still counts it.
export function readAnswer(out: string, prompt: string) {
  try {
    const j = JSON.parse(out);
    if (j && typeof j === "object" && typeof j.result === "string") {
      const u = j.usage ?? {};
      return { text: j.result as string, input: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), output: u.output_tokens ?? 0, usd: typeof j.total_cost_usd === "number" ? j.total_cost_usd : null, error: j.is_error === true };
    }
  } catch {}
  return { text: out, input: Math.ceil(prompt.length / 4), output: Math.ceil(out.length / 4), usd: null, error: false };
}

// An open request that already asks for this, from anyone.
function alreadyAsked(db: Database, text: string) {
  const n = normal(text);
  return openAsks(db, "maintainer").some((a) => normal(a.text) === n);
}

export type ScriptOutcome = { script: string; verdict: string; applied: string; ask: number | null; job: number | null };
export type LearnerResult = { ran: boolean; why: string; status?: "done" | "failed" | "unreadable"; filed: { id: number; title: string }[]; skipped: string[]; scripts: ScriptOutcome[]; malformed: number };

const openAskOf = (db: Database, key: string) => (filed(db, key) ? Number(getMeta(db, `learner:${key}`)!.slice(5)) : null);

// What the person decided (`factory learn decide`), kept as data so no one parses the markdown: learner:decision:<subject> = {answer, at, ask}.
type Decision = { answer: "yes" | "no"; at: string; ask: number; why: string | null };
const decisionOf = (db: Database, subject: string): Decision | null => {
  try { return JSON.parse(getMeta(db, `learner:decision:${subject}`) ?? "null"); } catch { return null; }
};
const daysSince = (at: string, now: string) => (Date.parse(now) - Date.parse(at)) / 86_400_000;
// The function contract a build job carries: the learner's params and output, and real past invocations from tool_calls
// (the learner's EXAMPLES: ticket ids first, then the newest tickets that made the run).
// A candidate's own occurrences (its evidence), the learner's tickets first, one a ticket: the real calls with their whole commands.
function candidateExamples(db: Database, id: number, tickets: number[]): Example[] {
  const c = listCandidates(db).find((x) => x.id === id);
  if (!c) return [];
  const byTicket = new Map<number, StoredCandidate["evidence"][number]>();
  for (const e of [...c.evidence].sort((a, b) => b.last.localeCompare(a.last))) if (!byTicket.has(e.ticket)) byTicket.set(e.ticket, e);
  const order = [...tickets.filter((t) => byTicket.has(t)), ...[...byTicket.keys()].filter((t) => !tickets.includes(t))];
  return order.slice(0, MAX_EXAMPLES).map((t) => ({ ticket: t, calls: occurrenceCalls(db, byTicket.get(t)!) }));
}
export function buildSpec(db: Database, spec: ScriptVerdict["spec"], scope: string, candidate: number | null = null): Spec {
  const tickets = ticketIds(spec.examples);
  const examples = candidate == null ? buildExamples(db, spec.replaces ?? "", tickets) : candidateExamples(db, candidate, tickets);
  return { level: scope === "global" ? "global" : "repo", replaces: spec.replaces ?? "", params: parseParams(spec.params), output: spec.output ?? "", saving: spec.saving ?? "", effects: spec.effects === "write" ? "write" : "read", examples };
}
const jobNote = (job: Job, created: boolean) => `${created ? "queued for" : "already queued for"} the scripter (job #${job.id})`;

// `factory learn decide <ask> yes|no ["<why>"]`: the person's answer to a question the learner put to Overwatch.
// It closes the ask, writes a Decisions entry in the learner's memory file, keeps the answer as data, and
// for a yes on a build approval queues the scripter job the learner would have queued.
export function decide(db: Database, o: { id: number; answer: string; words?: string | null; dir: string; slug: string; run: Run; now: string }) {
  const answer = o.answer.toLowerCase();
  if (answer !== "yes" && answer !== "no") throw new Error('usage: factory learn decide <ask id> yes|no ["<why>"]');
  const a = db.query("SELECT * FROM asks WHERE id = ?").get(o.id) as { from_agent: string; to_agent: string; to_repo: string | null; text: string; done_at: string | null; request: number | null } | null;
  if (!a || a.request != null) throw new Error(`no note #${o.id}; factory asks overwatch lists the open ones`);
  if (a.from_agent !== "learner" || a.to_agent !== "overwatch" || a.to_repo) throw new Error(`note #${o.id} isn't a question from the learner to Overwatch, so it has no learner decision to record; close it with factory asks done ${o.id}`);
  if (a.done_at) throw new Error(`note #${o.id} is already closed`);
  const key = (db.query("SELECT key FROM meta WHERE value = ? AND key LIKE 'learner:script-ask:%'").get(`note:${o.id}`) as { key: string } | null)?.key.slice("learner:".length) ?? null;
  const kind = key?.startsWith("script-ask:approve:") ? "approve" : key?.startsWith("script-ask:budget:") ? "budget" : key ? "question" : "other";
  const name = key ? key.slice(key.lastIndexOf(":") + 1) : null;
  const subject = name ? `script ${name}` : `ask: ${oneLineText(a.text, 80)}`;
  const what = kind === "approve" ? (answer === "yes" ? "approved build" : "declined build")
    : kind === "budget" ? (answer === "yes" ? "agreed: archive a script or raise budget.scripts" : "declined: neither archive nor raise budget.scripts")
    : `answered ${answer} to "${oneLineText(a.text, 120)}"`;
  const words = o.words?.trim() || null;
  let job: Job | null = null;
  db.transaction(() => {
    doneAsk(db, o.id, o.now);
    setMeta(db, `learner:decision:${kind === "approve" && name ? `script:${name}` : key ?? `ask:${o.id}`}`, JSON.stringify({ answer, at: o.now, ask: o.id, why: words } satisfies Decision));
    if (kind === "approve" && answer === "yes" && name) {
      const saved = (() => { try { return JSON.parse(getMeta(db, `learner:spec:${name}`) ?? "null"); } catch { return null; } })();
      const spec: ScriptVerdict["spec"] = saved?.spec ?? {};
      const candidate = typeof saved?.candidate === "number" ? saved.candidate : null;
      const r = enqueue(db, {
        kind: "build", name, spec: buildSpec(db, spec, spec.level ?? "repo", candidate), approval: `ask #${o.id}`, now: o.now,
        why: [`- ${saved?.why ?? "Approved build."}`, `- Approved by the person (ask #${o.id})${words ? `: "${oneLineText(words, 300)}"` : ""}.`, saved ? `- From learner run #${saved.run} on ${String(saved.at).slice(0, 10)} (${saved.model}); script verdict: build.` : ""].filter(Boolean).join("\n"),
      });
      job = r.job;
    }
    // The candidate behind the approval follows the person's answer: building on a yes, dismissed on a no.
    const cid = kind === "approve" && name ? Number(getMeta(db, `learner:candidate-of:${name}`)) : NaN;
    if (Number.isInteger(cid) && cid > 0) {
      try {
        setCandidateState(db, cid, answer === "yes" ? "building" : "dismissed");
        if (answer === "no") setMeta(db, `learner:decision:candidate:${cid}`, JSON.stringify({ answer, at: o.now, ask: o.id, why: words } satisfies Decision));
      } catch { /* the candidate aged out of the pool */ }
    }
  })();
  const entry = appendDecision(o.dir, { at: o.now, subject, what, words, ask: o.id });
  return { entry, kind, job };
}
const oneLineText = (s: string, n: number) => s.replace(/\s+/g, " ").trim().slice(0, n);

// A script verdict, applied (inside the run's transaction): its script_decisions row, and what it changes.
type ApplyContext = { digest: Digest; cfg: ScriptsSettings; repo: string; run: number; model: string; slug: string; runner: Run; now: string; hold: string | null; declinedDays: number };
// `candidate`: the pool's candidate a build or ask is for (applyCandidate), which needs no script to exist for an ask.
function applyVerdict(db: Database, v: ScriptVerdict, o: ApplyContext & { candidate?: StoredCandidate }): ScriptOutcome | null {
  const row = o.digest.scripts.find((x) => x.name === v.name);
  if (v.verdict === "build" ? row && row.state !== "archived" : !row && !o.candidate) return null; // builds what exists, or judges what doesn't
  const base = { slug: o.slug, run: o.runner, now: o.now };
  const evidence = (extra: string[] = []) => [`- ${v.why}`, ...extra, `- From learner run #${o.run} on ${o.now.slice(0, 10)} (${o.model}); script verdict: ${v.verdict}.`].join("\n");
  const numbers = row ? `- Numbers: ${row.runs} runs, error rate ${row.error_rate ?? "n/a"}, adoption ${row.adoption ?? "n/a"}, ${row.tickets_since_trial} tickets since the trial began, ${row.calls_saved} calls saved.` : "";
  let askId: number | null = null, applied = "recorded", jobId: number | null = null;
  // A question for the person, through Overwatch; the same question isn't asked while it is open.
  const toOverwatch = (key: string, text: string, why: string) => {
    const open = openAskOf(db, key);
    if (open) return open;
    return file(db, { keys: [key], text, evidence: why, to: "overwatch", ...base }).id;
  };
  const scope = row?.scope ?? v.spec.level ?? "repo";
  const where = scope === "global" ? "~/.factory/scripts/" : ".factory/scripts/";
  const spec = v.spec;
  const specText = `Level ${spec.level ?? scope}; replaces: ${spec.replaces ?? "?"}; params: ${spec.params ?? "none"}; output: ${spec.output ?? "?"}; saving: ${spec.saving ?? "?"}; effects: ${spec.effects ?? "read"}.`;
  let why = v.why;
  const declined = v.verdict === "build" ? decisionOf(db, `script:${v.name}`) : null;
  const approved = declined?.answer === "yes" ? declined : null;
  if (declined?.answer === "no" && daysSince(declined.at, o.now) < o.declinedDays) {
    // The person said no: not asked again (nor built) until that has aged out.
    applied = `skipped: the person declined it on ${declined.at.slice(0, 10)} (ask #${declined.ask})`;
    why = `Not applied: ${applied}. ${v.why}`;
  } else if ((v.verdict === "build" || v.verdict === "fix") && o.hold) {
    askId = toOverwatch(`script-ask:budget:${v.name}`, `Archive a script or raise budget.scripts? The learner wants to ${v.verdict} "${v.name}" but ${o.hold}.`, evidence([`- Wanted: ${v.verdict} ${v.name}.`, specText, numbers].filter(Boolean)));
    applied = "asked Overwatch (budget.scripts has nothing left)";
  } else if (v.verdict === "build" && needsApproval(o.cfg.auto_create, spec.effects) && !approved) {
    askId = toOverwatch(`script-ask:approve:${v.name}`, `Build script "${v.name}"? scripts.auto_create is ${o.cfg.auto_create}, so this ${spec.effects === "write" ? "write " : ""}script waits for you.`, evidence([specText]));
    setMeta(db, `learner:spec:${v.name}`, JSON.stringify({ spec, why: v.why, run: o.run, model: o.model, at: o.now, candidate: o.candidate?.id ?? null }));
    applied = "asked Overwatch (script needs approval)";
  } else if (v.verdict === "build") {
    const r = enqueue(db, { kind: "build", name: v.name, spec: buildSpec(db, spec, scope, o.candidate?.id ?? null), approval: approved ? `ask #${approved.ask}` : "auto_create", why: evidence([`- Spec: ${specText}`, ...(approved ? [`- Approved by the person (ask #${approved.ask}).`] : [])]), now: o.now });
    jobId = r.job.id;
    applied = jobNote(r.job, r.created);
  } else if (v.verdict === "fix") {
    const s0 = listScripts({ repo: o.repo, all: true }).find((x) => x.name === v.name);
    const fixSpec: Spec = { level: scope === "global" ? "global" : "repo", replaces: s0?.replaces.join(" > ") ?? "", params: parseParams(s0?.params), output: s0?.output ?? s0?.description ?? "", saving: "", effects: s0?.effects === "write" ? "write" : "read", examples: fixExamples(db, v.name, scope), fix: numbers };
    const r = enqueue(db, { kind: "fix", name: v.name, spec: fixSpec, approval: "auto_create", why: evidence([numbers].filter(Boolean)), now: o.now });
    jobId = r.job.id;
    applied = jobNote(r.job, r.created);
  } else if (v.verdict === "ask") {
    askId = toOverwatch(`script-ask:${v.name}`, v.question, evidence([numbers].filter(Boolean)));
    applied = "asked Overwatch";
  } else if (v.verdict === "promote") {
    const c = o.cfg;
    const short = row!.state === "live" ? "already live" : row!.state === "archived" ? "archived" : row!.tickets_since_trial < c.trial_tickets ? `${row!.tickets_since_trial} of scripts.trial_tickets ${c.trial_tickets} trial tickets` : (row!.adoption ?? 0) < c.min_adoption ? `adoption ${row!.adoption ?? "n/a"} below scripts.min_adoption ${c.min_adoption}` : null;
    if (short) { why = `Not applied: ${short}. ${v.why}`; applied = `refused: ${short}`; }
    else {
      db.query("INSERT INTO script_state (script, scope, state, trial_at, updated_at) VALUES (?, ?, 'live', NULL, ?) ON CONFLICT(script, scope) DO UPDATE SET state = 'live', updated_at = excluded.updated_at").run(v.name, scope, o.now);
      applied = "live";
    }
  } else if (v.verdict === "archive") {
    // The daemon moves the file itself (scripts belong to the scripter and the daemon, not the maintainer).
    try { archiveScript(db, { name: v.name, repo: o.repo, now: o.now }); applied = `archived, moved to ${where}.archive/`; }
    catch { db.query("INSERT INTO script_state (script, scope, state, trial_at, updated_at) VALUES (?, ?, 'archived', NULL, ?) ON CONFLICT(script, scope) DO UPDATE SET state = 'archived', updated_at = excluded.updated_at").run(v.name, scope, o.now); applied = "archived"; }
  }
  db.query("INSERT INTO script_decisions (script, verdict, why, run, at, ask) VALUES (?, ?, ?, ?, ?, ?)").run(v.name, v.verdict, why, o.run, o.now, askId == null ? null : String(askId));
  return { script: v.name, verdict: v.verdict, applied, ask: askId, job: jobId };
}

// A script name from a candidate's intent: its words, lowercase, joined by dashes.
const nameFrom = (intent: string) => intent.toLowerCase().replace(/<[^>]*>/g, " ").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");

// A CANDIDATE verdict, applied. skip leaves it in the pool; dismiss sets its state and is remembered like a declined build (it stays dismissed
// across pool refreshes, with the learner's why); build and ask take the script path (applyVerdict) and move the candidate on: `asked` with the ask
// as its request when a question went to the person, `building` when the job was queued. null: no such live candidate, or a bad name.
function applyCandidate(db: Database, v: CandidateVerdict, o: ApplyContext): ScriptOutcome | null {
  const c = listCandidates(db).find((x) => x.id === v.id);
  if (!c || !["new", "asked", "building"].includes(c.state)) return null;
  const label = `candidate #${c.id}`;
  if (v.verdict === "skip") return { script: label, verdict: "skip", applied: "left in the pool", ask: null, job: null };
  if (v.verdict === "dismiss") {
    setCandidateState(db, c.id, "dismissed");
    setMeta(db, `learner:decision:candidate:${c.id}`, JSON.stringify({ answer: "no", at: o.now, ask: 0, why: v.why } satisfies Decision));
    return { script: label, verdict: "dismiss", applied: "dismissed", ask: null, job: null };
  }
  const name = v.name ?? nameFrom(c.intent);
  if (!name || badSkillName(name)) return null;
  const r = applyVerdict(db, { verdict: v.verdict, name, why: v.why, question: v.question, spec: { ...v.spec, replaces: v.spec.replaces ?? c.intent } }, { ...o, candidate: c });
  if (!r) return null;
  setMeta(db, `learner:candidate-of:${name}`, String(c.id));
  setMeta(db, `learner:candidate-name:${c.id}`, name);
  if (r.ask != null) setCandidateState(db, c.id, "asked", r.ask);
  else if (r.job != null) setCandidateState(db, c.id, "building");
  return r;
}

// NEW-CANDIDATE: the learner adds a candidate to the pool, found_by learner; null when none of its tickets made a call.
function applyNewCandidate(db: Database, n: NewCandidate, now: string): ScriptOutcome | null {
  const c = addCandidate(db, { intent: n.intent, params: parseParams(n.params).map((p) => ({ name: p.name, example: p.meaning })), output: n.output, tickets: n.tickets, now: new Date(now) });
  return c && { script: `candidate #${c.id}`, verdict: "new-candidate", applied: `added to the pool as #${c.id}`, ask: null, job: null };
}

// One learner run, when it's due and nothing holds it (`force` skips the schedule, never the
// holds). The call runs outside any transaction; the run's record and its requests land in one.
export function runLearner(db: Database, o: { dir: string; repo: string; slug: string; run: Run; now: string; force?: boolean; commit?: (fn: () => void) => void }): LearnerResult {
  const now = new Date(o.now);
  const due = learnerDue(db, o.repo, now);
  if (!due.due && !o.force) return { ran: false, why: due.why, filed: [], skipped: [], scripts: [], malformed: 0 };
  const held = learnerHold(db, o.repo, now);
  if (held) return { ran: false, why: held, filed: [], skipped: [], scripts: [], malformed: 0 };
  const agent = loadAgent(o.repo, "learner");
  if (!agent) throw new Error("no learner agent: neither ~/.factory/agents/learner.md nor the shipped agents/learner.md is there");
  const digest = learnerDigest(db, o.repo, now);
  const cfg = scriptsConfig(readFactory(o.repo), readAccount());
  const notes = openAsks(db, "learner"); // factory ask learner: read now, handled once the run answers
  // The neighbour map first (stable, cached), then its role, the digest and any notes for it.
  const prompt = [factoryMap(db, null), learnerPrompt(agent.prompt as string, digest), memorySection(o.dir, learnOf(o.repo)), notesSection(notes)].filter(Boolean).join("\n\n");
  const hold = learnerHold(db, o.repo, now, Math.ceil(prompt.length / 4));
  if (hold) return { ran: false, why: hold, filed: [], skipped: [], scripts: [], malformed: 0 };
  const model = pinModel(typeof agent.model === "string" ? agent.model : "sonnet")!;
  let a = { text: "", input: 0, output: 0, usd: null as number | null, error: true }, code = 0, why: string | null = null;
  try {
    const r = o.run(["claude", "-p", "--model", model, "--output-format", "json", prompt]);
    code = r.code;
    a = readAnswer(r.out, prompt);
    if (code !== 0 || a.error) why = `exit ${code}: ${a.text.split("\n")[0].slice(0, 160)}`;
  } catch (e) { why = (e as Error).message.slice(0, 160); a.input = Math.ceil(prompt.length / 4); }
  const parsed = why ? null : parseProposals(a.text);
  const found = why || !cfg.enabled ? { verdicts: [], candidates: [], added: [], malformed: 0 } : parseVerdicts(a.text);
  const proposals = parsed ?? (found.verdicts.length || found.candidates.length || found.added.length ? [] : null);
  const status = why ? "failed" : proposals ? "done" : "unreadable";
  const out: LearnerResult = { ran: true, why: why ?? (proposals ? due.why : "unreadable answer"), status, filed: [], skipped: [], scripts: [], malformed: found.malformed };
  (o.commit ?? ((fn) => db.transaction(fn)()))(() => {
    const id = Number(db.query("INSERT INTO learner_runs (started_at, ended_at, model, status, why, merged, tokens_in, tokens_out, usd, proposals) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(o.now, new Date().toISOString(), model, status, status === "done" ? null : out.why, mergedWork(db), a.input, a.output, a.usd, proposals?.length ?? 0).lastInsertRowid);
    for (const p of proposals ?? []) {
      const key = `suggest:${normal(p.change)}`;
      if (filed(db, key) || alreadyAsked(db, p.change)) { out.skipped.push(p.change); continue; }
      const evidence = [
        `- ${p.why}`,
        `- From learner run #${id} on ${o.now.slice(0, 10)} (${model}), over the newest ${digest.tickets.finished} finished tickets; learn.target: ${digest.target}.`,
      ].join("\n");
      out.filed.push(file(db, { keys: [key], text: p.change, evidence, slug: o.slug, run: o.run, now: o.now }));
    }
    // Script verdicts: judged against budget.scripts as it stands now (not the learner's own hold).
    const hold = scriptsHold(db, o.repo, now);
    for (const v of status === "done" ? found.verdicts : []) {
      const r = applyVerdict(db, v, { digest, cfg, repo: o.repo, run: id, model, slug: o.slug, runner: o.run, now: o.now, hold, declinedDays: learnOf(o.repo).memory_declined_days ?? MEMORY_DECLINED_DAYS });
      if (!r) { out.malformed++; continue; }
      out.scripts.push(r);
    }
    // Candidates the learner adds, then its verdicts on the pool's.
    for (const n of status === "done" ? found.added : []) {
      const r = applyNewCandidate(db, n, o.now);
      if (!r) { out.malformed++; continue; }
      out.scripts.push(r);
    }
    const ctx = { digest, cfg, repo: o.repo, run: id, model, slug: o.slug, runner: o.run, now: o.now, hold, declinedDays: learnOf(o.repo).memory_declined_days ?? MEMORY_DECLINED_DAYS };
    for (const v of status === "done" ? found.candidates : []) {
      const r = applyCandidate(db, v, ctx);
      if (!r) { out.malformed++; continue; }
      out.scripts.push(r);
    }
    if (status === "done") takeNotes(db, "learner", o.now);
    db.query("UPDATE learner_runs SET filed = ? WHERE id = ?").run(out.filed.length ? out.filed.map((f) => f.id).join(",") : null, id);
  });
  if (status === "done") {
    try { appendNotes(o.dir, o.now, parseRemember(a.text)); } catch (e) { console.error(`learner memory: ${(e as Error).message}`); }
  }
  return out;
}
