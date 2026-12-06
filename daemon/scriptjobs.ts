// The scripter's queue (docs/scripts-plan.md, "The scripter"). A factory script is a function: func(params) -> output.
// The learner's build and fix verdicts (and the person's yes to a build approval) become a job here; scripter.ts runs
// them. This file is the data: the spec a job carries, the queue, and what the runs spent (exactly: each run's own tokens).
import type { Database } from "bun:sqlite";
import { callRuns, windows, type CallRow } from "./toolcalls.ts";

export const MAX_EXAMPLES = 3;
export type Param = { name: string; meaning: string };
// A real past invocation: the ticket, the original calls with their input previews and output sizes (a build),
// or a recent run of the script (a fix).
export type Example =
  | { ticket: number; calls: { tool: string; input: string; output_bytes: number }[] }
  | { ticket: number | null; script_run: number; args: string[]; exit: number; output_bytes: number };
export type Spec = { level: "repo" | "global"; replaces: string; params: Param[]; output: string; saving: string; effects: "read" | "write"; examples: Example[]; fix?: string };
export type Job = {
  id: number; kind: "build" | "fix"; name: string; scope: "repo" | "global"; spec: Spec; why: string | null;
  status: "queued" | "running" | "done" | "failed" | "held"; approval: string | null; ask: number | null;
  tokens_in: number; tokens_out: number; usd: number | null; runs: number; failures: number;
  created_at: string; started_at: string | null; done_at: string | null; result: string | null;
};
const OPEN = ["queued", "running", "held"];

const row = (r: any): Job => ({ ...r, spec: JSON.parse(r.spec) });

// "ticket: the ticket number; repo: owner/name" as params; "none" (or nothing) is no params.
export function parseParams(text: string | undefined): Param[] {
  const t = (text ?? "").trim();
  if (!t || /^none\.?$/i.test(t)) return [];
  return t.split(/\s*;\s*/).filter(Boolean).map((p) => {
    const m = p.match(/^([\w.-]+|<[\w. -]+>)\s*[:=-]+\s*(.+)$/);
    return m ? { name: m[1].replace(/^<|>$/g, ""), meaning: m[2].trim() } : { name: p.trim(), meaning: "" };
  });
}

// Up to MAX_EXAMPLES real past invocations of the run `replaces` (the calls' shapes joined by " > "), from tool_calls,
// each in another ticket; `tickets` names the learner's own picks, tried first. A fix gets the script's latest runs, failing ones first.
export function buildExamples(db: Database, replaces: string, tickets: number[] = []): Example[] {
  const labels = replaces.split(" > ").map((s) => s.trim()).filter(Boolean);
  if (!labels.length) return [];
  const found = new Map<number, CallRow[]>();
  for (const run of callRuns(db)) {
    const w = windows(run, labels)[0];
    if (w && !found.has(w[0].ticket)) found.set(w[0].ticket, w);
  }
  const order = [...tickets.filter((t) => found.has(t)), ...[...found.keys()].filter((t) => !tickets.includes(t)).reverse()];
  return order.slice(0, MAX_EXAMPLES).map((t) => ({ ticket: t, calls: found.get(t)!.map((c) => ({ tool: c.tool, input: c.input.slice(0, 200), output_bytes: c.output_bytes })) }));
}
export function fixExamples(db: Database, name: string, scope: string): Example[] {
  const rows = db.query("SELECT id, ticket, args, exit, output_bytes FROM script_runs WHERE script = ? AND scope = ? ORDER BY (exit != 0) DESC, id DESC LIMIT ?").all(name, scope, MAX_EXAMPLES) as { id: number; ticket: number | null; args: string; exit: number; output_bytes: number }[];
  return rows.map((r) => ({ ticket: r.ticket, script_run: r.id, args: JSON.parse(r.args), exit: r.exit, output_bytes: r.output_bytes }));
}

export const openJob = (db: Database, name: string): Job | null => {
  const r = db.query(`SELECT * FROM script_jobs WHERE name = ? AND status IN (${OPEN.map(() => "?").join(",")}) ORDER BY id LIMIT 1`).get(name, ...OPEN);
  return r ? row(r) : null;
};
export const getJob = (db: Database, id: number): Job | null => { const r = db.query("SELECT * FROM script_jobs WHERE id = ?").get(id); return r ? row(r) : null; };
export const listJobs = (db: Database, o: { open?: boolean } = {}): Job[] =>
  (db.query(`SELECT * FROM script_jobs ${o.open ? `WHERE status IN (${OPEN.map((s) => `'${s}'`).join(",")})` : ""} ORDER BY id`).all() as any[]).map(row);

// One open job per script name: asking again for a script that has one returns that job.
export function enqueue(db: Database, o: { kind: Job["kind"]; name: string; spec: Spec; why?: string | null; approval?: string | null; ask?: number | null; now: string }): { job: Job; created: boolean } {
  const open = openJob(db, o.name);
  if (open) return { job: open, created: false };
  const id = Number(db.query("INSERT INTO script_jobs (kind, name, scope, spec, why, status, approval, ask, created_at) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?)")
    .run(o.kind, o.name, o.spec.level, JSON.stringify(o.spec), o.why ?? null, o.approval ?? null, o.ask ?? null, o.now).lastInsertRowid);
  db.query("INSERT INTO decisions (ticket, who, what, why, at) VALUES (NULL, 'scripter', ?, ?, ?)").run(`queued ${o.kind} ${o.name}`, o.why ?? null, o.now);
  return { job: getJob(db, id)!, created: true };
}

export function cancelJob(db: Database, id: number, now: string): Job {
  const j = getJob(db, id);
  if (!j) throw new Error(`no scripter job #${id}; factory scripter jobs lists them`);
  if (!OPEN.includes(j.status)) throw new Error(`job #${id} is already ${j.status}`);
  if (j.status === "running") throw new Error(`job #${id} is running now; cancel it when it ends`);
  db.query("UPDATE script_jobs SET status = 'failed', done_at = ?, result = 'cancelled' WHERE id = ?").run(now, id);
  return getJob(db, id)!;
}

// What the scripter spent from `day` (a UTC date) on: every run's own tokens, in all and by script.
export function jobSpend(db: Database, day: string): { input: number; output: number; by_script: { name: string; input: number; output: number }[] } {
  try {
    const rows = db.query("SELECT j.name AS name, SUM(r.tokens_in) AS i, SUM(r.tokens_out) AS o FROM script_job_runs r JOIN script_jobs j ON j.id = r.job WHERE r.at >= ? GROUP BY j.name").all(day) as { name: string; i: number; o: number }[];
    const by = rows.map((r) => ({ name: r.name, input: r.i ?? 0, output: r.o ?? 0 })).sort((a, b) => b.input + b.output - (a.input + a.output) || a.name.localeCompare(b.name));
    return { input: by.reduce((n, x) => n + x.input, 0), output: by.reduce((n, x) => n + x.output, 0), by_script: by };
  } catch { return { input: 0, output: 0, by_script: [] }; } // an old database
}

// What a script cost to write and fix, all time, by name.
export function jobCosts(db: Database): Map<string, { input: number; output: number; usd: number }> {
  const out = new Map<string, { input: number; output: number; usd: number }>();
  try {
    for (const r of db.query("SELECT name, SUM(tokens_in) AS i, SUM(tokens_out) AS o, SUM(usd) AS u FROM script_jobs GROUP BY name").all() as { name: string; i: number; o: number; u: number | null }[]) out.set(r.name, { input: r.i ?? 0, output: r.o ?? 0, usd: r.u ?? 0 });
  } catch { /* an old database */ }
  return out;
}
