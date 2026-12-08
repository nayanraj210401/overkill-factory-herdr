// The learner agent (learner.ts, learner.md): its digest, its schedule and holds, its
// budget, and its proposals becoming maintainer requests. claude, gh and hc are stubbed.
import { afterEach, test, expect } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, setRepo } from "./db.ts";
import type { Run } from "./runner.ts";
import { addLesson, setOverride } from "./learn.ts";
import { tokensToday } from "./budget.ts";
import { decide, learnerDigest, learnerDue, learnerHold, learningCap, learningSpent, parseProposals, parseVerdicts, runLearner } from "./learner.ts";
import { validateFile } from "./validate.ts";
import { listJobs } from "./scriptjobs.ts";
import { listCandidates, refreshPool } from "./candidates/pool.ts";
import { scriptsConfig } from "./scripts.ts";
import { scriptsPage } from "./scriptspage.ts";
import { ask, openAsks } from "./ask.ts";
import { transcriptDir } from "./usage.ts";
import { appendDecision, appendNotes, forRun, learnerMemoryFile, readLearnerMemory } from "./learnermemory.ts";

// Each test gets its own FACTORY_HOME; put the preload's back so other files never see one with agents in it.
const HOME0 = process.env.FACTORY_HOME;
afterEach(() => { process.env.FACTORY_HOME = HOME0; });
const NOW = "2026-11-22T12:00:00.000Z";
const HOUR = 3_600_000;
const at = (ms: number) => new Date(Date.parse(NOW) + ms).toISOString();

function setup(yaml = "") {
  process.env.FACTORY_HOME = mkdtempSync(join(tmpdir(), "home-")); // no account config, no plan reading
  const repo = mkdtempSync(join(tmpdir(), "repo-"));
  mkdirSync(join(repo, ".factory"), { recursive: true });
  writeFileSync(join(repo, ".factory/factory.yaml"), `name: t\n${yaml}`);
  const dir = mkdtempSync(join(tmpdir(), "factory-"));
  const db = open(join(dir, "factory.db"));
  setRepo(db, { slug: "acme/api", path: repo, lead: true });
  const calls: string[][] = [];
  const say = { out: JSON.stringify({ type: "result", result: "NONE", usage: { input_tokens: 1000, cache_creation_input_tokens: 200, output_tokens: 50 }, total_cost_usd: 0.01 }), code: 0 };
  const run: Run = (argv) => {
    calls.push(argv);
    if (argv[0] === "claude") return { code: say.code, out: say.out };
    return { code: 1, out: `${argv[0]} is stubbed` };
  };
  let id = 100;
  // A finished work ticket, with the settings it ran on, its cost and whether it was reverted.
  const ticket = (o: { settings?: object; usd?: number; state?: string; reverted?: boolean } = {}) => {
    const t = ++id;
    db.query("INSERT INTO tickets (id, title, state, blueprint, settings, reverted_by, updated_at) VALUES (?, 'x', ?, 'feature', ?, ?, ?)")
      .run(t, o.state ?? "merged", JSON.stringify(o.settings ?? {}), o.reverted ? 900 + t : null, NOW);
    if (o.usd != null) db.query("INSERT INTO usage (message_id, ticket, at, model, input, cache_write_5m, cache_write_1h, cache_read, output, usd) VALUES (?, ?, ?, 'm', 1, 0, 0, 0, 1, ?)").run(`m${t}`, t, NOW, o.usd);
    return t;
  };
  const many = (n: number, o: Parameters<typeof ticket>[0] = {}) => Array.from({ length: n }, () => ticket(o));
  const answer = (text: string) => { say.out = JSON.stringify({ type: "result", result: text, usage: { input_tokens: 1000, cache_creation_input_tokens: 200, output_tokens: 50 }, total_cost_usd: 0.01 }); };
  const go = (now = NOW, force = false) => runLearner(db, { dir, repo, slug: "acme/api", run, now, force });
  return { db, dir, repo, calls, say, ticket, many, answer, go };
}

test("the digest: outcomes by setting value, the target's trend, reverts, lessons, repeated comments, open requests and memory counts", () => {
  const s = setup("learn:\n  target: cost_per_pr\n  tunable: [agents.builder.model]\n  review_every: 2\n");
  s.ticket({ usd: 4 });
  s.ticket({ usd: 6, reverted: true });
  const a = s.ticket({ settings: { "agents.builder.model": "claude-haiku-5-5" }, usd: 1 });
  const b = s.ticket({ settings: { "agents.builder.model": "claude-haiku-5-5" }, usd: 3 });
  s.ticket({ state: "closed" });
  const req = ask(s.db, { to: "maintainer", from: "you", text: "Raise the budget", slug: "acme/api", run: () => ({ code: 1, out: "" }), now: NOW });
  setOverride(s.db, { key: "agents.builder.model", value: "claude-haiku-5-5", reason: "cheaper", tunable: ["agents.builder.model"], now: NOW });
  addLesson(s.db, { area: "src/auth/**", text: "rotate the session id after login", now: NOW });
  for (const [t, n] of [[a, 1], [b, 1], [a, 2]] as const)
    s.db.query("INSERT INTO comments (ticket, n, pr, gh_id, thread, author, body, at) VALUES (?, ?, 1, ?, 'th', 'sam', ?, ?)").run(t, n, `g${t}${n}`, n === 2 ? "Something else." : "Please add a test for this!", NOW);

  const d = learnerDigest(s.db, s.repo);
  expect(Object.keys(d)).toEqual(["target", "floor", "tickets", "trend", "settings", "overrides", "lessons", "repeated_comments", "open_requests", "memory", "reviews", "tools", "candidates", "scripts", "budget", "scripts_budget", "script_jobs"]);
  expect(d.target).toBe("cost_per_pr");
  expect(d.tickets).toEqual({ finished: 5, merged: 4, reverted: 1, revert_rate: 0.25 });
  expect(d.trend).toEqual([{ tickets: "#101–#102", value: 5, n: 2 }, { tickets: `#${a}–#${b}`, value: 2, n: 2 }]);
  expect(d.settings).toEqual([
    { key: "agents.builder.model", value: "(file)", tickets: 3, merged: 2, reverted: 1, target: 5 },
    { key: "agents.builder.model", value: '"claude-haiku-5-5"', tickets: 2, merged: 2, reverted: 0, target: 2 },
  ]);
  expect(d.overrides).toEqual([{ id: 1, key: "agents.builder.model", value: '"claude-haiku-5-5"', since: "2026-11-22", reason: "cheaper" }]);
  expect(d.lessons.map((l) => l.text)).toEqual(["rotate the session id after login"]);
  expect(d.repeated_comments).toEqual([{ text: "Please add a test for this!", times: 2, tickets: 2 }]);
  expect(d.open_requests).toEqual([{ id: req.ask.id, title: "Raise the budget", from: "you" }]);
});

test("a run sends learner.md's prompt and model with the digest; each proposal becomes one learner request, deduped against open ones", () => {
  const s = setup("learn: { warmup_tickets: 2 }\n");
  s.many(2, { usd: 2 });
  ask(s.db, { to: "maintainer", from: "you", text: "Add a lint rule for missing tests", slug: "acme/api", run: () => ({ code: 1, out: "" }), now: NOW }); // yours, open
  s.answer([
    "**PROPOSAL:** Give the reviewer the diff stat first",
    "WHY: review_rounds_per_pr 2.1 -> 1.4 over 12 tickets",
    "PROPOSAL: add a lint rule for missing tests.",
    "WHY: the same comment on 4 PRs",
    "PROPOSAL: a proposal with no evidence",
    "",
  ].join("\n"));
  const r = s.go();
  expect(r).toMatchObject({ ran: true, status: "done" });
  const call = s.calls.find((c) => c[0] === "claude")!;
  expect(call.slice(0, 6)).toEqual(["claude", "-p", "--model", "claude-sonnet-5-5", "--output-format", "json"]);
  expect(call[6]).toContain("You are the learner");
  expect(call[6]).toContain("Write a file");
  expect(call[6]).toContain("PROPOSAL: <the change, in one sentence>");
  expect(call[6]).toContain('"target":"cost_per_pr"');
  // One request filed; the open one isn't asked again; a proposal without WHY is dropped.
  expect(r.filed.map((f) => f.title)).toEqual(["Give the reviewer the diff stat first"]);
  expect(r.skipped).toEqual(["add a lint rule for missing tests."]);
  const note = openAsks(s.db, "maintainer").find((a) => a.id === r.filed[0].id)!;
  expect(note).toMatchObject({ from: "learner", to: "maintainer", text: "Give the reviewer the diff stat first" });
  const md = note.why!; // the evidence
  expect(md).toContain("- review_rounds_per_pr 2.1 -> 1.4 over 12 tickets");
  expect(md).toContain("From learner run #1 on 2026-11-22 (claude-sonnet-5-5), over the newest 2 finished tickets; learn.target: cost_per_pr.");
  // The next run proposing the same thing files nothing while that request is open.
  const again = s.go(NOW, true);
  expect(again.filed).toEqual([]);
  expect(again.skipped).toContain("Give the reviewer the diff stat first");
  // The run is recorded with what it spent.
  expect(s.db.query("SELECT status, tokens_in, tokens_out, usd, proposals, filed FROM learner_runs WHERE id = 1").get())
    .toEqual({ status: "done", tokens_in: 1200, tokens_out: 50, usd: 0.01, proposals: 2, filed: String(r.filed[0].id) });
});

test("~/.factory/agents/learner.md replaces the shipped one", () => {
  const s = setup("learn: { warmup_tickets: 0 }\n");
  mkdirSync(join(process.env.FACTORY_HOME!, "agents"));
  writeFileSync(join(process.env.FACTORY_HOME!, "agents/learner.md"), "---\nrole: learn\nmodel: haiku\n---\nZQ-OWN-LEARNER words.\n");
  s.go();
  const call = s.calls.find((c) => c[0] === "claude")!;
  expect(call[3]).toBe("claude-haiku-5-5");
  expect(call[6]).toContain("ZQ-OWN-LEARNER words.");
  expect(call[6]).not.toContain("You are the learner");
  expect(validateFile("agents/learner.md", readFileSync(join(process.env.FACTORY_HOME!, "agents/learner.md"), "utf8"))).toEqual([]);
});

test("an answer outside the format is unreadable: no request, and the run is recorded as such", () => {
  expect(parseProposals("NONE")).toEqual([]);
  expect(parseProposals("Here are my thoughts: the reviewer is slow.")).toBeNull();
  expect(parseProposals("PROPOSAL: x")).toBeNull(); // no WHY, no NONE
  expect(parseProposals("- PROPOSAL: x\n- WHY: y")).toEqual([{ change: "x", why: "y" }]);
  const s = setup("learn: { warmup_tickets: 0 }\n");
  s.answer("I would change the reviewer's model to haiku.");
  expect(s.go()).toMatchObject({ ran: true, status: "unreadable", filed: [] });
  // Not JSON at all: read as text, its tokens estimated so the budget still counts them.
  s.say.out = "PROPOSAL: y\nWHY: z";
  const r = s.go(NOW, true);
  expect(r.status).toBe("done");
  expect((s.db.query("SELECT tokens_in FROM learner_runs WHERE id = 2").get() as any).tokens_in).toBeGreaterThan(100);
  expect(openAsks(s.db, "maintainer").length).toBe(1);
  // A failing call is recorded as failed and waits an hour before trying again.
  s.say.code = 1; s.say.out = "rate limited";
  s.many(10);
  expect(s.go(at(DAY_MS))).toMatchObject({ ran: true, status: "failed" });
  expect(learnerDue(s.db, s.repo, new Date(at(DAY_MS + HOUR / 2)))).toMatchObject({ due: false, why: expect.stringContaining("failed") });
  expect(learnerDue(s.db, s.repo, new Date(at(DAY_MS + HOUR)))).toMatchObject({ due: true });
});
const DAY_MS = 24 * HOUR;

test("the schedule: after warmup, every learn.review_every merged tickets, and daily when anything merged", () => {
  const s = setup("learn: { warmup_tickets: 3, review_every: 4 }\n");
  s.many(2);
  s.ticket({ state: "closed" }); // closed tickets don't count toward warmup
  expect(learnerHold(s.db, s.repo, new Date(NOW))).toBe("warming up: 2 of learn.warmup_tickets 3 tickets merged, so only logging");
  expect(s.go()).toMatchObject({ ran: false, why: expect.stringContaining("warming up") });
  expect(s.calls).toEqual([]);
  s.ticket();
  expect(learnerDue(s.db, s.repo, new Date(NOW))).toEqual({ due: true, why: "first run" });
  expect(s.go()).toMatchObject({ ran: true });
  expect(learnerDue(s.db, s.repo, new Date(at(DAY_MS)))).toEqual({ due: false, why: "nothing merged since the last run" });
  s.many(3);
  expect(learnerDue(s.db, s.repo, new Date(at(HOUR)))).toEqual({ due: false, why: "ran less than a day ago" });
  expect(learnerDue(s.db, s.repo, new Date(at(DAY_MS)))).toEqual({ due: true, why: "daily run" });
  s.ticket();
  expect(learnerDue(s.db, s.repo, new Date(at(HOUR)))).toEqual({ due: true, why: "4 tickets merged since the last run (learn.review_every 4)" });
  // Not due: no call at all.
  s.go(at(HOUR));
  const n = s.calls.length;
  expect(s.go(at(2 * HOUR))).toMatchObject({ ran: false });
  expect(s.calls.length).toBe(n);
});

test("learn.pause_above holds the run when the day's budget is past it", () => {
  const s = setup("budget: { per_day: { input: 1000, output: 1000 }, learning: 50% }\nlearn: { warmup_tickets: 0, pause_above: 60% }\n");
  const t = s.ticket({ state: "closed" });
  s.db.query("INSERT INTO usage (message_id, ticket, at, model, input, cache_write_5m, cache_write_1h, cache_read, output, usd) VALUES ('u1', ?, ?, 'm', 650, 0, 0, 0, 1, 0)").run(t, NOW);
  expect(learnerHold(s.db, s.repo, new Date(NOW))).toBe("the day's budget is at 65%, past learn.pause_above 60%");
  expect(s.go()).toMatchObject({ ran: false, why: expect.stringContaining("pause_above") });
  expect(s.calls).toEqual([]);
});

test("budget.learning: a share of the day's budget or tokens, charged with each run, and the day's tokens include it", () => {
  expect(learningCap(setup("budget: { per_day: { input: 40M, output: 2M } }\n").repo)).toEqual({ input: 4_000_000, output: 200_000 }); // 10% by default
  expect(learningCap(setup("budget: { per_day: { input: 40M, output: 2M }, learning: 25% }\n").repo)).toEqual({ input: 10_000_000, output: 500_000 });
  expect(learningCap(setup("budget: { learning: 2M/100k }\n").repo)).toEqual({ input: 2_000_000, output: 100_000 });
  expect(learningCap(setup("budget: { learning: 10% }\n").repo)).toBeNull(); // a share of no cap

  const s = setup("budget: { learning: 6000/1000 }\nlearn: { warmup_tickets: 0, pause_above: 100% }\n");
  expect(s.go()).toMatchObject({ ran: true });
  expect(learningSpent(s.db, new Date(NOW))).toEqual({ input: 1200, output: 50 });
  expect(tokensToday(s.db, new Date(NOW))).toEqual({ input: 1200, output: 50 });
  expect(s.go(NOW, true)).toMatchObject({ ran: true }); // 2400 spent
  // The next prompt (~4500 tokens) wouldn't fit in what's left of the 6000.
  const r = s.go(NOW, true);
  expect(r).toMatchObject({ ran: false, why: expect.stringContaining("budget.learning is spent for today") });
  expect(s.calls.filter((c) => c[0] === "claude")).toHaveLength(2);
  // A new day, a new allowance.
  expect(learnerHold(s.db, s.repo, new Date(at(DAY_MS)))).toBeNull();
});

test("factory.yaml's learn.review_every validates", () => {
  expect(validateFile("factory.yaml", "name: t\nlearn: { review_every: 10 }\n")).toEqual([]);
  expect(validateFile("factory.yaml", "name: t\nlearn: { review_every: often }\n").join()).toContain("review_every");
});

test("a run opens with the neighbour map, carries the notes asked of the learner, and handles them once it answers", () => {
  const s = setup("learn: { warmup_tickets: 0 }\n");
  const note = ask(s.db, { to: "learner", from: "overwatch", text: "Is the spec stage worth it for chores?", why: "the person asked", slug: "acme/api", run: () => ({ code: 1, out: "" }), now: NOW });
  s.say.code = 1; // a failed run leaves the note waiting
  s.go();
  expect(openAsks(s.db, "learner").map((a) => a.id)).toEqual([note.ask.id]);
  s.say.code = 0;
  s.go(NOW, true);
  const prompt = s.calls.filter((c) => c[0] === "claude").at(-1)![6];
  expect(prompt.startsWith("## The factory's agents")).toBe(true);
  expect(prompt).toContain(`- Note #${note.ask.id} from overwatch: Is the spec stage worth it for chores? (evidence: the person asked)`);
  expect(openAsks(s.db, "learner")).toEqual([]);
});

// ---- scripts (slice 6): the digest's scripts and budget, and the verdicts ----

const RUN3 = ["Bash: gh issue", "Bash: gh pr", "Bash: git log"];
function scriptsSetup(yaml = "") {
  const s = setup(`learn: { warmup_tickets: 0 }\n${yaml}`);
  const put = (name: string, replaces: string, effects = "read") => {
    const dir = join(s.repo, ".factory/scripts");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), `#!/usr/bin/env bash\n# factory-script\n# name: ${name}\n# description: d\n# usage: ${name} <n>\n# replaces: ${replaces}\n# effects: ${effects}\necho hi\n`);
    chmodSync(join(dir, name), 0o755);
  };
  const state = (script: string, st: string, trial_at: string | null = null) =>
    s.db.query("INSERT INTO script_state (script, scope, state, trial_at, updated_at) VALUES (?, 'repo', ?, ?, ?)").run(script, st, trial_at, NOW);
  const runs = (script: string, n: number, exit = 0) => { for (let i = 0; i < n; i++) s.db.query("INSERT INTO script_runs (script, scope, at, ms, exit, output_bytes, args) VALUES (?, 'repo', ?, 1, ?, 100, '[]')").run(script, NOW, exit); };
  // The same three calls in two tickets: a batch candidate.
  const calls = (...tickets: number[]) => tickets.forEach((t, i) => {
    s.db.query("INSERT INTO sessions (id, ticket, stage, agent, started_at, argv) VALUES (?, ?, 'spec', 'a', ?, '[]')").run(i + 1, t, NOW);
    ["gh issue view 1", "gh pr list", "git log -3"].forEach((c, j) => s.db.query("INSERT INTO tool_calls (id, ticket, session, at, tool, input, input_bytes, output_bytes) VALUES (?, ?, ?, ?, 'Bash', ?, 10, 2048)").run(`c${t}-${j}`, t, i + 1, `2026-11-22T10:0${j}:00Z`, c));
  });
  const verdict = (text: string) => { s.answer(text); return s.go(NOW, true); };
  const decisions = () => s.db.query("SELECT script, verdict, why, run, ask FROM script_decisions ORDER BY id").all() as { script: string; verdict: string; why: string; run: number; ask: string | null }[];
  const stateOf = (script: string) => (s.db.query("SELECT state FROM script_state WHERE script = ?").get(script) as { state: string } | null)?.state;
  return { ...s, argvs: s.calls, put, state, runs, calls, verdict, decisions, stateOf };
}
const BUILD = ["SCRIPT: build ticket-context", "WHY: 3 calls in 2 tickets", "LEVEL: repo", `REPLACES: ${RUN3.join(" > ")}`, "PARAMS: n: the ticket number", "OUTPUT: title, PRs, commits", "SAVING: 2 calls per run", "EFFECTS: read"];
const jobsOf = (db: ReturnType<typeof open>) => listJobs(db);

test("the digest has scripts with their numbers and the learning budget, and drops candidates a script already replaces", () => {
  const s = scriptsSetup("budget: { learning: 2M/100k }\n");
  const [a, b] = s.many(2, { usd: 1 });
  s.calls(a, b);
  // The pool's candidate: its intent is the normalized commands, with the whole commands of two example runs.
  const [cand] = learnerDigest(s.db, s.repo).candidates;
  expect(learnerDigest(s.db, s.repo).candidates).toHaveLength(1);
  expect(cand).toMatchObject({ intent: "gh issue view <n> > gh pr list > git log -<n>", span: "calls", state: "new", found_by: ["window"], tickets: 2, runs: 2, params: [{ name: "n", example: "1" }, { name: "n2", example: "3" }] });
  expect(cand.estimate).toMatchObject({ calls: 4, dependent: false });
  expect(cand.examples).toHaveLength(2);
  expect(cand.examples[0].commands).toEqual(["gh issue view 1", "gh pr list", "git log -3"]);
  s.put("ctx", RUN3.join(" > "));
  s.put("old", RUN3.join(" > "));
  s.state("ctx", "trial", "2026-11-01T00:00:00Z");
  s.runs("ctx", 4); s.runs("ctx", 1, 1);
  const d = learnerDigest(s.db, s.repo, new Date(NOW));
  expect(d.candidates).toEqual([]);
  expect(d.scripts.find((x) => x.name === "ctx")).toMatchObject({ scope: "repo", state: "trial", runs: 5, error_rate: 0.2, calls_saved: 10, misses: 0, tickets_since_trial: 2, effects: "read" });
  expect(d.budget).toEqual({ limit: { input: 2_000_000, output: 100_000 }, spent: { input: 0, output: 0 }, left: { input: 2_000_000, output: 100_000 },
    split: { learner: { input: 0, output: 0 }, benchmarks: { input: 0, output: 0 } }, resets_at: "2026-11-23T00:00:00.000Z" });
  expect(d.scripts_budget).toEqual({ limit: null, spent: { input: 0, output: 0 }, left: null, resets_at: "2026-11-23T00:00:00.000Z", by_script: [] }); // 5% of no day cap is no cap
  // An archived script no longer hides its candidate.
  s.state("old", "archived");
  s.db.query("DELETE FROM script_state WHERE script = 'ctx'").run();
  s.state("ctx", "archived");
  expect(learnerDigest(s.db, s.repo).candidates.length).toBe(0); // old's file is still in scripts/, not archived on disk
});

test("verdicts: keep records only; fix is queued for the scripter; archive moves the file itself and marks the script; ask goes to Overwatch with its id in the decision", () => {
  const s = scriptsSetup();
  s.many(2);
  s.put("ctx", RUN3.join(" > ")); s.put("slow", "Bash: ls > Bash: pwd"); s.put("stale", "Bash: a > Bash: b"); s.put("odd", "Bash: c > Bash: d");
  s.runs("ctx", 6);
  const r = s.verdict([
    "SCRIPT: keep ctx", "WHY: 6 runs, no errors",
    "SCRIPT: fix slow", "WHY: error rate 0.4 above 0.05",
    "- SCRIPT: archive stale", "- WHY: no runs in 20 tickets",
    "SCRIPT: ask odd", "WHY: 2 runs only", "QUESTION: keep odd or archive it?",
  ].join("\n"));
  expect(r).toMatchObject({ status: "done", malformed: 0 });
  expect(r.scripts.map((x) => `${x.verdict} ${x.script}`)).toEqual(["keep ctx", "fix slow", "archive stale", "ask odd"]);
  const d = s.decisions();
  expect(d.map((x) => [x.script, x.verdict, x.run])).toEqual([["ctx", "keep", 1], ["slow", "fix", 1], ["stale", "archive", 1], ["odd", "ask", 1]]);
  expect(d[0].ask).toBeNull();
  expect(openAsks(s.db, "maintainer")).toEqual([]); // scripts never reach the maintainer
  expect(jobsOf(s.db).map((j) => [j.kind, j.name, j.status])).toEqual([["fix", "slow", "queued"]]);
  expect(existsSync(join(s.repo, ".factory/scripts/.archive/stale"))).toBe(true);
  expect(existsSync(join(s.repo, ".factory/scripts/stale"))).toBe(false);
  const ow = openAsks(s.db, "overwatch");
  expect(ow.map((a) => [a.from, a.text])).toEqual([["learner", "keep odd or archive it?"]]);
  expect(d[3].ask).toBe(String(ow[0].id));
  expect(s.stateOf("stale")).toBe("archived");
  expect(s.stateOf("ctx")).toBeUndefined();
  // The same verdicts again queue nothing new while the job is open (one open job per script name).
  s.go(NOW, true);
  expect(jobsOf(s.db)).toHaveLength(1);
  expect(openAsks(s.db, "overwatch").length).toBe(1);
});

test("build: a read script is a scripter job carrying the function contract and real examples, not a maintainer request", () => {
  const s = scriptsSetup();
  const [a, b] = s.many(2); s.calls(a, b);
  const r = s.verdict([...BUILD, `EXAMPLES: ${b}`].join("\n"));
  const job = jobsOf(s.db)[0];
  expect(r.scripts).toEqual([{ script: "ticket-context", verdict: "build", applied: `queued for the scripter (job #${job.id})`, ask: null, job: job.id }]);
  expect(openAsks(s.db, "maintainer")).toEqual([]);
  expect(job).toMatchObject({ kind: "build", name: "ticket-context", scope: "repo", status: "queued", approval: "auto_create", tokens_in: 0, runs: 0 });
  expect(job.spec).toMatchObject({ level: "repo", replaces: RUN3.join(" > "), params: [{ name: "n", meaning: "the ticket number" }], output: "title, PRs, commits", effects: "read" });
  // the named ticket first, then the other; each with the original calls, their input previews and output sizes
  expect(job.spec.examples.map((e) => (e as { ticket: number }).ticket)).toEqual([b, a]);
  expect((job.spec.examples[0] as { calls: unknown[] }).calls).toEqual([
    { tool: "Bash", input: "gh issue view 1", output_bytes: 2048 }, { tool: "Bash", input: "gh pr list", output_bytes: 2048 }, { tool: "Bash", input: "git log -3", output_bytes: 2048 }]);
  expect(job.why).toContain("params");
  expect(s.decisions()[0]).toMatchObject({ script: "ticket-context", verdict: "build", ask: null });
});

test("a build block needs PARAMS and OUTPUT; ARGS and PRINTS still read as them", () => {
  const without = BUILD.filter((l) => !l.startsWith("PARAMS") && !l.startsWith("OUTPUT"));
  expect(parseVerdicts(without.join("\n"))).toMatchObject({ verdicts: [], malformed: 1 });
  expect(parseVerdicts(without.concat(["ARGS: none", "PRINTS: one line"]).join("\n")).verdicts[0].spec).toMatchObject({ params: "none", output: "one line" });
  const v = parseVerdicts([...BUILD, "EXAMPLES: 12, #15"].join("\n")).verdicts[0].spec;
  expect(v).toMatchObject({ params: "n: the ticket number", output: "title, PRs, commits", examples: "12, #15" });
});

test("build verdicts follow scripts.auto_create: read (default) asks for write scripts, off for every one, all for none", () => {
  const WRITE = (t: string) => t.replace("EFFECTS: read", "EFFECTS: write");
  const run = (yaml: string, write: boolean) => {
    const s = scriptsSetup(yaml);
    s.many(2);
    const r = s.verdict(write ? WRITE(BUILD.join("\n")) : BUILD.join("\n"));
    return { r, maint: jobsOf(s.db).length, over: openAsks(s.db, "overwatch") };
  };
  const dflt = run("", true);
  expect(dflt.r.scripts[0].applied).toContain("needs approval");
  expect([dflt.maint, dflt.over.length]).toEqual([0, 1]);
  expect(dflt.over[0].text).toContain('Build script "ticket-context"');
  expect(dflt.over[0].why).toContain("effects: write");
  expect(run("", false).maint).toBe(1);
  expect(run("scripts: { auto_create: read }\n", false).over).toEqual([]);
  const off = run("scripts: { auto_create: off }\n", false);
  expect([off.maint, off.over.length]).toEqual([0, 1]);
  expect(off.over[0].why).toContain("effects: read");
  const all = run("scripts: { auto_create: all }\n", true);
  expect([all.maint, all.over.length]).toEqual([1, 0]);
});

test("the deprecated write_needs_approval: false still lets a write script through, and auto_create wins over it", () => {
  const t = scriptsSetup("scripts: { write_needs_approval: false }\n");
  t.many(2);
  t.verdict(BUILD.join("\n").replace("EFFECTS: read", "EFFECTS: write"));
  expect(jobsOf(t.db).length).toBe(1);
  expect(openAsks(t.db, "overwatch")).toEqual([]);
  const u = scriptsSetup("scripts: { write_needs_approval: false, auto_create: off }\n");
  u.many(2);
  u.verdict(BUILD.join("\n"));
  expect(jobsOf(u.db)).toEqual([]);
  expect(openAsks(u.db, "overwatch").length).toBe(1);
});

test("build and fix with nothing left in budget.scripts become a question to Overwatch, never dropped; budget.learning does not hold them", () => {
  const s = scriptsSetup("budget: { scripts: 1k/100k }\n"); // the learner's own budget (10%, no day cap) is no cap
  s.many(2);
  s.put("slow", "Bash: ls > Bash: pwd");
  // The scripter spent 5k in on an earlier job today.
  s.db.query("INSERT INTO script_jobs (kind, name, scope, spec, status, tokens_in, tokens_out, runs, created_at) VALUES ('build', 'old', 'repo', '{}', 'done', 5000, 10, 1, ?)").run("2026-11-22T10:00:00.000Z");
  s.db.query("INSERT INTO script_job_runs (job, at, model, tokens_in, tokens_out, outcome) VALUES (1, ?, 'm', 5000, 10, 'done')").run("2026-11-22T10:10:00.000Z");
  const r = s.verdict([...BUILD, "SCRIPT: fix slow", "WHY: errors"].join("\n"));
  expect(r.scripts.map((x) => x.applied)).toEqual(["asked Overwatch (budget.scripts has nothing left)", "asked Overwatch (budget.scripts has nothing left)"]);
  expect(jobsOf(s.db).filter((j) => j.name !== "old")).toEqual([]);
  const ow = openAsks(s.db, "overwatch");
  expect(ow.length).toBe(2);
  expect(ow[0].text).toContain("Archive a script or raise budget.scripts?");
  expect(s.decisions().map((x) => [x.verdict, x.ask != null])).toEqual([["build", true], ["fix", true]]);
});

test("build is queued for the scripter while budget.scripts has room, even with budget.learning spent", () => {
  const s = scriptsSetup("budget: { learning: 100k/50, scripts: 1M }\n"); // the run itself spends the whole learning output cap
  s.many(2);
  const r = s.verdict(BUILD.join("\n"));
  expect(r.scripts.map((x) => x.applied)).toEqual(["queued for the scripter (job #1)"]);
  expect(openAsks(s.db, "overwatch")).toEqual([]);
});

test("promote is applied only after trial_tickets and at min_adoption; archive of an unknown script is skipped", () => {
  const s = scriptsSetup("scripts: { trial_tickets: 3 }\n");
  s.many(2);
  s.put("ctx", RUN3.join(" > "));
  s.state("ctx", "trial", "2026-11-22T00:00:00Z");
  s.runs("ctx", 2);
  const r1 = s.verdict("SCRIPT: promote ctx\nWHY: looks good");
  expect(r1.scripts[0].applied).toBe("refused: 2 of scripts.trial_tickets 3 trial tickets");
  expect(s.stateOf("ctx")).toBe("trial");
  expect(s.decisions()[0].why).toStartWith("Not applied: 2 of scripts.trial_tickets 3");
  s.ticket();
  s.db.query("INSERT INTO script_listings (session, script, scope, at) VALUES (1, 'ctx', 'repo', ?)").run(NOW);
  // adoption 2 runs vs 0 misses: 1.0
  const r2 = s.verdict("SCRIPT: promote ctx\nWHY: 3 tickets, adoption 1.0");
  expect(r2.scripts[0].applied).toBe("live");
  expect(s.stateOf("ctx")).toBe("live");
  const r3 = s.verdict("SCRIPT: archive ghost\nWHY: never ran");
  expect(r3).toMatchObject({ scripts: [], malformed: 1 });
  // Below min_adoption: refused.
  const t = scriptsSetup("scripts: { trial_tickets: 1, min_adoption: 0.9 }\n");
  t.many(2); t.put("ctx", RUN3.join(" > ")); t.state("ctx", "trial", "2026-11-22T00:00:00Z"); t.runs("ctx", 1);
  const [x, y] = t.many(2); t.calls(x, y);
  t.db.query("INSERT INTO script_listings (session, script, scope, at) VALUES (1, 'ctx', 'repo', ?)").run(NOW);
  const r4 = t.verdict("SCRIPT: promote ctx\nWHY: x");
  expect(r4.scripts[0].applied).toContain("adoption 0.5 below scripts.min_adoption 0.9");
  expect(t.stateOf("ctx")).toBe("trial");
});

test("malformed blocks are skipped and counted; a good block beside them still applies; scripts.enabled: false ignores verdicts", () => {
  const text = [
    "SCRIPT: keep ctx", "WHY: fine",
    "SCRIPT: frobnicate ctx", "WHY: nope",
    "SCRIPT: fix", "WHY: no name",
    "SCRIPT: build x", "WHY: no spec",
    "SCRIPT: ask ctx", "WHY: no question",
    "SCRIPT: keep ctx",
  ].join("\n");
  const p = parseVerdicts(text);
  expect(p.verdicts.map((v) => v.verdict)).toEqual(["keep"]);
  expect(p.malformed).toBe(5);
  expect(parseVerdicts("NONE")).toEqual({ verdicts: [], candidates: [], added: [], malformed: 0 });
  const s = scriptsSetup();
  s.many(2); s.put("ctx", RUN3.join(" > "));
  expect(s.verdict(text)).toMatchObject({ status: "done", malformed: 5, scripts: [{ verdict: "keep" }] });
  const off = scriptsSetup("scripts: { enabled: false }\n");
  off.many(2); off.put("ctx", RUN3.join(" > "));
  expect(off.verdict("SCRIPT: keep ctx\nWHY: fine")).toMatchObject({ status: "unreadable", scripts: [] });
  expect(learnerDigest(off.db, off.repo).scripts).toEqual([]);
  expect(validateFile("factory.yaml", "name: x\nscripts: { min_adoption: 2 }\n").join()).toContain("scripts.min_adoption");
  expect(validateFile("factory.yaml", "name: x\nscripts: { min_tickets: 1.5, trial_tickets: 10, write_needs_approval: false }\n").join()).toContain("scripts.min_tickets");
  expect(validateFile("factory.yaml", "name: x\nscripts: { min_tickets: 2, max_error_rate: 0.1, archive_unused_after: 30 }\n")).toEqual([]);
});

// ---- the learner's memory file (learnermemory.ts) ----
const AWAY = () => ({ code: 1, out: "" });
const asking = (t: ReturnType<typeof scriptsSetup>, yaml = "") => { t.many(2); return t.verdict(BUILD.join("\n")); }; // auto_create: off, so it asks
const approveAsk = (t: ReturnType<typeof scriptsSetup>) => openAsks(t.db, "overwatch").find((a) => a.text.startsWith("Build script"))!;
const DEC = (t: ReturnType<typeof scriptsSetup>, id: number, answer: string, words: string | null = null, now = at(HOUR)) => decide(t.db, { id, answer, words, dir: t.dir, slug: "acme/api", run: AWAY, now });

test("forRun keeps both headings and the newest entries that fit, dropping the oldest first", () => {
  const dir = mkdtempSync(join(tmpdir(), "mem-"));
  expect(readLearnerMemory(dir)).toBe("");
  for (let i = 1; i <= 6; i++) appendDecision(dir, { at: `2026-12-0${i}T00:00:00Z`, subject: `script s${i}`, what: "approved build", words: "ok", ask: i });
  appendNotes(dir, "2026-12-06T00:00:00Z", ["check s1 later"]);
  const file = readFileSync(learnerMemoryFile(dir), "utf8");
  expect(file).toContain("## Decisions");
  expect(file).toContain("## Notes");
  expect(file).toContain('- 2026-12-01 · script s1 · approved build · "ok" (ask #1)');
  const all = forRun(dir, 100_000);
  expect(all).toContain("script s1");
  const small = forRun(dir, 330);
  expect(small).toContain("## Decisions");
  expect(small).toContain("## Notes");
  expect(small).toContain("script s6");
  expect(small).not.toContain("script s1 ");
  expect(small).toContain("left out");
  expect(Buffer.byteLength(small.split("\n\n(")[0])).toBeLessThanOrEqual(330);
});

test("decide yes on a build approval closes the ask, remembers it, and queues the scripter job with the approval", () => {
  const t = scriptsSetup("scripts: { auto_create: off }\n");
  asking(t);
  const a = approveAsk(t);
  const r = DEC(t, a.id, "yes", "read-only is fine");
  expect(openAsks(t.db, "overwatch")).toEqual([]);
  expect(openAsks(t.db, "maintainer")).toEqual([]);
  expect(r.job).not.toBeNull();
  const m = jobsOf(t.db);
  expect(m).toHaveLength(1);
  expect(m[0]).toMatchObject({ kind: "build", name: "ticket-context", status: "queued", approval: `ask #${a.id}` });
  expect(m[0].why).toContain("Approved by the person (ask #" + a.id + ")");
  expect(m[0].why).toContain("read-only is fine");
  expect(m[0].spec.replaces).toBe(RUN3.join(" > "));
  expect(m[0].spec.params).toEqual([{ name: "n", meaning: "the ticket number" }]);
  const mem = readLearnerMemory(t.dir);
  expect(mem).toContain(`script ticket-context · approved build · "read-only is fine" (ask #${a.id})`);
  // the next run's build verdict doesn't ask again; the open request is the answer
  const again = t.verdict(BUILD.join("\n"));
  expect(openAsks(t.db, "overwatch")).toEqual([]);
  expect(jobsOf(t.db)).toHaveLength(1);
  expect(again.scripts[0].applied).toBe(`already queued for the scripter (job #${m[0].id})`);
});

test("decide no records the decline and the learner doesn't re-ask for learn.memory_declined_days (30 by default)", () => {
  const t = scriptsSetup("scripts: { auto_create: off }\n");
  asking(t);
  const a = approveAsk(t);
  DEC(t, a.id, "no", "not worth it");
  expect(jobsOf(t.db)).toEqual([]);
  expect(readLearnerMemory(t.dir)).toContain("declined build");
  const soon = t.go(at(5 * 24 * HOUR), true);
  expect(soon.scripts[0].applied).toContain("declined");
  expect(openAsks(t.db, "overwatch")).toEqual([]);
  t.answer(BUILD.join("\n"));
  const later = t.go(at(40 * 24 * HOUR), true);
  expect(later.scripts[0].applied).toContain("asked Overwatch");
  expect(openAsks(t.db, "overwatch")).toHaveLength(1);
});

test("decide errors on a closed ask, an ask that isn't learner to overwatch, and a bad answer", () => {
  const t = scriptsSetup("scripts: { auto_create: off }\n");
  asking(t);
  const a = approveAsk(t);
  const other = ask(t.db, { to: "overwatch", from: "you", text: "hi", slug: "acme/api", run: AWAY, now: NOW });
  const toMaint = ask(t.db, { to: "maintainer", from: "learner", text: "x", slug: "acme/api", run: AWAY, now: NOW });
  expect(() => DEC(t, other.ask.id, "yes")).toThrow("isn't a question from the learner to Overwatch");
  expect(() => DEC(t, toMaint.ask.id, "yes")).toThrow("isn't a question from the learner to Overwatch");
  expect(() => DEC(t, a.id, "maybe")).toThrow("usage");
  expect(() => DEC(t, 9999, "yes")).toThrow("no note");
  DEC(t, a.id, "no");
  expect(() => DEC(t, a.id, "no")).toThrow("already closed");
});

test("REMEMBER lines land under Notes, at most 3, and the next prompt carries the memory section", () => {
  const t = scriptsSetup();
  t.answer(["NONE", "REMEMBER: re-check ctx after 10 tickets", "REMEMBER: one", "REMEMBER: two", "REMEMBER: dropped"].join("\n"));
  expect(t.go(NOW, true).status).toBe("done");
  const mem = readLearnerMemory(t.dir);
  const notes = mem.split("## Notes")[1];
  expect(notes).toContain("re-check ctx after 10 tickets");
  expect(notes).toContain("two");
  expect(notes).not.toContain("dropped");
  t.answer("NONE");
  t.go(at(HOUR), true);
  const prompt = t.argvs.filter((c) => c[0] === "claude").at(-1)!.at(-1)!;
  expect(prompt).toContain("Your memory (memory/learner.md)");
  expect(prompt).toContain("re-check ctx after 10 tickets");
});

test("learn.memory_max_kb and learn.memory_declined_days are valid factory.yaml keys", () => {
  expect(validateFile("factory.yaml", "name: t\nlearn: { memory_max_kb: 4, memory_declined_days: 7 }\n")).toEqual([]);
  expect(validateFile("factory.yaml", "name: t\nlearn: { memory_max_kb: lots }\n").join()).toContain("memory_max_kb");
});

// ---- the pool's candidates: CANDIDATE and NEW-CANDIDATE verdicts ----

const CAND = ["CANDIDATE: build 1", "WHY: 3 calls in 2 tickets", "NAME: ticket-ctx", "LEVEL: repo", "PARAMS: n: the ticket number", "OUTPUT: title, PRs, commits", "SAVING: 2 calls per run", "EFFECTS: read"];
function withCandidate(yaml = "") {
  const s = scriptsSetup(yaml);
  const tickets = s.many(2);
  s.calls(...tickets);
  const [c] = learnerDigest(s.db, s.repo, new Date(NOW)).candidates; // the digest refreshes the pool
  return { ...s, tickets, id: c.id };
}

test("the parser reads CANDIDATE and NEW-CANDIDATE blocks and counts the malformed ones", () => {
  const p = parseVerdicts([
    ...CAND, "EXAMPLES: 5",
    "CANDIDATE: dismiss 2", "WHY: each call needs the one before",
    "CANDIDATE: skip #3", "WHY: wait for more tickets",
    "CANDIDATE: ask 4", "WHY: unclear", // no QUESTION
    "CANDIDATE: keep 5", "WHY: not a candidate verdict",
    "CANDIDATE: build x", "WHY: not an id",
    "CANDIDATE: build 6", "WHY: no spec fields",
    "NEW-CANDIDATE: read an issue with its comments", "PARAMS: issue: the number", "OUTPUT: title and comments", "EXAMPLES: 12, #15",
    "NEW-CANDIDATE: no tickets", "PARAMS: none", "OUTPUT: one line",
  ].join("\n"));
  expect(p.candidates.map((c) => `${c.verdict} ${c.id} ${c.name}`)).toEqual(["build 1 ticket-ctx", "dismiss 2 null", "skip 3 null"]);
  expect(p.candidates[0].spec).toMatchObject({ level: "repo", params: "n: the ticket number", examples: "5" });
  expect(p.added).toEqual([{ intent: "read an issue with its comments", params: "issue: the number", output: "title and comments", tickets: [12, 15] }]);
  expect(p.malformed).toBe(5);
});

test("candidate verdicts: dismiss sticks across a pool refresh and leaves the digest; skip changes nothing", () => {
  const s = withCandidate();
  const r = s.verdict([`CANDIDATE: skip ${s.id}`, "WHY: wait", `CANDIDATE: dismiss ${s.id}`, "WHY: the calls are noise"].join("\n"));
  expect(r).toMatchObject({ status: "done", malformed: 0 });
  expect(r.scripts.map((x) => `${x.verdict} ${x.script} ${x.applied}`)).toEqual([`skip candidate #${s.id} left in the pool`, `dismiss candidate #${s.id} dismissed`]);
  expect(listCandidates(s.db).map((c) => [c.id, c.state])).toEqual([[s.id, "dismissed"]]);
  // A refresh finds the same run again and keeps the state; the digest no longer lists it.
  const cfg = scriptsConfig();
  expect(refreshPool(s.db, cfg, new Date(NOW)).map((c) => c.state)).toEqual(["dismissed"]);
  expect(learnerDigest(s.db, s.repo, new Date(NOW)).candidates).toEqual([]);
  expect(JSON.parse((s.db.query("SELECT value FROM meta WHERE key = ?").get(`learner:decision:candidate:${s.id}`) as { value: string }).value)).toMatchObject({ answer: "no", why: "the calls are noise" });
  // The page keeps it with its reason.
  const dismissed = scriptsPage(s.db, { repo: s.repo, now: NOW }).candidates[0];
  expect(dismissed).toMatchObject({ id: s.id, state: "dismissed", why: "the calls are noise", when: NOW });
  expect(s.decisions()).toEqual([]); // not a script decision
  expect(jobsOf(s.db)).toEqual([]);
});

test("candidate verdicts: an id the pool doesn't hold, or one already dismissed, is malformed", () => {
  const s = withCandidate();
  expect(s.verdict("CANDIDATE: dismiss 99\nWHY: none").malformed).toBe(1);
  s.verdict(`CANDIDATE: dismiss ${s.id}\nWHY: noise`);
  expect(s.verdict(`CANDIDATE: build ${s.id}\nWHY: x\nLEVEL: repo\nPARAMS: none\nOUTPUT: o`).malformed).toBe(1);
});

test("NEW-CANDIDATE adds a candidate found by the learner, from its tickets' calls, and a refresh keeps it", () => {
  const s = withCandidate();
  const [a] = s.tickets;
  const r = s.verdict(["NEW-CANDIDATE: summarize a ticket's recent git history", "PARAMS: ticket: the ticket number; depth: how many commits", "OUTPUT: one line a commit", `EXAMPLES: ${a}, 9999`].join("\n"));
  expect(r).toMatchObject({ status: "done", malformed: 0 });
  const added = listCandidates(s.db).find((c) => c.found_by.includes("learner"))!;
  expect(r.scripts.map((x) => x.applied)).toEqual([`added to the pool as #${added.id}`]);
  expect(added).toMatchObject({ intent: "summarize a ticket's recent git history", output: "one line a commit", state: "new", params: [{ name: "ticket", example: "the ticket number" }, { name: "depth", example: "how many commits" }] });
  expect(added.evidence.map((e) => e.ticket)).toEqual([a]); // 9999 made no calls
  refreshPool(s.db, scriptsConfig(), new Date(NOW));
  expect(listCandidates(s.db).some((c) => c.id === added.id)).toBe(true);
  expect(learnerDigest(s.db, s.repo, new Date(NOW)).candidates.map((c) => c.found_by)).toContainEqual(["learner"]);
  // Tickets that made no calls at all: nothing to show, so nothing is added.
  expect(s.verdict("NEW-CANDIDATE: nothing\nPARAMS: none\nOUTPUT: o\nEXAMPLES: 9999").malformed).toBe(1);
});

test("CANDIDATE: build queues the scripter with the candidate's own occurrences and sets it building", () => {
  const s = withCandidate();
  const r = s.verdict(CAND.join("\n"));
  const job = jobsOf(s.db)[0];
  expect(r.scripts).toEqual([{ script: "ticket-ctx", verdict: "build", applied: `queued for the scripter (job #${job.id})`, ask: null, job: job.id }]);
  expect(job).toMatchObject({ kind: "build", name: "ticket-ctx", status: "queued" });
  expect(job.spec.replaces).toBe("gh issue view <n> > gh pr list > git log -<n>"); // REPLACES defaults to the intent
  expect((job.spec.examples[0] as { calls: unknown[] }).calls).toEqual([
    { tool: "Bash", input: "gh issue view 1", output_bytes: 2048 }, { tool: "Bash", input: "gh pr list", output_bytes: 2048 }, { tool: "Bash", input: "git log -3", output_bytes: 2048 }]);
  expect(listCandidates(s.db)[0]).toMatchObject({ id: s.id, state: "building" });
  expect(s.decisions()).toMatchObject([{ script: "ticket-ctx", verdict: "build" }]);
  const page = scriptsPage(s.db, { repo: s.repo, now: NOW }).candidates[0];
  expect(page).toMatchObject({ id: s.id, name: "ticket-ctx", state: "building", tickets: 2, runs: 2, found_by: ["window"], dependent: false });
  expect(page.example).toMatchObject({ role: "spec", commands: ["gh issue view 1", "gh pr list", "git log -3"] });
});

test("CANDIDATE: build for a write script asks Overwatch; the person's yes builds it from the candidate's occurrences; ask files its question", () => {
  const s = withCandidate();
  const r = s.verdict(CAND.map((l) => (l === "EFFECTS: read" ? "EFFECTS: write" : l)).join("\n"));
  const ow = openAsks(s.db, "overwatch");
  expect(r.scripts[0]).toMatchObject({ script: "ticket-ctx", ask: ow[0].id, job: null });
  expect(listCandidates(s.db)[0]).toMatchObject({ state: "asked", request: ow[0].id });
  expect(scriptsPage(s.db, { repo: s.repo, now: NOW }).candidates[0]).toMatchObject({ state: "asked", name: "ticket-ctx", request: { id: ow[0].id, name: "ticket-ctx" } });
  const dir = mkdtempSync(join(tmpdir(), "mem-"));
  const out = decide(s.db, { id: ow[0].id, answer: "yes", dir, slug: "acme/api", run: () => ({ code: 1, out: "" }), now: NOW });
  expect(jobsOf(s.db)).toHaveLength(1);
  expect((jobsOf(s.db)[0].spec.examples[0] as { calls: unknown[] }).calls).toHaveLength(3); // the candidate's, not label matching
  expect(out.job).not.toBeNull();
  expect(listCandidates(s.db)[0].state).toBe("building");

  const t = withCandidate();
  t.verdict(`CANDIDATE: ask ${t.id}\nWHY: unclear\nQUESTION: is a ticket summary worth a script?`);
  const q = openAsks(t.db, "overwatch")[0];
  expect(q.text).toBe("is a ticket summary worth a script?");
  expect(listCandidates(t.db)[0]).toMatchObject({ state: "asked", request: q.id });
});
