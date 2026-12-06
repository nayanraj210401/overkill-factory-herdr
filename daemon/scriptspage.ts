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
import { scriptStats, windows, type ScriptStat } from "./scriptstats.ts";
import { batchCandidates, callRuns, shape } from "./toolcalls.ts";

export const SOURCE_CAP = 20 * 1024;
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
};
export type PageCandidate = {
  run: string[]; example: string[]; tickets: number; times: number; output_kb: number | null;
  state: "new" | "asked" | "building"; dependent: boolean;
  request: { id: number; name: string | null; spec: string | null; at: string; delivered_at: string | null } | null;
};
export type ScriptsPage = {
  at: string;
  auto_create: AutoCreate; // scripts.auto_create: which scripts the learner may build without asking
  totals: { scripts_in_use: number; calls_saved: number; output_saved_kb: number; runs: number; misses: number; calls_per_ticket: [number | null, number | null]; candidates: number };
  budget: ReturnType<typeof scriptsBudget> | null;
  scripts: PageScript[];
  candidates: PageCandidate[];
  decisions: { id: number; script: string; verdict: string; why: string | null; at: string; ask: PageAsk }[];
};

const askOf = (db: Database, id: string | null): PageAsk => {
  if (id == null) return null;
  const a = db.query("SELECT id, to_agent, text, delivered_at, done_at FROM asks WHERE id = ?").get(Number(id)) as { id: number; to_agent: string; text: string; delivered_at: string | null; done_at: string | null } | null;
  return a && { id: a.id, to: a.to_agent, text: a.text, state: a.done_at ? "done" : a.delivered_at ? "delivered" : "open" };
};

// A run whose later calls must wait for what an earlier search found: a Glob or Grep, then a Read. A script can't
// batch those, since it doesn't know which file to read. A cheap reading of the shapes, not a proof.
const dependent = (run: string[]) => run.some((l, i) => l === "Read" && run.slice(0, i).some((x) => x === "Glob" || x === "Grep"));

// Calls per ticket in the 30 days to `now`, and in the 30 before.
function callsPerTicket(db: Database, now: number): [number | null, number | null] {
  const at = (from: number, to: number) => {
    const r = db.query("SELECT COUNT(*) AS n, COUNT(DISTINCT ticket) AS t FROM tool_calls WHERE at >= ? AND at < ?").get(new Date(from).toISOString(), new Date(to).toISOString()) as { n: number; t: number };
    return r.t ? +(r.n / r.t).toFixed(1) : null;
  };
  return [at(now - 30 * DAY, now + 1), at(now - 60 * DAY, now - 30 * DAY)];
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
    };
  });

  // Repeated runs of calls no script replaces yet; a request the learner filed for one moves it on.
  const replaced = new Set(listScripts(where).map((s) => s.replaces.join(" > ")).filter(Boolean));
  const requests = openAsks(db, "maintainer").filter((a) => a.from === "learner" && a.text.startsWith("Write factory script"));
  const candidates = batchCandidates(db, 12).filter((c) => !replaced.has(c.run.join(" > "))).map((c): PageCandidate => {
    const label = c.run.join(" > ");
    const req = requests.find((a) => a.why?.includes(label)) ?? null;
    const total = runs.flatMap((r) => windows(r, c.run)).reduce((n, w) => n + w.reduce((m, x) => m + x.output_bytes, 0), 0);
    return {
      run: c.run, example: c.example, tickets: c.tickets, times: c.times, output_kb: kb(total),
      state: !req ? "new" : req.delivered_at ? "building" : "asked", dependent: dependent(c.run),
      request: req && { id: req.id, name: req.text.match(/^Write factory script "([^"]+)"/)?.[1] ?? null, spec: req.why?.match(/- Spec: (.*)/)?.[1] ?? null, at: req.at, delivered_at: req.delivered_at },
    };
  });

  const decisions = (db.query("SELECT id, script, verdict, why, at, ask FROM script_decisions ORDER BY id DESC LIMIT 50").all() as { id: number; script: string; verdict: string; why: string | null; at: string; ask: string | null }[])
    .map(({ ask, ...d }) => ({ ...d, ask: askOf(db, ask) }));

  const t = stats.totals;
  return {
    at: nowIso,
    auto_create: scriptsConfig(o.repo ? readFactory(o.repo) : undefined, readAccount()).auto_create,
    totals: { scripts_in_use: t.scripts_in_use, calls_saved: t.calls_saved, output_saved_kb: t.output_saved_kb, runs: t.runs, misses: t.misses, calls_per_ticket: callsPerTicket(db, now), candidates: candidates.filter((c) => !c.dependent).length },
    budget: o.repo ? scriptsBudget(db, o.repo, new Date(nowIso)) : null,
    scripts, candidates, decisions,
  };
}
