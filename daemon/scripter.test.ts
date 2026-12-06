// The scripter (scripter.ts, agents/scripter.md): its queue, its one-shot run with `claude -p` stubbed, the checks after it,
// the trial, the exact cost, and how budget.scripts counts it. Imports follow learner-agent.test.ts (a cycle in the modules).
import { afterEach, test, expect } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./cli.ts";
import { open, setRepo } from "./db.ts";
import type { Run } from "./runner.ts";
import { scriptsUsage, scriptsSplit, tokensToday, learningUsage } from "./budget.ts";
import { learnerDigest, learnerHold, scriptsBudget, scriptsHold } from "./learner.ts";
import { validateFile } from "./validate.ts";
import { ask, openAsks } from "./ask.ts";
import { loadAgent } from "./agents.ts";
import { cancelJob, enqueue, getJob, listJobs, parseParams, type Spec } from "./scriptjobs.ts";
import { parseReply, runScripter, strays } from "./scripter.ts";
import { scriptStats } from "./scriptstats.ts";
import { scriptsConfig } from "./scripts.ts";

const HOME0 = process.env.FACTORY_HOME;
afterEach(() => { if (HOME0 === undefined) delete process.env.FACTORY_HOME; else process.env.FACTORY_HOME = HOME0; });
const NOW = "2026-12-06T12:00:00.000Z";
const DAY = 86_400_000;

const SPEC: Spec = {
  level: "repo", replaces: "Bash: gh issue > Bash: gh pr > Bash: git log", params: [{ name: "n", meaning: "the ticket number" }], output: "title, PRs, commits",
  saving: "2 calls per run", effects: "read",
  examples: [
    { ticket: 11, calls: [{ tool: "Bash", input: "gh issue view 1", output_bytes: 2048 }, { tool: "Bash", input: "gh pr list", output_bytes: 2048 }] },
    { ticket: 12, calls: [{ tool: "Bash", input: "gh issue view 2", output_bytes: 1024 }] },
  ],
};
const HEADER = (name: string, extra = "# params: n: the ticket number\n# output: title, PRs, commits\n", effects = "read") =>
  `#!/usr/bin/env bash\n# factory-script\n# name: ${name}\n# description: A ticket's issue, PRs and commits.\n# usage: ${name} <n>\n# replaces: Bash: gh issue > Bash: gh pr > Bash: git log\n# effects: ${effects}\n${extra}echo hi\n`;
const GOOD = "EXAMPLE 1: PASS ran it on #11, printed 3 lines\nEXAMPLE 2: PASS ran it on #12, printed 3 lines\nSUMMARY: wrote ticket-context";

function setup(yaml = "") {
  process.env.FACTORY_HOME = mkdtempSync(join(tmpdir(), "home-"));
  const home = process.env.FACTORY_HOME;
  const repo = mkdtempSync(join(tmpdir(), "repo-"));
  mkdirSync(join(repo, ".factory"), { recursive: true });
  writeFileSync(join(repo, ".factory/factory.yaml"), `name: t\n${yaml}`);
  writeFileSync(join(repo, "README.md"), "hi\n");
  for (const c of [["init", "-q"], ["add", "."], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"]]) Bun.spawnSync(["git", "-C", repo, ...c]);
  const dir = mkdtempSync(join(tmpdir(), "factory-"));
  const db = open(join(dir, "factory.db"));
  setRepo(db, { slug: "acme/api", path: repo, lead: true });
  const calls: string[][] = [];
  // What the stubbed session does (writes files), and what it answers.
  const say = { act: (_name: string) => {}, reply: GOOD, code: 0, in: 1000, cache: 200, out: 50, usd: 0.01 };
  const run: Run = (argv) => {
    calls.push(argv);
    if (argv[0] !== "claude") return { code: 1, out: `${argv[0]} is stubbed` };
    const name = /Job #\d+: \w+ the factory script "([^"]+)"/.exec(argv.at(-1)!)?.[1] ?? "";
    say.act(name);
    return { code: say.code, out: JSON.stringify({ type: "result", result: say.reply, usage: { input_tokens: say.in, cache_creation_input_tokens: say.cache, output_tokens: say.out }, total_cost_usd: say.usd }) };
  };
  const write = (name: string, text = HEADER(name), where = join(repo, ".factory/scripts")) => {
    mkdirSync(where, { recursive: true });
    writeFileSync(join(where, name), text);
    chmodSync(join(where, name), 0o755);
  };
  const job = (name = "ticket-context", o: { kind?: "build" | "fix"; spec?: Spec; approval?: string | null } = {}) =>
    enqueue(db, { kind: o.kind ?? "build", name, spec: o.spec ?? SPEC, why: "- 3 calls in 2 tickets", approval: o.approval === undefined ? "auto_create" : o.approval, now: NOW }).job;
  const go = (now = NOW, only?: number) => runScripter(db, { dir, repo, slug: "acme/api", run, now, only });
  say.act = (name) => write(name);
  return { db, dir, repo, home, calls, say, run, write, job, go, claude: () => calls.filter((c) => c[0] === "claude") };
}

test("the reply: one EXAMPLE line each, then the SUMMARY; anything else is unreadable", () => {
  expect(parseReply("- EXAMPLE 1: PASS ran it\n**EXAMPLE 2: FAIL** printed nothing\nSUMMARY: done")).toEqual({ examples: [{ n: 1, pass: true, note: "ran it" }, { n: 2, pass: false, note: "printed nothing" }], summary: "done" });
  expect(parseReply("I wrote the script.")).toBeNull();
});

test("params: name and meaning each; none is no params", () => {
  expect(parseParams("ticket: the ticket number; repo: owner/name")).toEqual([{ name: "ticket", meaning: "the ticket number" }, { name: "repo", meaning: "owner/name" }]);
  expect(parseParams("none")).toEqual([]);
  expect(parseParams(undefined)).toEqual([]);
});

test("one open job per script name; a second ask returns the first; a closed job lets a new one in", () => {
  const s = setup();
  const a = s.job();
  const again = enqueue(s.db, { kind: "fix", name: "ticket-context", spec: SPEC, now: NOW });
  expect(again).toMatchObject({ created: false, job: { id: a.id } });
  expect(listJobs(s.db)).toHaveLength(1);
  cancelJob(s.db, a.id, NOW);
  expect(getJob(s.db, a.id)).toMatchObject({ status: "failed", result: "cancelled" });
  expect(enqueue(s.db, { kind: "build", name: "ticket-context", spec: SPEC, now: NOW }).created).toBe(true);
});

test("a passing run: the script is written, validated, put on trial, and its tokens are on the job and in the runs table", () => {
  const s = setup();
  const j = s.job();
  const r = s.go();
  expect(r.ran.map((x) => x.status)).toEqual(["done"]);
  const done = getJob(s.db, j.id)!;
  expect(done).toMatchObject({ status: "done", tokens_in: 1200, tokens_out: 50, usd: 0.01, runs: 1, failures: 0 });
  expect(done.result).toContain("wrote ticket-context");
  expect(existsSync(join(s.repo, ".factory/scripts/ticket-context"))).toBe(true);
  expect(s.db.query("SELECT state, trial_at FROM script_state WHERE script = 'ticket-context'").get()).toEqual({ state: "trial", trial_at: NOW });
  expect(s.db.query("SELECT job, tokens_in, tokens_out, outcome, model FROM script_job_runs").all()).toEqual([{ job: j.id, tokens_in: 1200, tokens_out: 50, outcome: "done", model: expect.stringContaining("sonnet") }]);
  // the prompt carries the contract and the examples; the session's settings carry the guard with only the scripts folders as roots
  const argv = s.claude()[0];
  const prompt = argv.at(-1)!;
  expect(prompt).toContain("Function: ticket-context(n) -> title, PRs, commits");
  expect(prompt).toContain("Example 1: ticket #11");
  expect(prompt).toContain("Bash: gh issue view 1 -> 2048 bytes");
  const settings = JSON.parse(argv[argv.indexOf("--settings") + 1]);
  const hook = settings.hooks.PreToolUse[0].hooks[0].command as string;
  expect(hook).toContain(`--roots '${join(s.repo, ".factory/scripts")}:${join(s.home, "scripts")}'`);
  expect(hook).toContain("outside-worktree");
  expect(argv).toContain("--permission-mode");
});

test("the model comes from scripts.scripter.model (default sonnet)", () => {
  const dflt = setup();
  dflt.job(); dflt.go();
  expect(dflt.claude()[0][dflt.claude()[0].indexOf("--model") + 1]).toContain("sonnet");
  const s = setup("scripts: { scripter: { model: opus } }\n");
  s.job(); s.go();
  expect(s.claude()[0][s.claude()[0].indexOf("--model") + 1]).toContain("opus");
  expect(validateFile("factory.yaml", "name: t\nscripts: { scripter: { max_per_tick: 2, model: sonnet } }\n")).toEqual([]);
  expect(validateFile("factory.yaml", "name: t\nscripts: { scripter: { max_per_tick: 0 } }\n").join()).toContain("max_per_tick");
});

test("one job per tick by default; scripts.scripter.max_per_tick raises it", () => {
  const s = setup();
  s.job("a"); s.job("b"); s.job("c");
  expect(s.go().ran.map((j) => j.name)).toEqual(["a"]);
  expect(s.claude()).toHaveLength(1);
  expect(listJobs(s.db).map((j) => j.status)).toEqual(["done", "queued", "queued"]);
  const t = setup("scripts: { scripter: { max_per_tick: 2 } }\n");
  t.job("a"); t.job("b"); t.job("c");
  expect(t.go().ran.map((j) => j.name)).toEqual(["a", "b"]);
  expect(scriptsConfig({ scripts: { scripter: { max_per_tick: 2 } } }).scripter.max_per_tick).toBe(2);
  // `factory scripter run <id>` runs the one it names
  expect(t.go(NOW, listJobs(t.db)[2].id).ran.map((j) => j.name)).toEqual(["c"]);
});

test("a failing example fails the job with the reason, still records the run's tokens, and leaves the script off trial", () => {
  const s = setup();
  const j = s.job();
  s.say.reply = "EXAMPLE 1: PASS fine\nEXAMPLE 2: FAIL printed the wrong PR\nSUMMARY: close";
  s.go();
  const f = getJob(s.db, j.id)!;
  expect(f).toMatchObject({ status: "failed", failures: 1, tokens_in: 1200, runs: 1 });
  expect(f.result).toContain("example 2 failed: printed the wrong PR");
  expect(s.db.query("SELECT 1 FROM script_state WHERE script = 'ticket-context'").get()).toBeNull();
  expect(openAsks(s.db, "overwatch")).toEqual([]); // a first failure is the learner's to see (its digest), not Overwatch's
  const d = learnerDigest(s.db, s.repo, new Date(NOW));
  expect(d.script_jobs).toEqual([{ id: j.id, kind: "build", name: "ticket-context", status: "failed", runs: 1, failures: 1, tokens_in: 1200, tokens_out: 50, result: f.result }]);
});

test("the second failure for the same script asks Overwatch, once", () => {
  const s = setup();
  s.say.reply = "EXAMPLE 1: FAIL no\nEXAMPLE 2: FAIL no\nSUMMARY: could not";
  s.job(); s.go();
  s.job(); s.go();
  const ow = openAsks(s.db, "overwatch");
  expect(ow).toHaveLength(1);
  expect(ow[0]).toMatchObject({ from: "scripter" });
  expect(ow[0].text).toContain('"ticket-context" twice');
  expect(ow[0].why).toContain("example 1 failed");
  s.job(); s.go();
  expect(openAsks(s.db, "overwatch")).toHaveLength(1); // not again
});

test("an example missing from the reply, an unreadable reply and a failed call fail the job", () => {
  const s = setup();
  s.say.reply = "EXAMPLE 1: PASS ok\nSUMMARY: only one";
  let j = s.job(); s.go();
  expect(getJob(s.db, j.id)!.result).toContain("only 1 of 2 examples were checked");
  s.say.reply = "Done!";
  j = s.job(); s.go();
  expect(getJob(s.db, j.id)!.result).toContain("unreadable answer");
  s.say.code = 1; s.say.reply = "boom";
  j = s.job(); s.go();
  expect(getJob(s.db, j.id)!.result).toContain("exit 1");
});

test("a script that does not validate, or lacks params and output, fails the job", () => {
  const s = setup();
  s.say.act = (name) => s.write(name, HEADER(name, "# params: n: x\n# output: y\n", "sideways"));
  let j = s.job(); s.go();
  expect(getJob(s.db, j.id)!.result).toContain("factory validate: header: effects must be read or write");
  s.say.act = (name) => s.write(name, HEADER(name, ""));
  j = s.job(); s.go();
  expect(getJob(s.db, j.id)!.result).toContain("missing `params`");
  s.say.act = () => {};
  j = s.job("ghost"); s.go();
  expect(getJob(s.db, j.id)!.result).toContain('no script "ghost"');
});

test("files written outside the scripts folders fail the job: a changed file in the repo, a file under the factory home", () => {
  const s = setup();
  s.say.act = (name) => { s.write(name); writeFileSync(join(s.repo, "README.md"), "changed\n"); };
  let j = s.job(); s.go();
  expect(getJob(s.db, j.id)!.result).toContain("changed files outside the scripts folders: README.md");
  expect(s.db.query("SELECT 1 FROM script_state").get()).toBeNull();
  s.say.act = (name) => { s.write(name); mkdirSync(join(s.home, "agents"), { recursive: true }); writeFileSync(join(s.home, "agents/learner.md"), "x"); };
  j = s.job(); s.go();
  expect(getJob(s.db, j.id)!.result).toContain("agents/learner.md");
  // a global script and the repo's own scripts folder are in bounds
  s.say.act = (name) => { s.write(name); s.write("other", HEADER("other"), join(s.home, "scripts")); };
  j = s.job(); s.go();
  expect(getJob(s.db, j.id)!.status).toBe("done");
  expect(strays(new Map([["/a/b", "1"]]), new Map([["/a/b", "2"], ["/x/scripts/s", "1"]]), ["/x/scripts"])).toEqual(["/a/b"]);
});

test("a hard stop the guard noted fails the job", () => {
  const s = setup();
  s.say.act = (name) => { s.write(name); writeFileSync(join(s.dir, "scripter.hard-stops.jsonl"), JSON.stringify({ stop: "outside-worktree", reason: "Write on /etc/x, outside the ticket's worktree" }) + "\n"); };
  const j = s.job(); s.go();
  expect(getJob(s.db, j.id)!.result).toContain("a hard stop: outside-worktree");
});

test("budget.scripts spent: the job is held, stays in the queue, makes no call, and runs the next day", () => {
  const s = setup("budget: { scripts: 1k/100k }\n");
  s.db.query("INSERT INTO script_jobs (kind, name, scope, spec, status, tokens_in, runs, created_at) VALUES ('build', 'old', 'repo', '{}', 'done', 5000, 1, ?)").run(NOW);
  s.db.query("INSERT INTO script_job_runs (job, at, model, tokens_in, tokens_out, outcome) VALUES (1, ?, 'm', 5000, 10, 'done')").run(NOW);
  const j = s.job();
  const r = s.go();
  expect(r.ran[0]).toMatchObject({ id: j.id, status: "held" });
  expect(r.ran[0].result).toContain("budget.scripts is spent for today");
  expect(s.claude()).toHaveLength(0);
  expect(getJob(s.db, j.id)).toMatchObject({ status: "held", runs: 0 });
  // held is not failed: it is still the one open job for the name
  expect(enqueue(s.db, { kind: "build", name: "ticket-context", spec: SPEC, now: NOW }).created).toBe(false);
  // tomorrow's allowance
  const next = new Date(Date.parse(NOW) + DAY).toISOString();
  expect(s.go(next).ran[0].status).toBe("done");
  expect(s.claude()).toHaveLength(1);
});

test("a fix leaves the script's state alone; a build waits for approval when scripts.auto_create says so", () => {
  const s = setup();
  s.write("slow", HEADER("slow"));
  s.db.query("INSERT INTO script_state (script, scope, state, updated_at) VALUES ('slow', 'repo', 'live', ?)").run(NOW);
  const f = s.job("slow", { kind: "fix", spec: { ...SPEC, examples: [{ ticket: 5, script_run: 1, args: ["5"], exit: 1, output_bytes: 0 }], fix: "error rate 0.4" } });
  s.go();
  expect(getJob(s.db, f.id)!.status).toBe("done");
  expect(s.db.query("SELECT state FROM script_state WHERE script = 'slow'").get()).toEqual({ state: "live" });
  expect(s.claude()[0].at(-1)).toContain("What is wrong: error rate 0.4");
  // auto_create: off with no approval on the job: the trial is refused, so the job fails
  const t = setup("scripts: { auto_create: off }\n");
  const j = t.job("ticket-context", { approval: "auto_create" });
  t.go();
  expect(getJob(t.db, j.id)!.result).toContain("only after the person approved it");
  const u = setup("scripts: { auto_create: off }\n");
  const k = u.job("ticket-context", { approval: "ask #7" });
  u.go();
  expect(getJob(u.db, k.id)!.status).toBe("done");
});

test("notes asked of the scripter go into its next run and are closed once it finishes", () => {
  const s = setup();
  const n = ask(s.db, { to: "scripter", from: "overwatch", text: "Keep ticket-context under 20 lines", slug: "acme/api", run: () => ({ code: 1, out: "" }), now: NOW });
  expect(openAsks(s.db, "scripter").map((a) => a.id)).toEqual([n.ask.id]);
  s.job(); s.go();
  expect(s.claude()[0].at(-1)).toContain("Keep ticket-context under 20 lines");
  expect(openAsks(s.db, "scripter")).toEqual([]);
});

test("budget.scripts spend is the scripter's runs, exactly: the split, the hold, the meter, the day's total once, and learning untouched", () => {
  const s = setup("budget: { learning: 2M/100k, scripts: 3k/100k }\nlearn: { warmup_tickets: 0, pause_above: 100% }\n");
  s.job("a"); s.job("b");
  const now = new Date(NOW);
  expect(scriptsHold(s.db, s.repo, now)).toBeNull();
  s.go(); s.go();
  const jobs = listJobs(s.db);
  expect(jobs.map((j) => [j.name, j.tokens_in, j.tokens_out])).toEqual([["a", 1200, 50], ["b", 1200, 50]]);
  expect(scriptsUsage(s.db, now)).toEqual({ input: 2400, output: 100 }); // the jobs' tokens, nothing estimated
  expect(scriptsSplit(s.db, now)).toEqual([{ name: "a", input: 1200, output: 50 }, { name: "b", input: 1200, output: 50 }]);
  expect(learningUsage(s.db, now)).toEqual({ input: 0, output: 0 });
  expect(tokensToday(s.db, now)).toEqual({ input: 2400, output: 100 }); // counted once in the day
  expect(scriptsHold(s.db, s.repo, now)).toBeNull();
  s.job("c"); s.go();
  expect(scriptsHold(s.db, s.repo, now)).toContain("budget.scripts is spent for today");
  expect(learnerHold(s.db, s.repo, now)).toBeNull();
  const b = scriptsBudget(s.db, s.repo, now);
  expect(Object.keys(b)).toEqual(["limit", "spent", "left", "resets_at", "by_script"]);
  expect(b.spent).toEqual({ input: 3600, output: 150 });
  expect(b.left).toEqual({ input: 0, output: 99850 });
  expect(b.by_script.map((x) => x.name)).toEqual(["a", "b", "c"]);
  // a new day starts clean, and the cost per script is all time
  expect(scriptsUsage(s.db, new Date(Date.parse(NOW) + DAY))).toEqual({ input: 0, output: 0 });
  const cost = Object.fromEntries(scriptStats(s.db, { now: NOW, repo: s.repo }).scripts.map((x) => [x.name, x.cost]));
  expect(cost).toEqual({ a: { input: 1200, output: 50 }, b: { input: 1200, output: 50 }, c: { input: 1200, output: 50 } });
});

test("budget.scripts defaults to 5% of the day's budget; a share of no day cap is no cap", () => {
  const s = setup("budget: { per_day: { input: 40M, output: 2M } }\n");
  expect(scriptsBudget(s.db, s.repo, new Date(NOW)).limit).toEqual({ input: 2_000_000, output: 100_000 });
  expect(scriptsBudget(setup().db, setup().repo, new Date(NOW)).limit).toBeNull();
});

test("the maintainer's brief no longer has 'Writing a script'; the scripter is a global agent askable by name", () => {
  const maint = loadAgent(null, "maintainer")!;
  expect(String(maint.prompt)).not.toContain("Writing a script");
  expect(String(maint.prompt)).toContain("factory ask scripter");
  const sc = loadAgent(null, "scripter")!;
  expect(sc.role).toBe("script");
  expect(String(sc.prompt)).toContain("# params:");
  expect(String(sc.prompt)).toContain("EXAMPLE 1: PASS");
  const s = setup();
  expect(ask(s.db, { to: "scripter", from: "learner", text: "x", slug: "acme/api", run: () => ({ code: 1, out: "" }), now: NOW }).ask.to).toBe("scripter");
});

test("factory scripter jobs --json, run and cancel", () => {
  process.env.FACTORY_HOME = mkdtempSync(join(tmpdir(), "scripter-cli-"));
  const repo = mkdtempSync(join(tmpdir(), "scripter-repo-"));
  main(["init", "--repo", "acme/api", "--path", repo, "--name", "sc"], () => {});
  const dbFile = join(process.env.FACTORY_HOME, "sc", "factory.db");
  const db = open(dbFile);
  const j = enqueue(db, { kind: "build", name: "ctx", spec: SPEC, now: NOW }).job;
  enqueue(db, { kind: "fix", name: "slow", spec: SPEC, now: NOW });
  db.close();
  const out: string[] = [];
  main(["scripter", "jobs", "--json", "--name", "sc"], (x) => out.push(x));
  expect(JSON.parse(out.join("")).map((x: { id: number; name: string; status: string }) => [x.id, x.name, x.status])).toEqual([[j.id, "ctx", "queued"], [j.id + 1, "slow", "queued"]]);
  const text: string[] = [];
  main(["scripter", "cancel", String(j.id), "--name", "sc"], (x) => text.push(x));
  expect(text.join("\n")).toContain("cancelled");
  const after: string[] = [];
  main(["scripter", "jobs", "--name", "sc"], (x) => after.push(x));
  expect(after.join("\n")).toContain("#1  build ctx [repo]  failed");
});
