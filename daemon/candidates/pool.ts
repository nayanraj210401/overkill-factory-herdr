// The candidate pool: every enabled strategy's candidates, merged where their evidence overlaps, and kept in script_candidates.
import type { Database } from "bun:sqlite";
import { scriptsConfig, type ScriptsSettings } from "../scripts.ts";
import { repeat } from "./repeat.ts";
import { window } from "./window.ts";
import { STATES, type Candidate, type CandidateState, type StoredCandidate, type Strategy, type StrategyName } from "./types.ts";

const BY_NAME: Record<StrategyName, Strategy> = { window, repeat };
const DAY = 86_400_000;

type PoolConfig = Pick<ScriptsSettings, "candidate_strategies" | "candidate_days" | "candidate_limit">;

const overlap = (a: Candidate["evidence"][number], b: Candidate["evidence"][number]) =>
  a.ticket === b.ticket && a.session === b.session && a.first <= b.last && b.first <= a.last;

// The candidate that stands for a merged group: the one that keeps the most calls out of the context, then the one seen most.
const better = (a: Candidate, b: Candidate) => b.estimate.calls - a.estimate.calls || b.evidence.length - a.evidence.length;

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
  const found = cfg.candidate_strategies.flatMap((s) => BY_NAME[s](db));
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
    db.query("DELETE FROM script_candidates WHERE updated_at < ? AND (state = 'new' OR updated_at < ?)").run(at, new Date(now.getTime() - cfg.candidate_days * DAY).toISOString());
  })();
  return listCandidates(db);
}

export function setCandidateState(db: Database, id: number, state: CandidateState) {
  if (!STATES.includes(state)) throw new Error(`candidate state: expected ${STATES.join(", ")}, got ${JSON.stringify(state)}`);
  if (db.query("UPDATE script_candidates SET state = ?, updated_at = ? WHERE id = ?").run(state, new Date().toISOString(), id).changes === 0) throw new Error(`no candidate #${id}`);
}
