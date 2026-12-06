// The scripter (agents/scripter.md, docs/scripts-plan.md, "The scripter"): a global agent that writes and fixes factory
// scripts, one job at a time. Like the learner it is one `claude -p` call, so its tokens are exact. The call runs outside any
// transaction; the daemon then validates the file, trusts only a reply whose examples all PASS, and puts the script on trial.
// Writes are kept to the scripts folders twice: the session gets the guard hook (guard.ts) with those folders as its only roots,
// and afterwards the daemon checks nothing else changed (git status in the repo, mtimes under the factory home).
import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { ask, notesSection, openAsks, takeNotes } from "./ask.ts";
import { loadAgent } from "./agents.ts";
import { factoryHome } from "./globals.ts";
import { guardSettings, takeHardStop } from "./guard.ts";
import { readAccount } from "./account.ts";
import { readAnswer, scriptsHold } from "./learner.ts";
import { pinModel } from "./models.ts";
import { readFactory, type Run } from "./runner.ts";
import { getJob, listJobs, type Job } from "./scriptjobs.ts";
import { listScripts, scriptsConfig, scriptsDir, trialScript } from "./scripts.ts";
import { getMeta, setMeta } from "./db.ts";

export type ScripterResult = { ran: boolean; why: string; job?: Job };

// Where a job's script goes, and the two folders the scripter may write in.
export const scopeDir = (scope: Job["scope"], repo: string) => (scope === "global" ? scriptsDir() : join(repo, ".factory", "scripts"));
export const writableDirs = (repo: string) => [join(repo, ".factory", "scripts"), scriptsDir()];

// ---- the reply ----

export type Reply = { examples: { n: number; pass: boolean; note: string }[]; summary: string };

// EXAMPLE <n>: PASS|FAIL <note> lines and one SUMMARY line; null when it has neither (an unreadable answer).
export function parseReply(out: string): Reply | null {
  const lines = out.split("\n").map((l) => l.trim().replace(/^[-*>\s`]+/, "").replace(/\*\*/g, "").replace(/`+$/, "").trim()).filter(Boolean);
  const examples: Reply["examples"] = [];
  let summary = "";
  for (const l of lines) {
    const e = l.match(/^example\s*(\d+)\s*:\s*(pass|fail)\b\s*(.*)$/i);
    if (e) { examples.push({ n: Number(e[1]), pass: e[2].toLowerCase() === "pass", note: e[3].trim() }); continue; }
    const s = l.match(/^summary\s*:\s*(.+)$/i);
    if (s && !summary) summary = s[1].trim();
  }
  return examples.length || summary ? { examples, summary } : null;
}

// ---- the write restriction, checked afterwards ----

const walk = (dir: string, into: Map<string, string>, skip: (p: string) => boolean) => {
  if (!existsSync(dir)) return;
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (skip(p)) continue;
    const st = statSync(p);
    if (st.isDirectory()) walk(p, into, skip);
    else into.set(p, `${st.size}:${st.mtimeMs}`);
  }
};

// What a run must not change: the repo's changed files (git status, content stamps), and the factory home's own settings,
// agents, skills and memory (config.yaml, agents/, skills/, examples/, memory/), by size and mtime.
export type Snapshot = Map<string, string>;
export function snapshot(repo: string, home = factoryHome()): Snapshot {
  const snap: Snapshot = new Map();
  const g = Bun.spawnSync(["git", "-C", repo, "status", "--porcelain", "--untracked-files=all"], { stdout: "pipe", stderr: "ignore" });
  if (g.exitCode === 0) {
    for (const l of g.stdout.toString().split("\n").filter(Boolean)) {
      const rel = l.slice(3).replace(/^.* -> /, "").replace(/^"|"$/g, "");
      const p = join(repo, rel);
      let stamp = "gone";
      try { const st = statSync(p); stamp = `${st.size}:${st.mtimeMs}`; } catch {}
      snap.set(p, `${l.slice(0, 2)}:${stamp}`);
    }
  }
  const keep = [join(home, "config.yaml"), ...["agents", "skills", "examples", "memory"].map((d) => join(home, d))];
  for (const k of keep) {
    if (!existsSync(k)) continue;
    if (statSync(k).isDirectory()) walk(k, snap, () => false);
    else snap.set(k, `${statSync(k).size}:${statSync(k).mtimeMs}`);
  }
  return snap;
}

// The files that changed between two snapshots and are not under a scripts folder.
export function strays(before: Snapshot, after: Snapshot, dirs: string[]): string[] {
  const under = (p: string) => dirs.some((d) => p === d || p.startsWith(resolve(d) + sep));
  const changed = new Set<string>();
  for (const [p, v] of after) if (before.get(p) !== v) changed.add(p);
  for (const p of before.keys()) if (!after.has(p)) changed.add(p);
  return [...changed].filter((p) => !under(p)).sort();
}

// ---- the prompt ----

const FORMAT = [
  "Answer in exactly this format and nothing else, one EXAMPLE line per example in the job, in order, then one SUMMARY line:",
  "EXAMPLE <n>: PASS|FAIL <what you ran and what it printed, in one line>",
  "SUMMARY: <what you wrote, or why you could not, in one line>",
];

export function jobPrompt(job: Job, o: { repo: string; maxKb: number }): string {
  const dir = scopeDir(job.scope, o.repo);
  const path = `${dir}/${job.name}`;
  const s = job.spec;
  const ex = s.examples.map((e, i) => "calls" in e
    ? `Example ${i + 1}: ticket #${e.ticket}\n${e.calls.map((c, j) => `  ${j + 1}. ${c.tool}: ${c.input} -> ${c.output_bytes} bytes`).join("\n")}`
    : `Example ${i + 1}: a run of the script${e.ticket != null ? ` in ticket #${e.ticket}` : ""}: args ${JSON.stringify(e.args)}, exit ${e.exit}, ${e.output_bytes} bytes printed`);
  return [
    `Job #${job.id}: ${job.kind} the factory script "${job.name}".`,
    `Scope: ${job.scope}. Write it at ${path} (the only folders you may write in: ${writableDirs(o.repo).join(" and ")}). The repo to run it in is ${o.repo}.`,
    `Function: ${job.name}(${s.params.map((p) => p.name).join(", ")}) -> ${s.output}`,
    `Params: ${s.params.length ? s.params.map((p) => `${p.name}: ${p.meaning}`).join("; ") : "none"}`,
    `Replaces: ${s.replaces || "(see the script)"}`,
    `Effects: ${s.effects}. Output cap: scripts.max_output_kb is ${o.maxKb} KB.`,
    ...(s.saving ? [`Expected saving: ${s.saving}`] : []),
    ...(job.kind === "fix" ? [`What is wrong: ${s.fix || job.why || "see the examples"}. The script is at ${path}; read it first.`] : []),
    ...(job.why ? [`Why this job exists:\n${job.why}`] : []),
    `Examples (real past invocations${job.kind === "fix" ? " of the script" : ", from the tool calls agents made"}):`,
    ...(ex.length ? ex : ["(none recorded: say so in SUMMARY, and write one EXAMPLE 1 line for the run you tried)"]),
  ].join("\n");
}

// ---- the run ----

const failedJobs = (db: Database, name: string) => (db.query("SELECT COUNT(*) AS n FROM script_jobs WHERE name = ? AND status = 'failed' AND COALESCE(result, '') != 'cancelled'").get(name) as { n: number }).n;

// Fails a job: the reason on the job and the decision log, and the second failure for one script goes to Overwatch.
function fail(db: Database, job: Job, why: string, o: { slug: string; run: Run; now: string }) {
  db.query("UPDATE script_jobs SET status = 'failed', failures = failures + 1, done_at = ?, result = ? WHERE id = ?").run(o.now, why.slice(0, 500), job.id);
  db.query("INSERT INTO decisions (ticket, who, what, why, at) VALUES (NULL, 'scripter', ?, ?, ?)").run(`${job.kind} ${job.name} failed`.slice(0, 200), why.slice(0, 500), o.now);
  if (failedJobs(db, job.name) >= 2 && !getMeta(db, `scripter:asked:${job.name}`)) {
    const r = ask(db, { to: "overwatch", from: "scripter", slug: o.slug, run: o.run, now: o.now,
      text: `The scripter could not ${job.kind} the script "${job.name}" twice. What should it do?`,
      why: `- Latest failure (job #${job.id}): ${why}\n- Jobs: factory scripter jobs. The learner sees both failures in its digest and may drop the script, or you can ask it for a different spec.` });
    setMeta(db, `scripter:asked:${job.name}`, String(r.ask.id));
    db.query("UPDATE script_jobs SET ask = ? WHERE id = ?").run(r.ask.id, job.id);
  }
}

// One job, start to end. Returns the job as it stands. `commit` wraps the database writes (a lock the daemon takes); the claude call runs outside it.
export function runJob(db: Database, job: Job, o: { dir: string; repo: string; slug: string; run: Run; now: string; commit?: (fn: () => void) => void }): Job {
  const commit = o.commit ?? ((fn) => db.transaction(fn)());
  const now = new Date(o.now);
  const fin = (fn: () => void) => { commit(fn); return getJob(db, job.id)!; };
  const held = scriptsHold(db, o.repo, now);
  if (held) return fin(() => db.query("UPDATE script_jobs SET status = 'held', result = ? WHERE id = ?").run(held, job.id));
  const agent = loadAgent(o.repo, "scripter");
  if (!agent) throw new Error("no scripter agent: neither ~/.factory/agents/scripter.md nor the shipped agents/scripter.md is there");
  const cfg = scriptsConfig(readFactory(o.repo), readAccount());
  const notes = openAsks(db, "scripter");
  const prompt = [agent.prompt as string, ...FORMAT, jobPrompt(job, { repo: o.repo, maxKb: cfg.max_output_kb }), notesSection(notes)].filter(Boolean).join("\n\n");
  const model = pinModel(cfg.scripter.model)!;
  commit(() => db.query("UPDATE script_jobs SET status = 'running', started_at = COALESCE(started_at, ?), result = NULL WHERE id = ?").run(o.now, job.id));

  // The call: the guard hook keeps Edit, Write and shell redirects inside the scripts folders (roots), and the usual hard stops apply.
  const dirs = writableDirs(o.repo);
  const log = join(o.dir, "scripter.hard-stops.jsonl");
  takeHardStop(log); // nothing left from an earlier run
  const guard = guardSettings({ stops: ["push-to-main", "destructive-commands", "outside-worktree", "secrets-in-output"], roots: dirs, log });
  const settings = JSON.stringify({ ...(guard ? JSON.parse(guard) : {}), permissions: { allow: ["Bash", "Read", "Glob", "Grep", "Edit", "Write"], deny: ["Bash(git commit:*)", "Bash(git push:*)"], additionalDirectories: [o.repo, ...dirs] } });
  const before = snapshot(o.repo);
  let a = { text: "", input: 0, output: 0, usd: null as number | null, error: true }, code = 0, err: string | null = null;
  try {
    const r = o.run(["claude", "-p", "--model", model, "--output-format", "json", "--permission-mode", "acceptEdits", "--settings", settings, prompt], o.repo);
    code = r.code;
    a = readAnswer(r.out, prompt);
    if (code !== 0 || a.error) err = `exit ${code}: ${a.text.split("\n")[0].slice(0, 160)}`;
  } catch (e) { err = (e as Error).message.slice(0, 160); a.input = Math.ceil(prompt.length / 4); }
  const stop = takeHardStop(log);
  const stray = strays(before, snapshot(o.repo), dirs);

  // What came of it, in the order a failure is clearest.
  let why: string | null = err;
  if (!why && stop) why = `a hard stop: ${stop}`;
  if (!why && stray.length) why = `it changed files outside the scripts folders: ${stray.slice(0, 3).map((p) => relative(o.repo, p).startsWith("..") ? p : relative(o.repo, p)).join(", ")}${stray.length > 3 ? ` and ${stray.length - 3} more` : ""}`;
  const found = listScripts({ repo: o.repo }).find((s) => s.name === job.name && s.scope === job.scope);
  const reply = parseReply(a.text);
  if (!why && !found) why = `no script "${job.name}" in ${scopeDir(job.scope, o.repo)} after the run`;
  if (!why && found && found.errors.length) why = `factory validate: ${found.errors[0].replace(/^.*?: /, "")}${found.errors.length > 1 ? ` (and ${found.errors.length - 1} more)` : ""}`;
  if (!why && found && job.kind === "build" && (!found.params || !found.output)) why = `header: missing \`${!found.params ? "params" : "output"}\` (the scripter writes function-shaped scripts)`;
  if (!why && !reply) why = "unreadable answer: no EXAMPLE or SUMMARY lines";
  const want = job.spec.examples.length;
  if (!why && reply) {
    const bad = reply.examples.filter((e) => !e.pass);
    if (bad.length) why = `example ${bad[0].n} failed: ${bad[0].note || reply.summary}`.slice(0, 300);
    else if (want && new Set(reply.examples.map((e) => e.n)).size < want) why = `only ${new Set(reply.examples.map((e) => e.n)).size} of ${want} examples were checked`;
    else if (!want && !reply.summary) why = "no examples and no summary";
  }

  return fin(() => {
    // The run's own tokens, always: a failed run cost as much as a good one.
    db.query("INSERT INTO script_job_runs (job, at, model, tokens_in, tokens_out, usd, outcome, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(job.id, o.now, model, a.input, a.output, a.usd, why ? "failed" : "done", why ?? reply?.summary ?? null);
    db.query("UPDATE script_jobs SET tokens_in = tokens_in + ?, tokens_out = tokens_out + ?, usd = COALESCE(usd, 0) + COALESCE(?, 0), runs = runs + 1 WHERE id = ?").run(a.input, a.output, a.usd, job.id);
    if (why) return fail(db, job, why, o);
    try {
      // A build goes on trial (a fix leaves the script's state as it is). The person's approval, where scripts.auto_create asked for it, is the job's.
      const result = job.kind === "build"
        ? trialScript(db, { name: job.name, repo: o.repo, request: job.ask != null ? String(job.ask) : null, approved: !!job.approval?.startsWith("ask #"), autoCreate: cfg.auto_create, now: o.now })
        : `${job.name} fixed`;
      db.query("UPDATE script_jobs SET status = 'done', done_at = ?, result = ? WHERE id = ?").run(o.now, `${reply?.summary || result} (${result})`.slice(0, 500), job.id);
      db.query("INSERT INTO decisions (ticket, who, what, why, at) VALUES (NULL, 'scripter', ?, ?, ?)").run(`${job.kind} ${job.name} done`.slice(0, 200), reply?.summary ?? null, o.now);
      takeNotes(db, "scripter", o.now);
    } catch (e) { fail(db, job, (e as Error).message.split("\n")[0], o); }
  });
}

// Up to scripts.scripter.max_per_tick jobs, oldest first (held ones are tried again): from the tick, or `factory scripter run`.
// `only`: that job (any open one), and the limit doesn't apply.
export function runScripter(db: Database, o: { dir: string; repo: string; slug: string; run: Run; now: string; only?: number; commit?: (fn: () => void) => void }): { ran: Job[]; why: string } {
  const cfg = scriptsConfig(readFactory(o.repo), readAccount());
  if (!cfg.enabled) return { ran: [], why: "scripts.enabled is off" };
  // A job left `running` was cut off with the daemon: it goes back in the queue.
  db.query("UPDATE script_jobs SET status = 'queued' WHERE status = 'running'").run();
  let jobs: Job[];
  if (o.only != null) {
    const j = getJob(db, o.only);
    if (!j) throw new Error(`no scripter job #${o.only}; factory scripter jobs lists them`);
    if (!["queued", "held"].includes(j.status)) throw new Error(`job #${j.id} is ${j.status}`);
    jobs = [j];
  } else jobs = listJobs(db, { open: true }).filter((j) => ["queued", "held"].includes(j.status)).slice(0, cfg.scripter.max_per_tick);
  if (!jobs.length) return { ran: [], why: "no queued jobs" };
  const ran: Job[] = [];
  for (const j of jobs) {
    const r = runJob(db, j, o);
    ran.push(r);
    if (r.status === "held") break; // the budget is spent for every job
  }
  return { ran, why: "" };
}

