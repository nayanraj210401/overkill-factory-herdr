// `window`: runs of 3 to 5 consecutive calls (callRuns) that two or more tickets made, compared by normalized command.
import { callRuns, dependent, type CallRow } from "../toolcalls.ts";
import { parts } from "./normalize.ts";
import type { Candidate, Evidence, Strategy } from "./types.ts";

export type Found = { evidence: Evidence; dependent: boolean };

const confidence = (tickets: number, isDependent: boolean): Candidate["estimate"]["confidence"] =>
  isDependent || tickets < 3 ? "low" : tickets < 5 ? "medium" : "high";

// The occurrence of `rows` (consecutive calls of one session): its params are the values the normalizer replaced, numbered across the calls.
export function occurrence(rows: CallRow[]): { key: string; evidence: Evidence } {
  const keys: string[] = [];
  const params: Record<string, string> = {};
  const seen: Record<string, number> = {};
  for (const r of rows) {
    const p = parts(r.tool, r.input);
    keys.push(p.key);
    for (const [name, value] of Object.entries(p.params)) {
      const kind = name.replace(/\d+$/, "");
      const n = (seen[kind] = (seen[kind] ?? 0) + 1);
      params[n === 1 ? kind : `${kind}${n}`] = value;
    }
  }
  return { key: keys.join(" > "), evidence: { ticket: rows[0].ticket, session: rows[0].session, first: rows[0].at, last: rows[rows.length - 1].at, params, output_bytes: rows.reduce((n, r) => n + r.output_bytes, 0) } };
}

// A script replaces `calls` calls with one: it keeps calls - 1 per occurrence, and all their output, out of the context.
export function candidate(key: string, calls: number, found: Found[], by: string): Candidate {
  const tickets = new Set(found.map((f) => f.evidence.ticket)).size;
  const isDependent = found.some((f) => f.dependent);
  return {
    intent: key, params: Object.entries(found[0].evidence.params).map(([name, example]) => ({ name, example })), output: "", span: "calls",
    evidence: found.map((f) => f.evidence),
    estimate: { calls: (calls - 1) * found.length, output_kb: +(found.reduce((n, f) => n + f.evidence.output_bytes, 0) / 1024).toFixed(1), confidence: confidence(tickets, isDependent), dependent: isDependent },
    found_by: [by], state: "new",
  };
}

export const window: Strategy = (db) => {
  const found = new Map<string, { calls: number; found: Found[] }>();
  for (const run of callRuns(db)) {
    const ends = new Map<string, number>(); // where a key's last occurrence in this run ended: one that overlaps it is the same work
    for (let n = 3; n <= Math.min(5, run.length); n++)
      for (let i = 0; i + n <= run.length; i++) {
        const part = run.slice(i, i + n);
        const o = occurrence(part);
        if ((ends.get(o.key) ?? -1) >= i) continue;
        ends.set(o.key, i + n - 1);
        const f = found.get(o.key) ?? { calls: n, found: [] };
        f.found.push({ evidence: o.evidence, dependent: dependent(part.map((r) => r.tool)) });
        found.set(o.key, f);
      }
  }
  return [...found].filter(([, f]) => new Set(f.found.map((x) => x.evidence.ticket)).size >= 2).map(([k, f]) => candidate(k, f.calls, f.found, "window"));
};
