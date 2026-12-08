// Tool-call tracking. Each transcript line with a tool_use block (the call: tool, input) is
// paired by id with the tool_result block that answered it (the output). One row per call,
// with sizes and a short preview, so the learner can see where a ticket's calls went: which
// tools, how big their outputs, which calls repeat, and which runs of calls a script could batch.
import type { Database } from "bun:sqlite";
import { normalize } from "./candidates/normalize.ts";

export type ToolCall = { id: string; at: string; tool: string; input: string; inputBytes: number; outputBytes: number; error: boolean; pr?: string; absent?: { kind: string; needsPerson: boolean; text: string } };

// Long enough for a whole command: the candidate pool normalizes it (daemon/candidates/normalize.ts).
const PREVIEW = 1000;
const flat = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, PREVIEW);

// What identifies a call in a few words: a Bash command, a file path, a pattern, else the input as JSON.
export function previewInput(input: any): string {
  if (typeof input?.command === "string") return flat(input.command);
  if (typeof input?.pattern === "string") return flat(`${input.pattern} ${input.path ?? ""}`);
  const v = input?.file_path ?? input?.path ?? input?.url ?? input?.query ?? input?.description;
  return flat(typeof v === "string" ? v : JSON.stringify(input ?? {}));
}

const sizeOf = (c: unknown): number =>
  typeof c === "string" ? Buffer.byteLength(c) : Array.isArray(c) ? c.reduce((n, b) => n + (typeof b?.text === "string" ? Buffer.byteLength(b.text) : b?.type === "image" ? 1000 : 0), 0) : 0;

// A call without a result yet (still running) has outputBytes 0; the next scan of the transcript
// fills it in, since rows are keyed by the call's id.
// A transcript tool_result error that says a tool or skill isn't there, or that the login is gone.
const ABSENT = /\b(no such tool|unknown (tool|skill)|(tool|skill)[^\n]{0,60}(not found|not available|doesn't exist|does not exist))\b/i;
const LOGIN = /\b(not logged in|please run \/login|invalid api key|authentication[_ ]error|oauth token has expired)\b/i;
export function absentOf(text: string): { kind: string; needsPerson: boolean } | null {
  if (LOGIN.test(text)) return { kind: "login", needsPerson: true };
  return ABSENT.test(text) ? { kind: "tool", needsPerson: false } : null;
}

// The PR a `gh pr create` printed: its URL, from the call's output.
const PR_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/;
const isPrCreate = (command: unknown) => typeof command === "string" && /\bgh\s+pr\s+create\b/.test(command);
const textOf = (c: unknown): string => (typeof c === "string" ? c : Array.isArray(c) ? c.map((x: any) => x?.text ?? "").join("\n") : "");

export function parseToolCalls(text: string): ToolCall[] {
  const calls = new Map<string, ToolCall>();
  const creates = new Set<string>(); // ids of calls that ran gh pr create
  for (const line of text.split("\n")) {
    if (!line.includes('"tool_use"') && !line.includes('"tool_result"')) continue;
    let e: any;
    try { e = JSON.parse(line); } catch { continue; } // a line still being written
    const content = e.message?.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (e.type === "assistant" && b?.type === "tool_use" && b.id) {
        if (b.name === "Bash" && isPrCreate(b.input?.command)) creates.add(b.id);
        calls.set(b.id, { id: b.id, at: e.timestamp, tool: b.name, input: previewInput(b.input), inputBytes: Buffer.byteLength(JSON.stringify(b.input ?? {})), outputBytes: 0, error: false });
      } else if (e.type === "user" && b?.type === "tool_result" && calls.has(b.tool_use_id)) {
        const c = calls.get(b.tool_use_id)!;
        c.outputBytes = sizeOf(b.content);
        c.error = b.is_error === true;
        if (!c.error && creates.has(c.id)) { const url = textOf(b.content).match(PR_URL)?.[0]; if (url) c.pr = url; }
        const text = c.error ? (typeof b.content === "string" ? b.content : Array.isArray(b.content) ? b.content.map((x: any) => x?.text ?? "").join(" ") : "") : "";
        const found = text ? absentOf(text) : null;
        if (found) c.absent = { ...found, text: text.slice(0, 300) };
      }
    }
  }
  return [...calls.values()];
}

export function recordToolCalls(db: Database, ticket: number, calls: ToolCall[], sessionAt: (at: string) => number | null) {
  const put = db.query(`INSERT INTO tool_calls (id, ticket, session, at, tool, input, input_bytes, output_bytes, error, pr)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET output_bytes = excluded.output_bytes, error = excluded.error, pr = excluded.pr`);
  for (const c of calls) put.run(c.id, ticket, sessionAt(c.at), c.at, c.tool, c.input, c.inputBytes, c.outputBytes, c.error ? 1 : 0, c.pr ?? null);
}

const WORKS_ON_FILES = ["Edit", "Write", "NotebookEdit"];
const PREFIXED = ["git", "gh", "bun", "npm", "factory", "docker", "cargo"];

// The shape of a call: its tool, and for Bash its command's first word ("git status", "ls").
export const shape = (tool: string, input: string) => {
  if (tool !== "Bash") return tool;
  const w = input.trim().split(" ");
  return `Bash: ${PREFIXED.includes(w[0]) && w[1] ? `${w[0]} ${w[1]}` : w[0]}`;
};

export type ToolStats = {
  calls: number; errors: number; output_kb: number;
  by_tool: { tool: string; calls: number; errors: number; avg_output_kb: number }[];
  big_outputs: { tool: string; input: string; output_kb: number }[];
  repeats: { tool: string; input: string; times: number }[];
};

// One ticket's calls, or every ticket's when `ticket` is null.
export function toolStats(db: Database, ticket: number | null): ToolStats {
  const w = ticket == null ? "" : "WHERE ticket = ?";
  const a = ticket == null ? [] : [ticket];
  const kb = (n: number) => +(n / 1024).toFixed(1);
  const t = db.query(`SELECT COUNT(*) AS n, COALESCE(SUM(error), 0) AS e, COALESCE(SUM(output_bytes), 0) AS o FROM tool_calls ${w}`).get(...a) as { n: number; e: number; o: number };
  return {
    calls: t.n, errors: t.e, output_kb: kb(t.o),
    by_tool: (db.query(`SELECT tool, COUNT(*) AS calls, SUM(error) AS errors, AVG(output_bytes) AS avg FROM tool_calls ${w} GROUP BY tool ORDER BY calls DESC LIMIT 12`).all(...a) as any[])
      .map((r) => ({ tool: r.tool, calls: r.calls, errors: r.errors, avg_output_kb: kb(r.avg) })),
    big_outputs: (db.query(`SELECT tool, input, output_bytes FROM tool_calls ${w} ORDER BY output_bytes DESC LIMIT 5`).all(...a) as any[])
      .map((r) => ({ tool: r.tool, input: r.input.slice(0, 120), output_kb: kb(r.output_bytes) })),
    // The same call made 3+ times in one ticket: its answer was already in the context.
    repeats: (db.query(`SELECT tool, input, COUNT(*) AS times FROM tool_calls ${w ? `${w} AND` : "WHERE"} tool NOT IN ('Edit', 'Write', 'NotebookEdit') GROUP BY ticket, tool, input HAVING times >= 3 ORDER BY times DESC LIMIT 8`).all(...a) as any[])
      .map((r) => ({ tool: r.tool, input: r.input.slice(0, 120), times: r.times })),
  };
}

export type CallRow = { ticket: number; session: number | null; at: string; tool: string; input: string; output_bytes: number };

// Every session's calls in order, cut into runs of consecutive calls: edits and sub-agents break a run, and so
// does a new session. The candidate pool's strategies and the script stats (scriptstats.ts) both read calls this way.
export function callRuns(db: Database): CallRow[][] {
  const rows = db.query("SELECT ticket, session, at, tool, input, output_bytes FROM tool_calls ORDER BY ticket, session, at, rowid").all() as CallRow[];
  const runs: CallRow[][] = [];
  let run: CallRow[] = [];
  for (const r of rows) {
    const breaks = WORKS_ON_FILES.includes(r.tool) || r.tool === "Task";
    if (breaks || (run.length && (run[0].ticket !== r.ticket || run[0].session !== r.session))) { runs.push(run); run = []; }
    if (!breaks) run.push(r);
  }
  runs.push(run);
  return runs.filter((r) => r.length);
}

// A run whose later calls must wait for what an earlier search found: a Glob or Grep, then a Read. A script can't
// batch those, since it doesn't know which file to read. A cheap reading of the shapes, not a proof.
export const dependent = (run: string[]) => run.some((l, i) => l === "Read" && run.slice(0, i).some((x) => x === "Glob" || x === "Grep"));

// Does one call match one `replaces` entry? Two forms. The old shape label ("Bash: git status", "Read") matches by
// shape(). A normalized-command entry ("Bash: cd <path> && grep <str>", "Read: <path>"; see candidates/normalize.ts)
// matches when the call, normalized, gives the same text. An entry that is both (no placeholders) matches either way.
export function callMatches(label: string, tool: string, input: string): boolean {
  if (shape(tool, input) === label) return true;
  const key = normalize(tool, input);
  return label === (tool === "Bash" ? `Bash: ${key}` : key);
}

// The windows of `run` whose calls match `labels` (callMatches), not overlapping, first to last.
export function windows(run: CallRow[], labels: string[]): CallRow[][] {
  const out: CallRow[][] = [];
  for (let i = 0; i + labels.length <= run.length; ) {
    if (labels.every((l, j) => callMatches(l, run[i + j].tool, run[i + j].input))) { out.push(run.slice(i, i + labels.length)); i += labels.length; }
    else i++;
  }
  return out;
}
