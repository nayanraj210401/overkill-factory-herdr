// Turns: a transcript cut at each human prompt. Nothing here is stored: a strategy that needs a turn (candidates/heavy.ts,
// candidates/stage.ts) re-reads the ticket's transcripts when it runs, so prompt and reply text stay in the transcript files
// and never reach factory.db.
import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { jsonl, ticketDirs, transcriptDir } from "./usage.ts";

export type Turn = {
  promptId: string; prompt: string; reply: string; at: string; end: string;
  calls: string[]; n_calls: number; first_call: string | null; last_call: string | null;
  thinking: number;                  // characters of thinking, a size only
  reuse: Record<string, number>;     // per call id: share of its output's distinct words that later text or calls of the turn repeat
};

const WORD = /[A-Za-z0-9_]{5,}/g;
const SAMPLE = 400; // the first this many distinct words of an output stand for it

const textBlocks = (c: any[]) => c.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text as string).join("\n");

// A human prompt is a user line with string content (or only text blocks); a tool_result line is the answer to a call.
// Reply: the last assistant text with stop_reason end_turn. Sub-agent (sidechain) and meta lines are skipped.
export function parseTurns(text: string): Turn[] {
  const turns: Turn[] = [];
  type Open = Turn & { events: ["t" | "c", string][]; out: Map<string, string>; inputs: Map<string, string> };
  let cur: Open | null = null;
  const close = () => {
    if (!cur) return;
    const { events, out, inputs, ...t } = cur;
    events.forEach(([kind, id], i) => {
      const o = kind === "c" ? out.get(id) : undefined;
      if (!o) return;
      const words = [...new Set(o.match(WORD) ?? [])].slice(0, SAMPLE);
      if (!words.length) return;
      const later = new Set(events.slice(i + 1).flatMap(([k, v]) => (k === "t" ? v : inputs.get(v) ?? "").match(WORD) ?? []));
      t.reuse[id] = +(words.filter((w) => later.has(w)).length / words.length).toFixed(3);
    });
    turns.push(t);
    cur = null;
  };
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let e: any;
    try { e = JSON.parse(line); } catch { continue; } // a line still being written
    if (e.isSidechain || e.isMeta) continue;
    const content = e.message?.content;
    if (e.type === "user") {
      const human = typeof content === "string" ? content : Array.isArray(content) && !content.some((b: any) => b?.type === "tool_result") && content.some((b: any) => b?.type === "text") ? textBlocks(content) : null;
      if (human !== null) {
        close();
        cur = { promptId: e.promptId ?? e.uuid ?? "", prompt: human, reply: "", at: e.timestamp, end: e.timestamp, calls: [], n_calls: 0, first_call: null, last_call: null, thinking: 0, reuse: {}, events: [], out: new Map(), inputs: new Map() };
      } else if (cur && Array.isArray(content)) {
        cur.end = e.timestamp ?? cur.end;
        for (const b of content) if (b?.type === "tool_result") cur.out.set(b.tool_use_id, typeof b.content === "string" ? b.content : Array.isArray(b.content) ? b.content.map((x: any) => x?.text ?? "").join("\n") : "");
      }
    } else if (e.type === "assistant" && cur && Array.isArray(content)) {
      cur.end = e.timestamp ?? cur.end;
      const said = textBlocks(content);
      if (said) { cur.events.push(["t", said]); if (e.message?.stop_reason === "end_turn") cur.reply = said; }
      for (const b of content) {
        if (b?.type === "thinking") cur.thinking += (b.thinking ?? "").length;
        else if (b?.type === "tool_use" && b.id && !cur.calls.includes(b.id)) {
          cur.calls.push(b.id);
          cur.inputs.set(b.id, JSON.stringify(b.input ?? {}));
          cur.events.push(["c", b.id]);
        }
      }
      cur.n_calls = cur.calls.length;
      cur.first_call = cur.calls[0] ?? null;
      cur.last_call = cur.calls[cur.calls.length - 1] ?? null;
    }
  }
  close();
  return turns;
}

// Every ticket's turns, read from the transcripts of its worktrees (the way recordUsage finds them). A missing or
// unreadable transcript just leaves the ticket with fewer turns.
export function ticketTurns(db: Database): { ticket: number; turns: Turn[] }[] {
  return ticketDirs(db).map(({ id, dirs }) => ({
    ticket: id,
    turns: [...new Set(dirs)].flatMap((d) => jsonl(transcriptDir(d))).flatMap((f) => { try { return parseTurns(readFileSync(f, "utf8")); } catch { return []; } }),
  }));
}
