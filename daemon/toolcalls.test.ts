import { test, expect } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, setRepo, setWork } from "./db.ts";
import { recordUsage, transcriptDir } from "./usage.ts";
import { refreshPool } from "./candidates/pool.ts";
import { parseToolCalls, shape, toolStats } from "./toolcalls.ts";
import { learnerDigest, ticketMetric } from "./learner.ts";

const call = (id: string, at: string, name: string, input: object) =>
  JSON.stringify({ type: "assistant", timestamp: at, message: { id: `m-${id}`, model: "claude-opus-5-5", content: [{ type: "tool_use", id, name, input }] } });
const result = (id: string, at: string, content: unknown, is_error = false) =>
  JSON.stringify({ type: "user", timestamp: at, message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] } });

test("a call is paired with its result by id: sizes, preview, errors; a call still running has no output yet", () => {
  const text = [
    call("t1", "2026-11-21T10:00:00Z", "Bash", { command: "git   status\n--short" }),
    result("t1", "2026-11-21T10:00:01Z", "x".repeat(2048)),
    call("t2", "2026-11-21T10:00:02Z", "Read", { file_path: "/a/b.ts" }),
    result("t2", "2026-11-21T10:00:03Z", [{ type: "text", text: "boom" }], true),
    call("t3", "2026-11-21T10:00:04Z", "Grep", { pattern: "foo", path: "src" }),
    '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t4"', // a line still being written
  ].join("\n");
  expect(parseToolCalls(text)).toEqual([
    { id: "t1", at: "2026-11-21T10:00:00Z", tool: "Bash", input: "git status --short", inputBytes: 35, outputBytes: 2048, error: false },
    { id: "t2", at: "2026-11-21T10:00:02Z", tool: "Read", input: "/a/b.ts", inputBytes: 23, outputBytes: 4, error: true },
    { id: "t3", at: "2026-11-21T10:00:04Z", tool: "Grep", input: "foo src", inputBytes: 30, outputBytes: 0, error: false },
  ]);
});

test("a Bash call's shape is its command's first words", () => {
  expect(shape("Bash", "git status --short")).toBe("Bash: git status");
  expect(shape("Bash", "ls -la")).toBe("Bash: ls");
  expect(shape("Read", "/a")).toBe("Read");
});

function ticketWithCalls(db: ReturnType<typeof open>, id: number, wt: string, files: Record<string, string[]>) {
  db.query("INSERT INTO tickets (id, title, updated_at, state) VALUES (?, 'T', '2026-11-21T09:00:00Z', 'running')").run(id);
  setWork(db, id, { worktree: wt });
  db.query("INSERT INTO sessions (ticket, stage, argv, started_at) VALUES (?, 'spec', '[]', '2026-11-21T09:00:00Z')").run(id);
  const dir = transcriptDir(wt);
  mkdirSync(dir, { recursive: true });
  for (const [f, lines] of Object.entries(files)) writeFileSync(join(dir, f), lines.join("\n") + "\n");
  return dir;
}

const gitRun = (p: string, t: string) => [
  call(`${p}1`, t, "Bash", { command: "git status" }), result(`${p}1`, t, "a"),
  call(`${p}2`, t, "Bash", { command: "git diff" }), result(`${p}2`, t, "b".repeat(5000)),
  call(`${p}3`, t, "Bash", { command: "git log -5" }), result(`${p}3`, t, "c"),
  call(`${p}4`, t, "Edit", { file_path: "/x" }), result(`${p}4`, t, "ok"),
];

test("the daemon records tool calls once, fills a late result in, and the learner digest sees them", () => {
  const db = open(join(mkdtempSync(join(tmpdir(), "tools-")), "factory.db"));
  setRepo(db, { slug: "acme/api", path: "/work/trees/acme/a", lead: true });
  const dirA = ticketWithCalls(db, 1, "/work/trees/acme/a", { "s1.jsonl": [...gitRun("a", "2026-11-21T09:10:00Z"), call("a5", "2026-11-21T09:11:00Z", "Read", { file_path: "/r" })] });
  ticketWithCalls(db, 2, "/work/trees/acme/b", { "s1.jsonl": gitRun("b", "2026-11-21T09:20:00Z") });
  recordUsage(db);
  recordUsage(db); // nothing changed: no double count
  expect(db.query("SELECT COUNT(*) AS n FROM tool_calls WHERE ticket = 1").get()).toEqual({ n: 5 });
  expect(db.query("SELECT session FROM tool_calls WHERE id = 'a1'").get()).toEqual({ session: 1 });
  expect(db.query("SELECT output_bytes FROM tool_calls WHERE id = 'a5'").get()).toEqual({ output_bytes: 0 });
  appendFileSync(join(dirA, "s1.jsonl"), result("a5", "2026-11-21T09:11:05Z", "z".repeat(100)) + "\n");
  recordUsage(db);
  expect(db.query("SELECT output_bytes FROM tool_calls WHERE id = 'a5'").get()).toEqual({ output_bytes: 100 });

  const s = toolStats(db, 1);
  expect(s).toMatchObject({ calls: 5, errors: 0 });
  expect(s.big_outputs[0]).toEqual({ tool: "Bash", input: "git diff", output_kb: 4.9 });
  expect(toolStats(db, null).calls).toBe(9);
  expect(ticketMetric(db, 1, "tool_calls_per_pr")).toBe(5);

  // The same git status > git diff > git log run in two tickets: a script's job.
  expect(refreshPool(db).map((c) => [c.intent, c.found_by])).toEqual([["git status > git diff > git log -<n>", ["window"]]]);
  const d = learnerDigest(db, "/work/trees/acme/a");
  expect(d.tools).toMatchObject({ calls: 9, per_ticket: 4.5 });
  expect(d.candidates).toHaveLength(1);
});

test("the same call made three times in one ticket shows as a repeat; edits don't", () => {
  const db = open(join(mkdtempSync(join(tmpdir(), "tools-")), "factory.db"));
  const t = "2026-11-21T09:10:00Z";
  setRepo(db, { slug: "acme/api", path: "/work/trees/acme/c", lead: true });
  ticketWithCalls(db, 1, "/work/trees/acme/c", { "s1.jsonl": ["r1", "r2", "r3"].flatMap((i) => [call(i, t, "Read", { file_path: "/same" }), call(`e${i}`, t, "Edit", { file_path: "/same" }), call(`e2${i}`, t, "Edit", { file_path: "/same" })]) });
  recordUsage(db);
  expect(toolStats(db, 1).repeats).toEqual([{ tool: "Read", input: "/same", times: 3 }]);
});
