// The candidate pool: every enabled strategy's candidates, merged where their evidence overlaps, and kept in script_candidates.
import type { Database } from "bun:sqlite";
import { scriptsConfig, type ScriptsSettings } from "../scripts.ts";
import { heavy } from "./heavy.ts";
import { repeat } from "./repeat.ts";
import { stage } from "./stage.ts";
import { window } from "./window.ts";
import { STATES, type Candidate, type CandidateState, type StoredCandidate, type Strategy, type StrategyName } from "./types.ts";

const BY_NAME: Record<StrategyName, Strategy> = { window, repeat, heavy, stage };
const DAY = 86_400_000;
const WIDTH: Candidate["span"][] = ["calls", "turn", "stage"];

type PoolConfig = Pick<ScriptsSettings, "candidate_strategies" | "candidate_days" | "candidate_limit" | "heavy_kb">;

const overlap = (a: Candidate["evidence"][number], b: Candidate["evidence"][number]) =>
  a.ticket === b.ticket && a.session === b.session && a.first <= b.last && b.first <= a.last;

// The candidate that stands for a merged group: the one that keeps the most calls out of the context, then the one seen most,
// then the one with the wider span (a stage over the calls inside it).
const better = (a: Candidate, b: Candidate) => b.estimate.calls - a.estimate.calls || b.evidence.length - a.evidence.length || WIDTH.indexOf(b.span) - WIDTH.indexOf(a.span);

// Candidates sharing an intent, or any call the evidence of both covers, are one: the best one stays, and lists every strategy that found it.
function merge(all: Candidate[]): Candidate[] {
  const group = all.map((_, i) => i);
  const root = (i: number): number => (group[i] === i ? i : (group[i] = root(group[i])));
  const join = (i: number, j: number) => { group[root(i)] = root(j); };
  const byIntent = new Map<string, number>();
  const byTicket = new Map<string, { c: number; e: Candidate["evidence"][number] }[]>();
  all.forEach((c, i) => {
    if (byIntent.has(c.intent + c.span)) join(i, byIntent.get(c.intent + c.span)!); else byIntent.set(c.intent + c.span, i);
    for (const e of c.evidence) {
      const k = `${e.ticket}/${e.session}`;
      const seen = byTicket.get(k) ?? [];
      for (const s of seen) if (overlap(e, s.e)) join(i, s.c);
      byTicket.set(k, [...seen, { c: i, e }]);
    }
  });
  const merged = new Map<number, Candidate>();
  all.forEach((c, i) => {
    const r = root(i);
    const top = merged.get(r);
    if (!top) { merged.set(r, c); return; }
    const [win, lose] = better(top, c) <= 0 ? [top, c] : [c, top];
    merged.set(r, { ...win, found_by: [...new Set([...win.found_by, ...lose.found_by])] });
  });
  return [...merged.values()];
}

// The pool for the repo's settings: what the enabled strategies found, merged, without candidates that had no
// new call in `candidate_days`, the biggest savings first, at most `candidate_limit`.
export function buildPool(db: Database, cfg: PoolConfig = scriptsConfig(), now = Date.now()): Candidate[] {
  const found = cfg.candidate_strategies.flatMap((s) => BY_NAME[s](db, cfg));
  const since = new Date(now - cfg.candidate_days * DAY).toISOString();
  return merge(found)
    .filter((c) => c.evidence.some((e) => e.last >= since))
    .sort((a, b) => better(a, b) || b.estimate.output_kb - a.estimate.output_kb || a.intent.localeCompare(b.intent))
    .slice(0, cfg.candidate_limit);
}

const stored = (r: any): StoredCandidate => ({
  id: r.id, intent: r.intent, params: JSON.parse(r.params), output: r.output, span: r.span, evidence: JSON.parse(r.evidence), estimate: JSON.parse(r.estimate),
  found_by: JSON.parse(r.found_by), state: r.state, request: r.request, first_seen_at: r.first_seen_at, updated_at: r.updated_at,
});

export const listCandidates = (db: Database): StoredCandidate[] =>
  (db.query("SELECT * FROM script_candidates ORDER BY id").all() as any[]).map(stored);

// Rebuild the pool into the table. A known candidate (same intent and span) keeps its id, state and ask; a new one starts `new`.
// A `new` one the pool no longer holds goes; one with a state stays until `candidate_days` pass without news.
export function refreshPool(db: Database, cfg: PoolConfig = scriptsConfig(), now = new Date()): StoredCandidate[] {
  const at = now.toISOString();
  const pool = buildPool(db, cfg, now.getTime());
  db.transaction(() => {
    const put = db.query(`INSERT INTO script_candidates (intent, params, output, span, evidence, estimate, found_by, state, first_seen_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'new', ?, ?)
      ON CONFLICT(intent, span) DO UPDATE SET params = excluded.params, output = excluded.output, evidence = excluded.evidence, estimate = excluded.estimate, found_by = excluded.found_by, updated_at = excluded.updated_at`);
    for (const c of pool) put.run(c.intent, JSON.stringify(c.params), c.output, c.span, JSON.stringify(c.evidence), JSON.stringify(c.estimate), JSON.stringify(c.found_by), at, at);
    // A candidate the learner added isn't in the strategies' pool: it stays like one with a state, until `candidate_days` pass.
    db.query(`DELETE FROM script_candidates WHERE updated_at < ? AND ((state = 'new' AND found_by NOT LIKE '%"learner"%') OR updated_at < ?)`).run(at, new Date(now.getTime() - cfg.candidate_days * DAY).toISOString());
  })();
  return listCandidates(db);
}

// `request` (the ask id) is set with the state when given, left alone otherwise.
export function setCandidateState(db: Database, id: number, state: CandidateState, request?: number | null) {
  if (!STATES.includes(state)) throw new Error(`candidate state: expected ${STATES.join(", ")}, got ${JSON.stringify(state)}`);
  const at = new Date().toISOString();
  const r = request === undefined ? db.query("UPDATE script_candidates SET state = ?, updated_at = ? WHERE id = ?").run(state, at, id)
    : db.query("UPDATE script_candidates SET state = ?, request = ?, updated_at = ? WHERE id = ?").run(state, request, at, id);
  if (r.changes === 0) throw new Error(`no candidate #${id}`);
}

// A candidate the learner proposes (found_by learner): its evidence is the calls of the tickets it names, one occurrence a ticket.
// The same intent and span as a pool entry is that entry, so nothing is added twice.
export function addCandidate(db: Database, o: { intent: string; params: Candidate["params"]; output: string; tickets: number[]; now?: Date }): StoredCandidate | null {
  const at = (o.now ?? new Date()).toISOString();
  const evidence: Candidate["evidence"] = [];
  for (const t of new Set(o.tickets)) {
    const r = db.query("SELECT MIN(at) AS first, MAX(at) AS last, SUM(output_bytes) AS bytes, MIN(session) AS session FROM tool_calls WHERE ticket = ?").get(t) as { first: string | null; last: string; bytes: number; session: number | null };
    if (r.first) evidence.push({ ticket: t, session: r.session, first: r.first, last: r.last, params: {}, output_bytes: r.bytes });
  }
  if (!evidence.length) return null;
  const estimate: Candidate["estimate"] = { calls: 0, output_kb: +(evidence.reduce((n, e) => n + e.output_bytes, 0) / 1024).toFixed(1), confidence: "low", dependent: false };
  db.query(`INSERT INTO script_candidates (intent, params, output, span, evidence, estimate, found_by, state, first_seen_at, updated_at)
    VALUES (?, ?, ?, 'stage', ?, ?, '["learner"]', 'new', ?, ?) ON CONFLICT(intent, span) DO NOTHING`)
    .run(o.intent, JSON.stringify(o.params), o.output, JSON.stringify(evidence), JSON.stringify(estimate), at, at);
  const r = db.query("SELECT * FROM script_candidates WHERE intent = ? AND span = 'stage'").get(o.intent);
  return r ? stored(r) : null;
}

// The calls one occurrence made, in order: the commands as the transcript stored them (see PREVIEW in toolcalls.ts).
export function occurrenceCalls(db: Database, e: Candidate["evidence"][number]): { tool: string; input: string; output_bytes: number }[] {
  return db.query("SELECT tool, input, output_bytes FROM tool_calls WHERE ticket = ? AND session IS ? AND at >= ? AND at <= ? ORDER BY at, rowid").all(e.ticket, e.session, e.first, e.last) as { tool: string; input: string; output_bytes: number }[];
}

// Does a script with these `replaces` labels (the old `Bash: git status` form) already cover the candidate's intent? The labels and
// the intent's calls pair up one to one, each call starting with its label. A cheap reading until signatures match (docs/scripts-plan.md, slice 5).
export function coveredBy(intent: string, replaces: string[]): boolean {
  if (!replaces.length) return false;
  const calls = intent.split(" > ");
  return calls.length === replaces.length && calls.every((k, i) => k.startsWith(replaces[i].replace(/^Bash: /, "")));
}

// Biggest saving first: the calls kept out of the context, then the output.
export const bySaving = (a: Candidate, b: Candidate) => better(a, b) || b.estimate.output_kb - a.estimate.output_kb || a.intent.localeCompare(b.intent);
