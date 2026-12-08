// The Scripts page's one data source (docs/scripts-plan.md, "The page"): the library, the candidates, the learner's
// decisions and the scripts budget in one object. `factory script page --json` prints it and the daemon writes it to
// scripts.json for the page, checked against lib/scripts.js, as it does metrics.json.
import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { openAsks } from "./ask.ts";
import { scriptsBudget } from "./learner.ts";
import { readAccount } from "./account.ts";
import { readFactory } from "./runner.ts";
import { briefLines, listScripts, scriptRuns, scriptsConfig, type AutoCreate, type ScriptRun } from "./scripts.ts";
import { scriptStats, type ScriptStat } from "./scriptstats.ts";
import { parseParams, type Param } from "./scriptjobs.ts";
import { callRuns, shape } from "./toolcalls.ts";
import { bySaving, coveredBy, occurrenceCalls, refreshPool } from "./candidates/pool.ts";
import type { Param as CandidateParam } from "./candidates/types.ts";
import { commandOf } from "./learner.ts";
import { getMeta } from "./db.ts";

export const SOURCE_CAP = 20 * 1024;
export const JOBS_RECENT = 20;
const DAY = 86400_000;
const kb = (n: number) => +(n / 1024).toFixed(2);

export type PageAsk = { id: number; to: string; text: string; state: "open" | "delivered" | "done" } | null;
export type PageScript = Omit<ScriptStat, "avg_output_kb"> & {
  avg_output_kb: number | null;
  effects: string | null; roles: string[]; description: string | null; usage: string | null; origin: string | null; problems: string[];
  replaces: { label: string; avg_output_kb: number | null }[];
  brief: string[] | null;
  history: {
    trial_at: string | null; request: string | null; state_at: string | null;
    decisions: { verdict: string; why: string | null; at: string; ask: PageAsk }[];
    events: { at: string; kind: string; text: string }[];
  };
  source: string; source_cut: number;
  recent_runs: ScriptRun[];
  // What the scripter spent writing (build) and fixing (fix) it, all time: tokens, dollars and how many jobs. Zeros when none.
  cost: { build: JobCost; fix: JobCost; total_tokens: number };
  params: Param[] | null; output: string | null; // the function's shape, from the header; null when the script has none
};
export type JobCost = { input: number; output: number; usd: number | null; runs: number };
export type PageJob = {
  id: number; kind: "build" | "fix"; name: string; scope: "repo" | "global"; status: "queued" | "running" | "done" | "failed" | "held"; why: string | null;
  tokens_in: number; tokens_out: number; usd: number | null; runs: number; started_at: string | null; done_at: string | null; result: string | null;
};
// One pool candidate (candidates/pool.ts) as the page shows it: a function (intent, params, output), where it was seen, and one example.
export type PageCandidate = {
  id: number; intent: string;
  name: string | null; // the script the learner chose for it, once it has built or asked; else null
  params: CandidateParam[]; output: string; found_by: string[];
  tickets: number; runs: number; out_kb: number | null;
  example: { ticket: number; role: string | null; commands: string[] } | null; // the newest occurrence: its ticket, the stage it ran in, the whole commands
  state: "new" | "asked" | "building" | "dismissed"; dependent: boolean;
  request: { id: number; name: string | null; spec: string | null; at: string; delivered_at: string | null } | null; // the ask the learner filed for it
  why: string | null; when: string | null; // for a dismissed one: the learner's (or the person's) reason, and when
};
export type ScriptsPage = {
  at: string;
  auto_create: AutoCreate; // scripts.auto_create: which scripts the learner may build without asking
  totals: { scripts_in_use: number; calls_saved: number; output_saved_kb: number; runs: number; misses: number; calls_per_ticket: [number | null, number | null]; candidates: number; build_tokens_30d: number };
  budget: ReturnType<typeof scriptsBudget> | null;
  scripts: PageScript[];
  candidates: PageCandidate[];
  jobs: PageJob[]; // the scripter's open jobs and its last JOBS_RECENT finished ones, newest first
  decisions: { id: number; script: string; verdict: string; why: string | null; at: string; ask: PageAsk }[];
};

const askOf = (db: Database, id: string | null): PageAsk => {
  if (id == null) return null;
  const a = db.query("SELECT id, to_agent, text, delivered_at, done_at FROM asks WHERE id = ?").get(Number(id)) as { id: number; to_agent: string; text: string; delivered_at: string | null; done_at: string | null } | null;
  return a && { id: a.id, to: a.to_agent, text: a.text, state: a.done_at ? "done" : a.delivered_at ? "delivered" : "open" };
};

// Calls per ticket in the 30 days to `now`, and in the 30 before.
function callsPerTicket(db: Database, now: number): [number | null, number | null] {
  const at = (from: number, to: number) => {
    const r = db.query("SELECT COUNT(*) AS n, COUNT(DISTINCT ticket) AS t FROM tool_calls WHERE at >= ? AND at < ?").get(new Date(from).toISOString(), new Date(to).toISOString()) as { n: number; t: number };
    return r.t ? +(r.n / r.t).toFixed(1) : null;
  };
  return [at(now - 30 * DAY, now + 1), at(now - 60 * DAY, now - 30 * DAY)];
}

const noCost = (): JobCost => ({ input: 0, output: 0, usd: null, runs: 0 });
// What each script cost to build and to fix, from its jobs (all time), keyed "scope/name". tokens count every job (a failed one spent them too); runs counts the jobs that finished (done).
function jobCosts(db: Database): Map<string, { build: JobCost; fix: JobCost }> {
  const out = new Map<string, { build: JobCost; fix: JobCost }>();
  try {
    for (const r of db.query("SELECT kind, name, scope, SUM(tokens_in) AS i, SUM(tokens_out) AS o, SUM(usd) AS u, SUM(status = 'done') AS n FROM script_jobs GROUP BY kind, name, scope").all() as { kind: "build" | "fix"; name: string; scope: string; i: number; o: number; u: number | null; n: number }[]) {
      const e = out.get(`${r.scope}/${r.name}`) ?? out.set(`${r.scope}/${r.name}`, { build: noCost(), fix: noCost() }).get(`${r.scope}/${r.name}`)!;
      e[r.kind] = { input: r.i ?? 0, output: r.o ?? 0, usd: r.u, runs: r.n ?? 0 };
    }
  } catch { /* an old database */ }
  return out;
}

// The open jobs and the last JOBS_RECENT finished ones, newest first.
function pageJobs(db: Database): PageJob[] {
  try {
    const cols = "id, kind, name, scope, status, why, tokens_in, tokens_out, usd, runs, started_at, done_at, result";
    const open = db.query(`SELECT ${cols} FROM script_jobs WHERE status IN ('queued', 'running', 'held') ORDER BY id DESC`).all() as PageJob[];
    const done = db.query(`SELECT ${cols} FROM script_jobs WHERE status IN ('done', 'failed') ORDER BY id DESC LIMIT ?`).all(JOBS_RECENT) as PageJob[];
    return [...open, ...done];
  } catch { return []; } // an old database
}

// Tokens the scripter spent on writing new scripts in the 30 days to `now`.
function buildTokens30d(db: Database, now: number): number {
  try {
    const r = db.query("SELECT SUM(r.tokens_in + r.tokens_out) AS n FROM script_job_runs r JOIN script_jobs j ON j.id = r.job WHERE j.kind = 'build' AND r.at >= ?").get(new Date(now - 30 * DAY).toISOString()) as { n: number | null };
    return r.n ?? 0;
  } catch { return 0; }
}

export function scriptsPage(db: Database, o: { repo?: string | null; now?: string; home?: string } = {}): ScriptsPage {
  const nowIso = o.now ?? new Date().toISOString();
  const now = Date.parse(nowIso);
  const where = { repo: o.repo, home: o.home };
  const stats = scriptStats(db, { now: nowIso, ...where });
  const stat = new Map(stats.scripts.map((s) => [`${s.scope}/${s.name}`, s]));
  const runs = callRuns(db);

  // What each call shape's output averages, for the labels a script replaces.
  const bytes = new Map<string, { n: number; sum: number }>();
  for (const r of runs) for (const c of r) { const k = shape(c.tool, c.input), b = bytes.get(k) ?? bytes.set(k, { n: 0, sum: 0 }).get(k)!; b.n++; b.sum += c.output_bytes; }
  const avg = (label: string) => { const b = bytes.get(label); return b ? kb(b.sum / b.n) : null; };

  const costs = jobCosts(db);
  const state = db.query("SELECT state, trial_at, request, updated_at FROM script_state WHERE script = ? AND scope = ?");
  const decided = db.query("SELECT verdict, why, at, ask FROM script_decisions WHERE script = ? ORDER BY id");
  const scripts = listScripts({ ...where, all: true }).map((s): PageScript => {
    const st = stat.get(`${s.scope}/${s.name}`)!;
    const row = state.get(s.name, s.scope) as { trial_at: string | null; request: string | null; updated_at: string } | null;
    const decisions = (decided.all(s.name) as { verdict: string; why: string | null; at: string; ask: string | null }[]).map((d) => ({ verdict: d.verdict, why: d.why, at: d.at, ask: askOf(db, d.ask) }));
    const events = [
      ...(row?.trial_at ? [{ at: row.trial_at, kind: "trial", text: row.request ? `on trial, answering request #${row.request}` : "on trial" }] : []),
      ...decisions.map((d) => ({ at: d.at, kind: d.verdict, text: d.why ?? "" })),
      ...(row && row.updated_at !== row.trial_at ? [{ at: row.updated_at, kind: st.state, text: `now ${st.state}` }] : []),
    ].sort((a, b) => a.at.localeCompare(b.at));
    const text = readFileSync(s.path, "utf8");
    const source = Buffer.from(text).subarray(0, SOURCE_CAP).toString("utf8");
    const { avg_output_kb, ...rest } = st;
    return {
      ...rest, avg_output_kb,
      effects: s.effects ?? null, roles: s.roles, description: s.description ?? null, usage: s.usage ?? null, origin: s.origin ?? null, problems: s.errors,
      replaces: s.replaces.map((label) => ({ label, avg_output_kb: avg(label) })),
      brief: s.archived ? null : briefLines({ usage: s.usage ?? "", description: s.description ?? "", replaces: s.replaces }),
      history: { trial_at: row?.trial_at ?? null, request: row?.request ?? null, state_at: row?.updated_at ?? null, decisions, events },
      source, source_cut: Math.max(0, Buffer.byteLength(text) - Buffer.byteLength(source)),
      recent_runs: scriptRuns(db, s.name, 10),
      cost: ((c) => ({ ...c, total_tokens: c.build.input + c.build.output + c.fix.input + c.fix.output }))(costs.get(`${s.scope}/${s.name}`) ?? { build: noCost(), fix: noCost() }),
      params: s.params == null ? null : parseParams(s.params), output: s.output ?? null,
    };
  });

  // The pool, refreshed: what no script replaces yet. A request the learner filed for one moves it on; a dismissed one keeps its reason.
  const replaces = listScripts(where).map((s) => s.replaces);
  const cfg = scriptsConfig(o.repo ? readFactory(o.repo) : undefined, readAccount());
  const askRow = db.query("SELECT id, text, why, at, delivered_at FROM asks WHERE id = ?");
  const candidates = refreshPool(db, cfg, new Date(nowIso))
    .filter((c) => c.state !== "replaced" && !replaces.some((r) => coveredBy(c.intent, r))).sort(bySaving)
    .map((c): PageCandidate => {
      const req = c.request == null ? null : askRow.get(c.request) as { id: number; text: string; why: string | null; at: string; delivered_at: string | null } | null;
      const name = getMeta(db, `learner:candidate-name:${c.id}`) ?? req?.text.match(/"([^"]+)"/)?.[1] ?? null;
      const dismissed = c.state === "dismissed" ? (() => { try { return JSON.parse(getMeta(db, `learner:decision:candidate:${c.id}`) ?? "null"); } catch { return null; } })() : null;
      const e = [...c.evidence].sort((a, b) => b.last.localeCompare(a.last))[0];
      const role = e ? (db.query("SELECT stage FROM sessions WHERE id = ?").get(e.session) as { stage: string } | null)?.stage ?? null : null;
      return {
        id: c.id, intent: c.intent, name, params: c.params, output: c.output, found_by: c.found_by,
        tickets: new Set(c.evidence.map((x) => x.ticket)).size, runs: c.evidence.length, out_kb: c.estimate.output_kb,
        example: e ? { ticket: e.ticket, role, commands: occurrenceCalls(db, e).map(commandOf) } : null,
        state: c.state as PageCandidate["state"], dependent: c.estimate.dependent,
        request: req && { id: req.id, name, spec: req.why?.match(/- (Level [^\n]*)/)?.[1] ?? null, at: req.at, delivered_at: req.delivered_at },
        why: dismissed?.why ?? null, when: dismissed?.at ?? null,
      };
    });

  const decisions = (db.query("SELECT id, script, verdict, why, at, ask FROM script_decisions ORDER BY id DESC LIMIT 50").all() as { id: number; script: string; verdict: string; why: string | null; at: string; ask: string | null }[])
    .map(({ ask, ...d }) => ({ ...d, ask: askOf(db, ask) }));

  const t = stats.totals;
  return {
    at: nowIso,
    auto_create: scriptsConfig(o.repo ? readFactory(o.repo) : undefined, readAccount()).auto_create,
    totals: { scripts_in_use: t.scripts_in_use, calls_saved: t.calls_saved, output_saved_kb: t.output_saved_kb, runs: t.runs, misses: t.misses, calls_per_ticket: callsPerTicket(db, now), candidates: candidates.filter((c) => c.state !== "dismissed" && !c.dependent).length, build_tokens_30d: buildTokens30d(db, now) },
    budget: o.repo ? scriptsBudget(db, o.repo, new Date(nowIso)) : null,
    scripts, candidates, jobs: pageJobs(db), decisions,
  };
}
