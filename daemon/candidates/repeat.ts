// `repeat`: one call that two or more tickets made, differing only in its params; a one-call script.
import { callRuns } from "../toolcalls.ts";
import { parts } from "./normalize.ts";
import { candidate, occurrence, type Found } from "./window.ts";
import type { Strategy } from "./types.ts";

export const repeat: Strategy = (db) => {
  const found = new Map<string, { found: Found; raw: string }[]>();
  for (const run of callRuns(db))
    for (const r of run) {
      const key = parts(r.tool, r.input).key;
      found.set(key, [...(found.get(key) ?? []), { found: { evidence: occurrence([r]).evidence, dependent: false }, raw: r.input }]);
    }
  return [...found]
    .filter(([, l]) => new Set(l.map((x) => x.found.evidence.ticket)).size >= 2 && new Set(l.map((x) => x.raw)).size >= 2)
    .map(([k, l]) => candidate(k, 1, l.map((x) => x.found), "repeat"));
};
