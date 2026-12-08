// `heavy`: a call with a big output (tool_calls.output_bytes >= scripts.heavy_kb) that the agent barely used, made by two or more
// tickets under the same normalized command. A script would run it and keep only what is needed out of the context.
// "Barely used" is measured from the transcript turn (turns.ts): of the output's distinct words (5+ letters or digits, the first 400), the
// share that the assistant's later text or later calls in that turn repeat is under REUSED. A crude proxy: it says the answer
// wasn't quoted or acted on, not that it wasn't read. A call whose transcript is missing can't be judged and is skipped.
import { ticketTurns } from "../turns.ts";
import { parts } from "./normalize.ts";
import { candidate, type Found } from "./window.ts";
import type { Strategy } from "./types.ts";

export const REUSED = 0.1;

type Row = { id: string; ticket: number; session: number | null; at: string; tool: string; input: string; output_bytes: number };

export const heavy: Strategy = (db, cfg) => {
  const rows = new Map((db.query("SELECT id, ticket, session, at, tool, input, output_bytes FROM tool_calls WHERE output_bytes >= ?").all(cfg.heavy_kb * 1024) as Row[]).map((r) => [r.id, r]));
  if (!rows.size) return [];
  const found = new Map<string, Found[]>();
  for (const { turns } of ticketTurns(db).filter((t) => [...rows.values()].some((r) => r.ticket === t.ticket)))
    for (const turn of turns)
      for (const [id, reuse] of Object.entries(turn.reuse)) {
        const r = rows.get(id);
        if (!r || reuse >= REUSED) continue;
        const p = parts(r.tool, r.input);
        found.set(p.key, [...(found.get(p.key) ?? []), { dependent: false, evidence: { ticket: r.ticket, session: r.session, first: r.at, last: r.at, params: p.params, output_bytes: r.output_bytes, calls: [id] } }]);
      }
  return [...found].filter(([, l]) => new Set(l.map((f) => f.evidence.ticket)).size >= 2).map(([k, l]) => candidate(k, 1, l, "heavy"));
};
