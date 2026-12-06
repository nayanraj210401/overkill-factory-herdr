// What the factory's own global agents spend. They run from the factory home, so their Claude
// transcripts share one folder that belongs to no ticket or factory (usage.ts reads per-ticket
// folders only). Read here, never stored: the folder is the record. Overwatch and the maintainer
// are told apart by their brief's first line; the learner's spend is learner_runs.usd, the scripter's script_job_runs.usd. Every
// factory reads the same folder, so each metrics.json carries the same numbers; the All
// factories view takes them once (lib/combine.js).
import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { jsonl, parseTranscript, transcriptDir, usd } from "./usage.ts";

const WHO = /You are (?:one )?(Overwatch|maintainer|babysitter)\b/i;

export const agentOf = (text: string) => {
  const first = text.split("\n").find((l) => l.includes('"type":"user"')) ?? "";
  return WHO.exec(first)?.[1]?.toLowerCase() ?? null;
};

// Spend per day for each global agent from `from` on: [{name, values}], one value per date.
export function globalSpend(db: Database, home: string, from: Date, dates: string[]) {
  const sum = new Map<string, Map<string, number>>();
  const add = (agent: string, day: string, n: number) => {
    const m = sum.get(agent) ?? new Map<string, number>();
    m.set(day, (m.get(day) ?? 0) + n);
    sum.set(agent, m);
  };
  const since = from.toISOString();
  for (const file of jsonl(transcriptDir(home))) {
    const text = readFileSync(file, "utf8");
    const agent = agentOf(text);
    if (!agent) continue;
    for (const u of parseTranscript(text)) if (u.at >= since) add(agent, u.at.slice(0, 10), usd(u));
  }
  try {
    for (const r of db.query("SELECT substr(started_at, 1, 10) AS day, SUM(usd) AS n FROM learner_runs WHERE started_at >= ? GROUP BY day").all(since) as { day: string; n: number | null }[])
      add("learner", r.day, r.n ?? 0);
  } catch { /* an older database */ }
  try {
    for (const r of db.query("SELECT substr(at, 1, 10) AS day, SUM(usd) AS n FROM script_job_runs WHERE at >= ? GROUP BY day").all(since) as { day: string; n: number | null }[])
      add("scripter", r.day, r.n ?? 0);
  } catch { /* an older database */ }
  const round = (n: number) => +n.toFixed(2);
  return ["overwatch", "maintainer", "babysitter", "learner", "scripter"].filter((a) => sum.has(a))
    .map((name) => ({ name, values: dates.map((d) => round(sum.get(name)!.get(d) ?? 0)) }));
}
