// The maintainer's work on factory script requests (docs/scripts-plan.md, "Budget"). The maintainer is a live
// session, so its tokens sit in its transcripts (global-usage.ts), not in `usage`, which holds ticket folders only:
// that is why counting them in the day's total can't count them twice. A request is a learner -> maintainer ask whose
// text starts `Write|Fix|Move factory script "<name>"`. Its work is the maintainer's usage between the request
// reaching the terminal (delivered_at, else created) and done_at (else now). Where two requests are open at once, a
// message's tokens are split evenly between them. Limit: it can't tell the maintainer's work on a request from other
// work it does in the same minutes; the split by script is by name (a name at both levels shares its cost).
import type { Database } from "bun:sqlite";
import { readFileSync, statSync } from "node:fs";
import { agentOf } from "./global-usage.ts";
import { factoryHome } from "./globals.ts";
import { jsonl, parseTranscript, transcriptDir, type Use } from "./usage.ts";

export type Tokens = { input: number; output: number };
const REQUEST = /^(?:Write|Fix|Move) factory script "([^"]+)"/;

type Req = { name: string; from: number; to: number };

// Each script request as an interval; an open one runs until `now`.
function requests(db: Database, now: number): Req[] {
  let rows: { text: string; at: string; delivered_at: string | null; done_at: string | null }[] = [];
  try {
    rows = db.query("SELECT text, at, delivered_at, done_at FROM asks WHERE from_agent = 'learner' AND to_agent = 'maintainer'").all() as typeof rows;
  } catch { return []; } // an old database has no asks
  return rows.flatMap((r) => {
    const name = REQUEST.exec(r.text)?.[1];
    return name ? [{ name, from: Date.parse(r.delivered_at ?? r.at), to: r.done_at ? Date.parse(r.done_at) : now }] : [];
  });
}

// The maintainer's messages, read once per changed transcript.
const parsed = new Map<string, { stamp: string; uses: Use[] }>();
function maintainerUses(home: string): Use[] {
  const out: Use[] = [];
  for (const file of jsonl(transcriptDir(home))) {
    const st = statSync(file);
    const stamp = `${st.size}:${st.mtimeMs}`;
    let p = parsed.get(file);
    if (p?.stamp !== stamp) {
      const text = readFileSync(file, "utf8");
      p = { stamp, uses: agentOf(text) === "maintainer" ? parseTranscript(text) : [] };
      parsed.set(file, p);
    }
    out.push(...p.uses);
  }
  return out;
}

// Script work per script, for messages in [from, to) (ISO times; all time when omitted).
export function scriptWork(db: Database, o: { now: Date; from?: string; to?: string; home?: string }): Map<string, Tokens> {
  const reqs = requests(db, o.now.getTime());
  const sum = new Map<string, Tokens>();
  if (!reqs.length) return sum;
  for (const u of maintainerUses(o.home ?? factoryHome())) {
    if ((o.from && u.at < o.from) || (o.to && u.at >= o.to)) continue;
    const t = Date.parse(u.at);
    const open = reqs.filter((r) => r.from <= t && t < r.to);
    for (const r of open) {
      const s = sum.get(r.name) ?? { input: 0, output: 0 };
      s.input += (u.input + u.w5m + u.w1h) / open.length;
      s.output += u.output / open.length;
      sum.set(r.name, s);
    }
  }
  return sum;
}

// Today's (UTC day) script work in all.
export function scriptWorkToday(db: Database, now: Date, home?: string): Tokens {
  const day = now.toISOString().slice(0, 10);
  const next = new Date(Date.parse(day) + 86400_000).toISOString();
  let input = 0, output = 0;
  for (const t of scriptWork(db, { now, from: day, to: next, home }).values()) { input += t.input; output += t.output; }
  return { input, output };
}
