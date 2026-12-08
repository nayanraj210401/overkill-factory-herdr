// `stage`: a turn of the same stage in two or more tickets whose normalized calls mostly repeat, in order, ignoring params. A turn is what
// the agent did between one human prompt and its reply (turns.ts); a stage session's first prompt is the factory's brief, so that turn is
// the whole stage (span "stage"), any later one a "turn". Two turns are alike when their longest common run of normalized calls, in order,
// covers SIMILAR of the longer one. The intent is derived from the calls the cluster shares ("<n> calls: <first>…<last>"); the learner names
// it later. Prompt and reply text are used for nothing here and are not kept: evidence carries only the promptId and the first and last call.
import { dependent } from "../toolcalls.ts";
import { ticketTurns, type Turn } from "../turns.ts";
import { parts } from "./normalize.ts";
import { candidate, occurrence } from "./window.ts";
import type { CallRow } from "../toolcalls.ts";
import type { Candidate, Strategy } from "./types.ts";

export const SIMILAR = 0.8;
const MIN_CALLS = 3;

type Row = CallRow & { id: string };
type Member = { ticket: number; turn: Turn; rows: Row[]; keys: string[]; whole: boolean };

// The longest common subsequence of two key lists.
function lcs(a: string[], b: string[]): string[] {
  const t = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) t[i][j] = a[i] === b[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
  const out: string[] = [];
  for (let i = 0, j = 0; i < a.length && j < b.length; ) a[i] === b[j] ? (out.push(a[i]), i++, j++) : t[i + 1][j] >= t[i][j + 1] ? i++ : j++;
  return out;
}

export const stage: Strategy = (db) => {
  const rows = new Map((db.query("SELECT id, ticket, session, at, tool, input, output_bytes FROM tool_calls").all() as Row[]).map((r) => [r.id, r]));
  const sessions = db.query("SELECT id, ticket, stage FROM sessions").all() as { id: number; ticket: number; stage: string }[];
  const stageOf = new Map(sessions.map((s) => [s.id, s.stage]));
  const byStage = new Map<string, Member[]>();
  for (const { ticket, turns } of ticketTurns(db)) {
    const firstOfSession = new Set<number>();
    for (const turn of [...turns].sort((a, b) => a.at.localeCompare(b.at))) {
      const calls = turn.calls.map((id) => rows.get(id)).filter((r): r is Row => !!r);
      if (calls.length < MIN_CALLS) continue;
      const session = calls[0].session;
      const name = session == null ? undefined : stageOf.get(session);
      if (!name) continue;
      const whole = !firstOfSession.has(session!);
      firstOfSession.add(session!);
      byStage.set(name, [...(byStage.get(name) ?? []), { ticket, turn, rows: calls, keys: calls.map((r) => parts(r.tool, r.input).key), whole }]);
    }
  }
  const out: Candidate[] = [];
  for (const members of byStage.values()) {
    const clusters: { shared: string[]; members: Member[] }[] = [];
    for (const m of members) {
      const home = clusters.find((c) => lcs(c.shared, m.keys).length >= SIMILAR * Math.max(c.shared.length, m.keys.length));
      if (home) { home.shared = lcs(home.shared, m.keys); home.members.push(m); } else clusters.push({ shared: m.keys, members: [m] });
    }
    for (const c of clusters) {
      if (new Set(c.members.map((m) => m.ticket)).size < 2 || c.shared.length < MIN_CALLS) continue;
      const found = c.members.map((m) => {
        const e = occurrence(m.rows).evidence;
        return { dependent: dependent(m.rows.map((r) => r.tool)), evidence: { ...e, first: m.rows[0].at, last: m.rows[m.rows.length - 1].at, prompt: m.turn.promptId, first_call: m.rows[0].id, last_call: m.rows[m.rows.length - 1].id } };
      });
      const cand = candidate(`${c.shared.length} calls: ${c.shared[0]}…${c.shared[c.shared.length - 1]}`, c.shared.length, found, "stage");
      out.push({ ...cand, span: c.members.every((m) => m.whole) ? "stage" : "turn" });
    }
  }
  return out;
};
