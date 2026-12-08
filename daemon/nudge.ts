// The reminder for factory scripts (docs/scripts-plan.md, "Where agents learn about scripts", point 2).
// A PostToolUse hook: when a Bash, Read, Grep or Glob call is the first call of a listed script's `replaces`
// run, one line goes to the agent's context: that script does this and the next calls in one. It never blocks,
// reminds once per script per session, and stays silent on any error. It reads no database: the session's
// listed scripts sit in a JSON file beside the session settings (nudge-scripts.json, written at session start).
//   bun nudge.ts <listed scripts file> <state file>      (the hook's JSON arrives on stdin)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { callMatches, previewInput } from "./toolcalls.ts";

export type Listed = { name: string; usage: string; replaces: string[] };

export const NUDGE_TOOLS = ["Bash", "Read", "Grep", "Glob"];
export const listedFile = (ticketDir: string) => join(ticketDir, "nudge-scripts.json");
export const stateFile = (ticketDir: string) => join(ticketDir, "nudge-state.json");

// The line for this call, or null: not a match, a `factory script` call, or the script was already mentioned (`seen`).
export function nudgeLine(listed: Listed[], input: { tool_name?: string; tool_input?: Record<string, unknown> & { command?: string } }, seen: string[]): { line: string; name: string } | null {
  const tool = input.tool_name ?? "";
  if (!NUDGE_TOOLS.includes(tool)) return null;
  const command = tool === "Bash" ? input.tool_input?.command ?? "" : "";
  if (tool === "Bash" && /^\s*factory\s+script\b/.test(command)) return null;
  const live = tool === "Bash" ? command : previewInput(input.tool_input);
  const hit = listed.find((s) => s.replaces.length > 0 && callMatches(s.replaces[0], tool, live) && !seen.includes(s.name));
  if (!hit) return null;
  return { name: hit.name, line: `\`${hit.name}\` does this and ${hit.replaces.length === 2 ? "the next call" : `the next ${hit.replaces.length - 1} calls`} in one: factory script ${hit.usage}. Use it next time.` };
}

if (import.meta.main) {
  try {
    const input = JSON.parse(readFileSync(0, "utf8"));
    const listed: Listed[] = JSON.parse(readFileSync(process.argv[2], "utf8"));
    const state: Record<string, string[]> = existsSync(process.argv[3]) ? JSON.parse(readFileSync(process.argv[3], "utf8")) : {};
    const sid = String(input.session_id ?? "");
    const hit = nudgeLine(listed, input, state[sid] ?? []);
    if (hit) {
      state[sid] = [...(state[sid] ?? []), hit.name];
      writeFileSync(process.argv[3], JSON.stringify(state));
      console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: hit.line } }));
    }
  } catch {}
  process.exit(0);
}
