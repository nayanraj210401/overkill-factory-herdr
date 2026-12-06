// What factory scripts save (docs/scripts-plan.md, "Measuring"): per script over a window, its runs and errors,
// the calls and output it saved against the run it replaces made by hand, the times a session that was told about
// it made that run by hand anyway (misses), and adoption. Cost is the maintainer's work on its requests.
import type { Database } from "bun:sqlite";
import { listScripts, type Script } from "./scripts.ts";
import { scriptWork } from "./scriptwork.ts";
import { callRuns, shape, type CallRow } from "./toolcalls.ts";

// The scripts a session's brief listed, written once its row exists. Independent of scripts.nudge.
export function recordListings(db: Database, session: number, listed: { name: string; scope: string }[], at: string) {
  const put = db.query("INSERT OR IGNORE INTO script_listings (session, script, scope, at) VALUES (?, ?, ?, ?)");
  for (const s of listed) put.run(session, s.name, s.scope, at);
}

export type ScriptStat = {
  name: string; scope: string; state: string;
  runs: number; errors: number; avg_output_kb: number | null;
  calls_saved: number;
  replaced_kb: number | null; output_saved_kb: number | null;
  misses: number; adoption: number | null;
  cost: { input: number; output: number }; // the maintainer's tokens on its requests (scriptwork.ts), all time
  daily: { day: string; runs: number; misses: number }[];
};
export type ScriptStats = {
  days: number; since: string;
  scripts: ScriptStat[];
  totals: { runs: number; misses: number; calls_saved: number; output_saved_kb: number; scripts_in_use: number };
};

const kb = (n: number) => +(n / 1024).toFixed(2);

// The windows of `run` whose call shapes equal `labels`, not overlapping, first to last.
export function windows(run: CallRow[], labels: string[]): CallRow[][] {
  const out: CallRow[][] = [];
  for (let i = 0; i + labels.length <= run.length; ) {
    if (labels.every((l, j) => shape(run[i + j].tool, run[i + j].input) === l)) { out.push(run.slice(i, i + labels.length)); i += labels.length; }
    else i++;
  }
  return out;
}

export function scriptStats(db: Database, o: { now?: string; days?: number; repo?: string | null; home?: string } = {}): ScriptStats {
  const now = Date.parse(o.now ?? new Date().toISOString());
  const days = o.days ?? 30;
  const since = new Date(now - days * 86400_000).toISOString();
  const dayList: string[] = [];
  for (let t = Date.parse(since.slice(0, 10)); t <= now; t += 86400_000) dayList.push(new Date(t).toISOString().slice(0, 10));
  const runs = callRuns(db);
  const listed = new Map<string, Set<number>>(); // "scope/name" -> sessions that listed it
  for (const r of db.query("SELECT session, script, scope FROM script_listings").all() as { session: number; script: string; scope: string }[]) {
    const k = `${r.scope}/${r.script}`;
    (listed.get(k) ?? listed.set(k, new Set()).get(k)!).add(r.session);
  }
  const work = scriptWork(db, { now: new Date(now) });
  const stateOf = db.query("SELECT state FROM script_state WHERE script = ? AND scope = ?");
  const runRows = db.query("SELECT exit, output_bytes, at FROM script_runs WHERE script = ? AND scope = ? AND at >= ?");

  const scripts = listScripts({ repo: o.repo, home: o.home, all: true }).map((s: Script): ScriptStat => {
    const state = s.archived ? "archived" : (stateOf.get(s.name, s.scope) as { state: string } | null)?.state ?? "trial";
    const mine = runRows.all(s.name, s.scope, since) as { exit: number; output_bytes: number; at: string }[];
    const errors = mine.filter((r) => r.exit !== 0).length;
    const avgBytes = mine.length ? mine.reduce((n, r) => n + r.output_bytes, 0) / mine.length : null;
    // The replaced run made by hand: every such window in the calls recorded, for its average output.
    const byHand = s.replaces.length ? runs.flatMap((r) => windows(r, s.replaces)) : [];
    const handBytes = byHand.length ? byHand.reduce((n, w) => n + w.reduce((m, c) => m + c.output_bytes, 0), 0) / byHand.length : null;
    const told = listed.get(`${s.scope}/${s.name}`);
    const missAt = byHand.filter((w) => told?.has(w[0].session as number) && w[0].at >= since).map((w) => w[0].at);
    const day = (at: string) => at.slice(0, 10);
    return {
      name: s.name, scope: s.scope, state,
      runs: mine.length, errors,
      avg_output_kb: avgBytes === null ? null : kb(avgBytes),
      calls_saved: mine.length * Math.max(0, s.replaces.length - 1),
      replaced_kb: handBytes === null ? null : kb(handBytes),
      output_saved_kb: handBytes === null ? null : kb(mine.length * (handBytes - (avgBytes ?? 0))),
      misses: missAt.length,
      adoption: mine.length + missAt.length ? +(mine.length / (mine.length + missAt.length)).toFixed(3) : null,
      cost: { input: Math.round(work.get(s.name)?.input ?? 0), output: Math.round(work.get(s.name)?.output ?? 0) },
      daily: dayList.map((d) => ({ day: d, runs: mine.filter((r) => day(r.at) === d).length, misses: missAt.filter((a) => day(a) === d).length })),
    };
  });
  const inUse = scripts.filter((s) => s.state === "trial" || s.state === "live");
  return {
    days, since, scripts,
    totals: {
      runs: scripts.reduce((n, s) => n + s.runs, 0), misses: scripts.reduce((n, s) => n + s.misses, 0),
      calls_saved: scripts.reduce((n, s) => n + s.calls_saved, 0),
      output_saved_kb: +scripts.reduce((n, s) => n + (s.output_saved_kb ?? 0), 0).toFixed(2),
      scripts_in_use: inUse.length,
    },
  };
}
