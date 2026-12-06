// What the ticket page shows of a watched PR's review rounds (status.json `round`). Read-only: it
// folds rows the watcher, the pre-judge and the fix agent already wrote (comments, review_rounds) into
// one shape per ticket; nothing here polls, judges or decides.
import type { Database } from "bun:sqlite";
import { getMeta } from "./db.ts";
import { roundCap } from "./budget.ts";
import { pushbackGate } from "./agreement.ts";

type Row = Record<string, any>;

// Who set a comment's verdict. The comments table keeps no actor, so it is read from what is there:
// your label (`factory label`) overrides; a reason starting "auto:" is the pre-judge's clear fix applied
// while you were away (prejudge.ts); any other verdict came through `factory comment`, the babysitter's
// command (a person typing it by hand looks the same: a known gap).
export function decidedBy(c: Row): "you" | "pre-judge" | "babysitter" | null {
  if (c.label) return "you";
  if (!c.verdict) return null;
  return String(c.reason ?? "").startsWith("auto:") ? "pre-judge" : "babysitter";
}

// "path/file.ts:14" -> {path, line}; a review summary's "changes requested" or no place has neither.
export function placeOf(place: string | null): { path?: string; line?: number } {
  const m = (place ?? "").match(/^(\S+?)(?::(\d+))?$/);
  if (!m || !m[1].includes("/") && !m[1].includes(".")) return {};
  return { path: m[1], ...(m[2] ? { line: Number(m[2]) } : {}) };
}

// Where one comment stands: judging (no verdict yet), fixing / fixed (a fix, with its commit),
// replying / replied (a pushback and its reply on GitHub), needs-you (an escalation; relabelling it fix or pushback moves it on).
export function stateOf(c: Row, verdict: string | null): "judging" | "fixing" | "fixed" | "replying" | "replied" | "needs-you" {
  if (!verdict) return "judging";
  if (verdict === "escalate") return "needs-you";
  if (verdict === "fix") return c.fix_commit ? "fixed" : "fixing";
  return c.replied_at ? "replied" : "replying";
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// The agreement score the away rule reads (agreement.ts pushbackGate): the judge's latest run, the bar, and
// whether pushbacks are allowed while away. Null when the factory has no readable babysitter agent.
export function agreementOf(db: Database, repoPath: string | null) {
  if (!repoPath) return null;
  try {
    const g = pushbackGate(db, repoPath);
    return { rate: g.run?.rate ?? null, examples: g.run?.examples ?? 0, min: g.min, ok: g.ok };
  } catch { return null; }
}

// The last away window, for counting what was decided in it. Null when away was never on.
export function awayWindow(db: Database): { since: string; until: string | null } | null {
  const since = getMeta(db, "away_since");
  return since ? { since, until: getMeta(db, "away_until") ?? null } : null;
}

// One ticket's current review round: the open one, else the newest. Null when no review comment ever came.
export function roundOf(db: Database, t: Row, o: { rounds: Row[]; comments: Row[]; repoPath: string | null; window: { since: string; until: string | null } | null; agreement: ReturnType<typeof agreementOf> }) {
  const rounds = o.rounds.filter((r) => r.ticket === t.id);
  const cur = rounds.find((r) => !r.closed_at) ?? rounds.sort((a, b) => b.round - a.round)[0];
  if (!cur) return null;
  const mine = o.comments.filter((c) => c.ticket === t.id && c.round === cur.round).sort((a, b) => a.n - b.n);
  const comments = mine.map((c) => {
    const verdict: string | null = c.label ?? c.verdict ?? null;
    const by = decidedBy(c);
    return {
      id: c.n, author: c.author, ...placeOf(c.place), body: clip(String(c.body ?? "").trim(), 600),
      verdict, ...(c.suggested ? { suggested: c.suggested } : {}), ...(by ? { decided_by: by } : {}),
      state: stateOf(c, verdict), ...(c.fix_commit && verdict === "fix" ? { sha: c.fix_commit } : {}), ...(c.url ? { url: c.url } : {}),
    };
  });
  // Pushbacks decided inside the last away window and not since corrected: what the away rule let through.
  const w = o.window;
  const away = w ? mine.filter((c) => c.verdict === "pushback" && !c.label && c.judged_at && c.judged_at >= w.since && (!w.until || c.judged_at <= w.until)).length : 0;
  // Tokens the open round has used (the ticket's count now less its count at the round's start); a closed round's end isn't recorded.
  const open = !cur.closed_at;
  let cap: { input: number; output: number } | null = null;
  if (open && o.repoPath) { try { cap = roundCap(o.repoPath, t as any); } catch { cap = null; } }
  return {
    n: cur.round, started_at: cur.started_at, closed_at: cur.closed_at ?? null, comments,
    ...(open ? { cost: { input: Math.max(0, t.tokens_in - cur.tokens_in), output: Math.max(0, t.tokens_out - cur.tokens_out) } } : {}),
    ...(cap ? { budget: { input: cap.input === Infinity ? null : cap.input, output: cap.output === Infinity ? null : cap.output } } : {}),
    away_pushbacks: away,
    ...(o.agreement ? { agreement: o.agreement } : {}),
  };
}
