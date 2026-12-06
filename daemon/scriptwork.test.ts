// Slice 7: the maintainer's work on script requests counts in budget.learning (scriptwork.ts, budget.ts).
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, paths } from "./cli.ts";
import { open, setRepo } from "./db.ts";
import { learningSplit, learningUsage, tokensToday } from "./budget.ts";
import { learnerHold, learningBudget } from "./learner.ts";
import { scriptStats } from "./scriptstats.ts";
import { transcriptDir } from "./usage.ts";

const F0 = process.env.FACTORY_HOME, C0 = process.env.CLAUDE_CONFIG_DIR;
afterEach(() => {
  if (F0 === undefined) delete process.env.FACTORY_HOME; else process.env.FACTORY_HOME = F0;
  if (C0 === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = C0;
});
const NOW = "2026-12-06T12:00:00.000Z";
const at = (hhmm: string) => `2026-12-06T${hhmm}:00.000Z`;

function setup(yaml = "") {
  const home = (process.env.FACTORY_HOME = mkdtempSync(join(tmpdir(), "home-")));
  process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "claude-"));
  const repo = mkdtempSync(join(tmpdir(), "repo-"));
  mkdirSync(join(repo, ".factory"), { recursive: true });
  writeFileSync(join(repo, ".factory/factory.yaml"), `name: t\nlearn: { warmup_tickets: 0, pause_above: 100% }\n${yaml}`);
  const db = open(":memory:");
  setRepo(db, { slug: "acme/api", path: repo, lead: true });
  // The maintainer's transcript: a brief naming it, then one message per [time, input, output].
  const maintainer = (msgs: [string, number, number][]) => {
    const dir = transcriptDir(home);
    mkdirSync(dir, { recursive: true });
    const lines = [JSON.stringify({ type: "user", message: { role: "user", content: "You are one maintainer for every factory on this machine." } })];
    msgs.forEach(([t, i, o], n) => lines.push(JSON.stringify({ type: "assistant", timestamp: t, message: { id: `m${n}-${t}`, model: "claude-sonnet-5-5", usage: { input_tokens: i, output_tokens: o } } })));
    writeFileSync(join(dir, `s${Math.random()}.jsonl`), lines.join("\n") + "\n");
  };
  const request = (text: string, o: { at: string; delivered?: string | null; done?: string | null }) =>
    db.query("INSERT INTO asks (from_agent, to_agent, text, at, delivered_at, done_at) VALUES ('learner', 'maintainer', ?, ?, ?, ?)").run(text, o.at, o.delivered ?? null, o.done ?? null);
  return { db, repo, home, maintainer, request };
}
const SPLIT0 = { input: 0, output: 0 };

test("a script request's maintainer tokens, from delivery to done, are script work; messages outside it are not", () => {
  const s = setup();
  s.request('Write factory script "ctx" (global level)', { at: at("09:00"), delivered: at("10:00"), done: at("11:00") });
  s.maintainer([[at("09:30"), 999, 99], [at("10:10"), 1000, 100], [at("10:50"), 500, 50], [at("11:30"), 7777, 77]]);
  const now = new Date(NOW);
  expect(learningSplit(s.db, now)).toEqual({ learner: SPLIT0, script_work: { input: 1500, output: 150 }, benchmarks: SPLIT0 });
  expect(learningUsage(s.db, now)).toEqual({ input: 1500, output: 150 });
});

test("an open request runs to now; with no delivery time it starts at its creation", () => {
  const s = setup();
  s.request('Fix factory script "ctx" (~/.factory/scripts/)', { at: at("10:00") });
  s.maintainer([[at("09:59"), 1, 1], [at("10:01"), 200, 20], [at("11:59"), 300, 30]]);
  expect(learningSplit(s.db, new Date(NOW)).script_work).toEqual({ input: 500, output: 50 });
});

test("two overlapping requests split the overlap evenly", () => {
  const s = setup();
  s.request('Write factory script "a" (x)', { at: at("10:00"), done: at("11:00") });
  s.request('Write factory script "b" (x)', { at: at("10:30"), done: at("11:30") });
  s.maintainer([[at("10:15"), 1000, 100], [at("10:45"), 1000, 100], [at("11:15"), 1000, 100]]);
  expect(learningSplit(s.db, new Date(NOW)).script_work).toEqual({ input: 3000, output: 300 }); // each message counted once in all
});

test("per-script cost: the overlap is halved between the two scripts, and other asks are ignored", () => {
  const s = setup();
  s.request('Write factory script "a" (x)', { at: at("10:00"), done: at("11:00") });
  s.request('Write factory script "b" (x)', { at: at("10:30"), done: at("11:30") });
  s.db.query("INSERT INTO asks (from_agent, to_agent, text, at) VALUES ('learner', 'maintainer', 'Raise the budget', ?)").run(at("10:00"));
  s.maintainer([[at("10:15"), 1000, 100], [at("10:45"), 1000, 100], [at("11:15"), 1000, 100]]);
  mkdirSync(join(s.home, "scripts"), { recursive: true });
  for (const n of ["a", "b"]) writeFileSync(join(s.home, "scripts", n), `#!/usr/bin/env bash\n# factory-script\n# name: ${n}\n# description: d\n# usage: ${n}\n# replaces: Bash: x > Bash: y\n# effects: read\necho hi\n`, { mode: 0o755 });
  const by = Object.fromEntries(scriptStats(s.db, { now: NOW, home: s.home }).scripts.map((x) => [x.name, x.cost]));
  expect(by).toEqual({ a: { input: 1500, output: 150 }, b: { input: 1500, output: 150 } });
});

test("learnerHold sees script work: it holds when the maintainer's tokens use up budget.learning", () => {
  const s = setup("budget: { learning: 2000/100k }\n");
  const now = new Date(NOW);
  expect(learnerHold(s.db, s.repo, now)).toBeNull();
  s.request('Write factory script "ctx" (x)', { at: at("10:00"), done: at("11:00") });
  s.maintainer([[at("10:10"), 1500, 10]]);
  expect(learnerHold(s.db, s.repo, now)).toBeNull();
  s.db.query("INSERT INTO learner_runs (started_at, model, status, merged, tokens_in, tokens_out, usd) VALUES (?, 'm', 'done', 0, 600, 0, 0)").run(NOW);
  expect(learnerHold(s.db, s.repo, now)).toContain("budget.learning is spent for today");
  const b = learningBudget(s.db, s.repo, now);
  expect(b.spent).toEqual({ input: 2100, output: 10 });
  expect(b.split).toEqual({ learner: { input: 600, output: 0 }, script_work: { input: 1500, output: 10 }, benchmarks: SPLIT0 });
  expect(b.left).toEqual({ input: 0, output: 99990 });
  expect(b.resets_at).toBe("2026-12-07T00:00:00.000Z");
});

test("the day's total counts script work once: ticket usage stays as it is, and the learner is not counted twice", () => {
  const s = setup();
  s.db.query("INSERT INTO tickets (id, title, blueprint, updated_at) VALUES (1, 't', 'feature', ?)").run(NOW);
  s.db.query("INSERT INTO usage (message_id, ticket, at, model, input, cache_write_5m, cache_write_1h, cache_read, output, usd) VALUES ('u', 1, ?, 'm', 4000, 0, 0, 0, 400, 0)").run(NOW);
  s.request('Write factory script "ctx" (x)', { at: at("10:00"), done: at("11:00") });
  s.maintainer([[at("10:10"), 1000, 100]]);
  const now = new Date(NOW);
  expect(tokensToday(s.db, now)).toEqual({ input: 5000, output: 500 }); // 4000 work + 1000 script work, once
  // The next day starts clean.
  expect(learningUsage(s.db, new Date("2026-12-07T10:00:00Z"))).toEqual(SPLIT0);
});

test("with no script requests nothing is read and the split is empty", () => {
  const s = setup();
  expect(learningSplit(s.db, new Date(NOW))).toEqual({ learner: SPLIT0, script_work: SPLIT0, benchmarks: SPLIT0 });
});

test("factory learn budget --json prints the limit, spent, left, split and reset", () => {
  process.env.FACTORY_HOME = mkdtempSync(join(tmpdir(), "budget-cli-"));
  const repo = mkdtempSync(join(tmpdir(), "budget-repo-"));
  main(["init", "--repo", "acme/api", "--path", repo, "--name", "bc"], () => {});
  mkdirSync(join(repo, ".factory"), { recursive: true });
  writeFileSync(join(repo, ".factory/factory.yaml"), "name: t\nbudget: { learning: 2M/100k }\n");
  const out: string[] = [];
  main(["learn", "budget", "--json", "--name", "bc"], (x) => out.push(x));
  const b = JSON.parse(out.join(""));
  expect(Object.keys(b)).toEqual(["limit", "spent", "left", "split", "resets_at"]);
  expect(b.limit).toEqual({ input: 2_000_000, output: 100_000 });
  expect(b.spent).toEqual({ input: 0, output: 0 });
  expect(Object.keys(b.split)).toEqual(["learner", "script_work", "benchmarks"]);
  const text: string[] = [];
  main(["learn", "budget", "--name", "bc"], (x) => text.push(x));
  expect(text.join("\n")).toContain("script work");
});
