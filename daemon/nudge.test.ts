import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open } from "./db.ts";
import { nudgeScriptsFor } from "./runner.ts";
import { withHandoffHook } from "./handoff-hook.ts";
import { scriptsConfig } from "./scripts.ts";
import { validateFile } from "./validate.ts";

const listed = [{ name: "ticket-context", usage: "ticket-context <n>", replaces: ["Bash: gh issue", "Bash: git log", "Read"] }];
const session = (nudge: typeof listed) => {
  const dir = mkdtempSync(join(tmpdir(), "nudge-"));
  mkdirSync(join(dir, "tickets/9"), { recursive: true });
  const argv = withHandoffHook(["claude", "go"], dir, 9, null, [], [], [], nudge);
  const hooks = JSON.parse(readFileSync(argv[4], "utf8")).hooks;
  return { dir, hooks };
};
const run = (command: string, input: unknown, raw?: string) => Bun.spawnSync(["sh", "-c", command], { stdin: new TextEncoder().encode(raw ?? JSON.stringify(input)) });
const call = (tool: string, cmd?: string, sid = "s1") => ({ session_id: sid, tool_name: tool, tool_input: cmd === undefined ? { file_path: "/a" } : { command: cmd } });

test("a call that starts a script's run gets one line, once per script per session", () => {
  const { hooks } = session(listed);
  expect(hooks.PostToolUse[0].matcher).toBe("Bash|Read|Grep|Glob");
  const cmd = hooks.PostToolUse[0].hooks[0].command;
  const first = run(cmd, call("Bash", "gh issue view 5"));
  expect(first.exitCode).toBe(0);
  const out = JSON.parse(first.stdout.toString()).hookSpecificOutput;
  expect(out.hookEventName).toBe("PostToolUse");
  expect(out.additionalContext).toBe("`ticket-context` does this and the next 2 calls in one: factory script ticket-context <n>. Use it next time.");
  expect(run(cmd, call("Bash", "gh issue list")).stdout.toString()).toBe("");
  expect(run(cmd, call("Bash", "gh issue view 5", "s2")).stdout.toString()).not.toBe("");
});

test("other calls, factory script calls and bad input get no output and never block", () => {
  const { hooks } = session(listed);
  const cmd = hooks.PostToolUse[0].hooks[0].command;
  for (const r of [run(cmd, call("Bash", "ls")), run(cmd, call("Read")), run(cmd, call("Bash", "factory script ticket-context 5")), run(cmd, null, "not json"), run(cmd, null, "")]) {
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toBe("");
  }
  const lone = session([{ name: "r", usage: "r", replaces: ["Read", "Grep"] }]).hooks.PostToolUse[0].hooks[0].command;
  expect(run(lone, call("Read")).stdout.toString()).toContain("`r` does this and the next call in one");
});

test("no scripts listed: no hook; scripts.nudge defaults on and is validated", () => {
  expect(session([]).hooks.PostToolUse).toBeUndefined();
  expect(session(listed).hooks.PreToolUse).toBeDefined();
  expect(scriptsConfig().nudge).toBe(true);
  expect(scriptsConfig({ scripts: { nudge: false } }, { scripts: { nudge: true } }).nudge).toBe(false);
  expect(validateFile("factory.yaml", "name: x\nscripts: { nudge: false }\n")).toEqual([]);
  expect(validateFile("factory.yaml", "name: x\nscripts: { nudge: 3 }\n").join()).toContain("nudge");
});

test("scripts.nudge: false lists nothing for the hook; on, it lists the brief's scripts", () => {
  process.env.FACTORY_HOME = mkdtempSync(join(tmpdir(), "nudge-home-"));
  const repo = mkdtempSync(join(tmpdir(), "nudge-repo-"));
  mkdirSync(join(repo, ".factory/scripts"), { recursive: true });
  const f = join(repo, ".factory/scripts/ctx");
  writeFileSync(f, "#!/usr/bin/env bash\n# factory-script\n# name: ctx\n# description: d\n# usage: ctx <n>\n# replaces: Bash: gh issue > Read\n# effects: read\necho hi\n");
  chmodSync(f, 0o755);
  const db = open(":memory:");
  const o = { repo, repos: [repo] };
  writeFileSync(join(repo, ".factory/factory.yaml"), "name: x\n");
  expect(nudgeScriptsFor(db, o).map((s) => s.name)).toEqual(["ctx"]);
  writeFileSync(join(repo, ".factory/factory.yaml"), "name: x\nscripts: { nudge: false }\n");
  expect(nudgeScriptsFor(db, o)).toEqual([]);
});
