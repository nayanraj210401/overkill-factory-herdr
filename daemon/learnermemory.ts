// The learner's memory file: <factory dir>/memory/learner.md, plain markdown the person can open and edit.
// (Not the memory store, memory.ts: that is raw examples under lessons, searched with `factory memory`.)
// The learner's runs are one-shot, so this file is how it remembers: `## Decisions` is what the person
// decided (`factory learn decide`), `## Notes` is what the learner wants its next run to know. Each
// entry is one line starting "- ", oldest first. The run's prompt carries the newest that fit.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const MEMORY_MAX_KB = 8;
export const MEMORY_DECLINED_DAYS = 30;
const HEADS = ["## Decisions", "## Notes"] as const;
type Section = "Decisions" | "Notes";

export const learnerMemoryFile = (dir: string) => join(dir, "memory", "learner.md");

export function readLearnerMemory(dir: string): string {
  try { return readFileSync(learnerMemoryFile(dir), "utf8"); } catch { return ""; }
}

// The file as its two sections' entry lines. Text outside an entry line (a heading, a line you wrote
// without "- ") under a section stays with the entry above it, so edits by hand survive.
function parse(text: string): Record<Section, string[]> {
  const out: Record<Section, string[]> = { Decisions: [], Notes: [] };
  let at: Section | null = null;
  for (const line of text.split("\n")) {
    const h = line.match(/^##\s+(Decisions|Notes)\s*$/i);
    if (h) { at = (h[1][0].toUpperCase() + h[1].slice(1).toLowerCase()) as Section; continue; }
    if (!at || !line.trim()) continue;
    if (line.startsWith("- ") || !out[at].length) out[at].push(line.trimEnd());
    else out[at][out[at].length - 1] += `\n${line.trimEnd()}`;
  }
  return out;
}

const render = (m: Record<Section, string[]>) => `# Learner memory\n\n${HEADS[0]}\n\n${m.Decisions.map((l) => `${l}\n`).join("")}\n${HEADS[1]}\n\n${m.Notes.map((l) => `${l}\n`).join("")}`;

function append(dir: string, section: Section, lines: string[]) {
  const m = parse(readLearnerMemory(dir));
  for (const l of lines) if (!m[section].includes(l)) m[section].push(l);
  const file = learnerMemoryFile(dir);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, render(m));
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const quote = (s: string) => oneLine(s).replace(/"/g, "'");

// A decision: the person's call, dated, with their words and the ask it closed.
export function appendDecision(dir: string, o: { at: string; subject: string; what: string; words?: string | null; ask: number }) {
  const line = `- ${o.at.slice(0, 10)} · ${oneLine(o.subject)} · ${oneLine(o.what)}${o.words ? ` · "${quote(o.words)}"` : ""} (ask #${o.ask})`;
  append(dir, "Decisions", [line]);
  return line;
}

// The learner's own carry-overs, at most 3 a call.
export function appendNotes(dir: string, at: string, notes: string[]) {
  const lines = notes.map(oneLine).filter(Boolean).slice(0, 3).map((n) => `- ${at.slice(0, 10)} · ${n.slice(0, 300)}`);
  if (lines.length) append(dir, "Notes", lines);
  return lines;
}

// The newest entries that fit `maxBytes`: both headings stay, the oldest entries go first. Decisions
// are kept ahead of notes when both don't fit (a decision stops a repeated question).
export function forRun(dir: string, maxBytes: number): string {
  const m = parse(readLearnerMemory(dir));
  const size = (s: string) => Buffer.byteLength(s);
  let left = maxBytes - size(`${HEADS[0]}\n${HEADS[1]}\n\n\n`);
  const keep = (lines: string[]) => {
    const got: string[] = [];
    for (let i = lines.length - 1; i >= 0; i--) {
      const n = size(lines[i]) + 1;
      if (n > left) break;
      left -= n;
      got.unshift(lines[i]);
    }
    return got;
  };
  const d = keep(m.Decisions), n = keep(m.Notes);
  const dropped = m.Decisions.length - d.length + m.Notes.length - n.length;
  return [HEADS[0], ...d, "", HEADS[1], ...n, ...(dropped ? ["", `(${dropped} older entr${dropped === 1 ? "y" : "ies"} left out; the whole file is memory/learner.md)`] : [])].join("\n");
}

// The entries as data, for `factory learn memory --json`.
export const entries = (dir: string) => parse(readLearnerMemory(dir));
