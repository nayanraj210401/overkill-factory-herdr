import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "../cli.ts"; // loads the daemon in its usual order: validate.ts alone trips an import cycle
import { open } from "../db.ts";
import { scriptsConfig } from "../scripts.ts";
import { parseToolCalls, recordToolCalls } from "../toolcalls.ts";
import { parseTurns } from "../turns.ts";
import { transcriptDir } from "../usage.ts";
import { validateFile } from "../validate.ts";
import { buildPool } from "./pool.ts";
import { heavy } from "./heavy.ts";
import { stage } from "./stage.ts";

const root = mkdtempSync(join(tmpdir(), "transcripts-"));
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
const db = () => { const d = open(join(mkdtempSync(join(tmpdir(), "pool-")), "factory.db")); d.exec("PRAGMA foreign_keys = OFF"); return d; };
const cfg = (o = {}) => ({ ...scriptsConfig(), ...o });
const base = Date.now() - 3600_000;
const iso = (ticket: number, i: number) => new Date(base + ticket * 100_000 + i * 1000).toISOString();

type Step = { say?: string; call?: [string, any, string?]; end?: boolean };
// A transcript: one human prompt, then steps (assistant text, or a call and its result).
function transcript(ticket: number, prompt: string, steps: Step[], pid = `p${ticket}`) {
  const lines: any[] = [];
  let i = 0;
  const at = () => iso(ticket, i++);
  lines.push({ type: "user", promptId: pid, timestamp: at(), message: { role: "user", content: prompt } });
  steps.forEach((s, n) => {
    if (s.say) lines.push({ type: "assistant", timestamp: at(), message: { role: "assistant", stop_reason: s.end ? "end_turn" : null, content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: s.say }] } });
    if (s.call) {
      const id = `t${ticket}-${n}`;
      lines.push({ type: "assistant", timestamp: at(), message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id, name: s.call[0], input: s.call[1] }] } });
      lines.push({ type: "user", timestamp: at(), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: s.call[2] ?? "ok" }] } });
    }
  });
  return lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
}

// Ticket `ticket` ran stage `stageName` in its own folder: a sessions row and its transcript, its calls recorded the way recordUsage does.
function ticket(d: ReturnType<typeof db>, id: number, text: string, stageName = "implement", write = true) {
  const cwd = join(root, "work", String(id));
  d.query("INSERT INTO sessions (id, ticket, stage, agent, argv, started_at, cwd) VALUES (?, ?, ?, 'dev', '[]', ?, ?)").run(id, id, stageName, new Date(base).toISOString(), cwd);
  if (write) { mkdirSync(transcriptDir(cwd), { recursive: true }); writeFileSync(join(transcriptDir(cwd), "s.jsonl"), text); }
  recordToolCalls(d, id, parseToolCalls(text), () => id);
}

test("parseTurns cuts a transcript at human prompts and sizes what it does not keep", () => {
  const text = transcript(1, "do the thing please", [
    { say: "looking", end: false }, { call: ["Bash", { command: "ls src" }, "alpha.ts beta.ts"] }, { call: ["Bash", { command: "cat src/alpha.ts" }, "export const alpha = 1"] }, { say: "alpha is fine", end: true },
  ]) + transcript(1, "and now the second thing", [{ say: "done", end: true }], "p1b")
    + JSON.stringify({ type: "assistant", isSidechain: true, timestamp: iso(1, 99), message: { content: [{ type: "tool_use", id: "side", name: "Bash", input: {} }] } }) + "\nnot json";
  const turns = parseTurns(text);
  expect(turns.map((t) => t.promptId)).toEqual(["p1", "p1b"]);
  expect(turns[0]).toMatchObject({ prompt: "do the thing please", reply: "alpha is fine", calls: ["t1-1", "t1-2"], n_calls: 2, first_call: "t1-1", last_call: "t1-2" });
  expect(turns[0].thinking).toBe(6); // two assistant texts, "hmm" each
  expect(turns[0].at < turns[0].end).toBe(true);
  expect(turns[1]).toMatchObject({ reply: "done", calls: [], n_calls: 0, first_call: null });
  // alpha.ts is repeated later in the turn ("alpha"/"alpha.ts" appear in the cat call); the second output's words are in the reply
  expect(turns[0].reuse["t1-1"]).toBeGreaterThan(0);
});

test("a heavy call that the agent never used becomes a candidate when two tickets made it", () => {
  const d = db();
  const big = "noise ".repeat(5000) + "zzzzzz";
  for (const t of [1, 2]) ticket(d, t, transcript(t, "go", [{ call: ["Bash", { command: `gh pr view ${t} --comments` }, big] }, { call: ["Bash", { command: "git status" }, "clean"] }, { say: "all good", end: true }]));
  ticket(d, 3, transcript(3, "go", [{ call: ["Bash", { command: "gh pr view 9 --comments" }, "short"] }, { say: "ok", end: true }])); // small output: no
  const found = heavy(d, cfg({ heavy_kb: 20 }));
  expect(found).toHaveLength(1);
  expect(found[0]).toMatchObject({ intent: "gh pr view <n> --comments", span: "calls", found_by: ["heavy"] });
  expect(found[0].evidence.map((e) => [e.ticket, e.calls, e.output_bytes > 20_000])).toEqual([[1, ["t1-0"], true], [2, ["t2-0"], true]]);
  expect(heavy(d, cfg({ heavy_kb: 100 }))).toEqual([]); // threshold from config
  expect(buildPool(d, cfg({ candidate_strategies: ["heavy"] }))).toHaveLength(1);
});

test("a heavy call the agent quoted back is not heavy, and a missing transcript is skipped", () => {
  const d = db();
  const used = Array.from({ length: 3000 }, (_, i) => `symbol${i}`).join(" ");
  ticket(d, 1, transcript(1, "go", [{ call: ["Bash", { command: "gh pr view 1 --comments" }, used] }, { say: used, end: true }]));
  ticket(d, 2, transcript(2, "go", [{ call: ["Bash", { command: "gh pr view 2 --comments" }, used] }, { say: used, end: true }]));
  expect(heavy(d, cfg())).toEqual([]);
  const e = db();
  const big = "noise ".repeat(5000);
  ticket(e, 1, transcript(1, "go", [{ call: ["Bash", { command: "gh pr view 1 --comments" }, big] }, { say: "ok", end: true }]));
  ticket(e, 2, transcript(2, "go", [{ call: ["Bash", { command: "gh pr view 2 --comments" }, big] }, { say: "ok", end: true }]), "implement", false); // no file
  expect(heavy(e, cfg())).toEqual([]); // ticket 2's call can't be judged: only one ticket left
  expect(stage(e, cfg())).toEqual([]);
});

const steps = (n: number, wording: string): Step[] => [
  { say: wording }, { call: ["Bash", { command: `gh issue view ${n} --comments` }] }, { call: ["Bash", { command: `cd /work/${n} && git log -${n + 2}` }] },
  { call: ["Grep", { pattern: `TODO ${n}`, path: `/work/${n}/src` }] }, { call: ["Bash", { command: `gh pr list --search ${n}` }] }, { say: wording + " finished", end: true },
];

test("a stage repeated in two tickets in different words becomes one candidate, without the words", () => {
  const d = db();
  ticket(d, 1, transcript(1, "Please triage this ticket and find the TODOs", steps(1, "Starting the triage")));
  ticket(d, 2, transcript(2, "Review the backlog entry, list open work items", steps(2, "Let me begin the review")));
  ticket(d, 3, transcript(3, "unrelated", [{ call: ["Bash", { command: "ls" }] }, { call: ["Bash", { command: "pwd" }] }, { call: ["Bash", { command: "whoami" }] }, { say: "x", end: true }]));
  const found = stage(d, cfg());
  expect(found).toHaveLength(1);
  const c = found[0];
  expect(c).toMatchObject({ span: "stage", found_by: ["stage"] });
  expect(c.intent).toBe("4 calls: gh issue view <n> --comments…gh pr list --search <n>");
  expect(c.evidence.map((e) => [e.ticket, e.prompt, e.first_call, e.last_call])).toEqual([[1, "p1", "t1-1", "t1-4"], [2, "p2", "t2-1", "t2-4"]]);
  expect(c.estimate.calls).toBe(6); // 3 saved per occurrence

  const pool = buildPool(d, cfg({ candidate_strategies: ["window", "repeat", "stage"] }));
  expect(pool.filter((x) => x.span !== "calls")).toHaveLength(1);
  expect(pool[0].found_by).toContain("stage");
  // no prompt or reply text in the evidence or the table
  const dump = JSON.stringify(pool) + JSON.stringify(d.query("SELECT * FROM tool_calls").all());
  for (const w of ["triage", "backlog", "begin the review", "finished"]) expect(dump).not.toContain(w);
  d.exec("DELETE FROM tool_calls WHERE id LIKE 't2-%'");
  expect(stage(d, cfg())).toEqual([]); // one ticket left
});

test("heavy_kb and the new strategies are known to scriptsConfig and validate", () => {
  expect(scriptsConfig().heavy_kb).toBe(20);
  expect(scriptsConfig({ scripts: { heavy_kb: 5, candidate_strategies: ["heavy", "stage", "x"] } })).toMatchObject({ heavy_kb: 5, candidate_strategies: ["heavy", "stage"] });
  expect(scriptsConfig({ scripts: { heavy_kb: 0 } }).heavy_kb).toBe(20);
  expect(validateFile("factory.yaml", "scripts:\n  heavy_kb: 0\n  candidate_strategies: [heavy, stage]\n").join("\n")).toContain("scripts.heavy_kb");
  expect(validateFile("factory.yaml", "name: x\nscripts:\n  heavy_kb: 8\n  candidate_strategies: [heavy, stage]\n")).toEqual([]);
});
