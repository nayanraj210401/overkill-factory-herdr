import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateScriptsPage } from "../lib/scripts.js";
import { main, paths, writeScriptsPage } from "./cli.ts";
import { open } from "./db.ts";
import { refreshPool } from "./candidates/pool.ts";
import { scriptsConfig } from "./scripts.ts";
import { SOURCE_CAP, scriptsPage } from "./scriptspage.ts";

const before = process.env.FACTORY_HOME;
afterEach(() => { if (before === undefined) delete process.env.FACTORY_HOME; else process.env.FACTORY_HOME = before; });

const NOW = "2026-12-06T12:00:00Z";
const put = (dir: string, name: string, replaces: string, body = "echo hi\n") => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), `#!/usr/bin/env bash\n# factory-script\n# name: ${name}\n# description: does ${name}\n# usage: ${name} <n>\n# replaces: ${replaces}\n# effects: read\n# roles: spec\n${body}`);
  chmodSync(join(dir, name), 0o755);
};

// A live script (lint), a trial one (ctx, with a run and a decision), an archived one (old), and three candidates.
function fixture() {
  const home = (process.env.FACTORY_HOME = mkdtempSync(join(tmpdir(), "page-home-")));
  put(join(home, "scripts"), "lint", "Bash: bun test > Bash: bun lint");
  put(join(home, "scripts"), "ctx", "Bash: gh issue > Bash: git log");
  put(join(home, "scripts", ".archive"), "old", "Bash: ls > Bash: pwd");
  const db = open(":memory:");
  for (const id of [1, 2, 3]) db.query("INSERT INTO tickets (id, title, blueprint, updated_at) VALUES (?, 't', 'feature', ?)").run(id, NOW);
  for (const id of [1, 2, 3]) db.query("INSERT INTO sessions (id, ticket, stage, agent, started_at, argv) VALUES (?, ?, 'spec', 'a', ?, '[]')").run(id, id, NOW);
  db.query("INSERT INTO script_state (script, scope, state, trial_at, request, updated_at) VALUES ('lint', 'global', 'live', NULL, NULL, '2026-12-04T00:00:00Z'), ('ctx', 'global', 'trial', '2026-12-02T00:00:00Z', '7', '2026-12-02T00:00:00Z'), ('old', 'global', 'archived', NULL, NULL, '2026-12-03T00:00:00Z')").run();
  let n = 0;
  // Per ticket: gh issue > git log (ctx replaces it), git status > git diff > git log (a new candidate), Read x3 and Glob > Grep > Read.
  const call = (ticket: number, at: string, tool: string, input: string, bytes: number) =>
    db.query("INSERT INTO tool_calls (id, ticket, session, at, tool, input, input_bytes, output_bytes) VALUES (?, ?, ?, ?, ?, ?, 10, ?)").run(`c${++n}`, ticket, ticket, at, tool, input, bytes);
  for (const t of [1, 2, 3]) {
    const d = `2026-12-0${t}T10:0`;
    call(t, `${d}0:00Z`, "Bash", "git status", 1024);
    call(t, `${d}1:00Z`, "Bash", "git diff --stat", 2048);
    call(t, `${d}2:00Z`, "Bash", "git log -3", 1024);
    call(t, `${d}3:00Z`, "Edit", "/a.ts", 10);
    call(t, `${d}4:00Z`, "Glob", "src/**", 512);
    call(t, `${d}5:00Z`, "Grep", "export", 512);
    call(t, `${d}6:00Z`, "Read", "/a.ts", 1024);
    call(t, `${d}7:00Z`, "Task", "sub", 5);
    call(t, `${d}8:00Z`, "Bash", "bun install", 512);
    call(t, `${d}9:00Z`, "Bash", "bun run build", 512);
    call(t, `${d}9:30Z`, "Bash", "bun run test", 512);
  }
  db.query("INSERT INTO script_runs (script, scope, ticket, session, at, ms, exit, output_bytes, args) VALUES ('ctx', 'global', 1, 1, '2026-12-05T09:00:00Z', 5, 0, 2048, '[]')").run();
  db.query("INSERT INTO script_decisions (script, verdict, why, run, at, ask) VALUES ('ctx', 'keep', 'Adoption is fine.', 3, '2026-12-05T10:00:00Z', NULL), ('lint', 'ask', 'Keep or not?', 3, '2026-12-05T11:00:00Z', '2'), ('old', 'archive', 'Too big.', 3, '2026-12-03T00:00:00Z', NULL)").run();
  const ask = (from: string, to: string, text: string, why: string | null, delivered: string | null, done: string | null) =>
    db.query("INSERT INTO asks (from_agent, to_agent, text, why, at, delivered_at, done_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(from, to, text, why, NOW, delivered, done);
  ask("learner", "maintainer", "Write factory script \"git-state\" (global level, in ~/.factory/scripts/)", "- Spec: Level global; replaces: Bash: git status > Bash: git diff > Bash: git log; prints: one block.", null, null); // id 1: asked
  ask("learner", "overwatch", "Archive lint or raise the budget?", "n", NOW, null); // id 2: the lint decision's ask, delivered
  ask("learner", "maintainer", "Write factory script \"verify\" (global level, in ~/.factory/scripts/)", "- Spec: Level global; replaces: Bash: bun install > Bash: bun run > Bash: bun run.", NOW, null); // id 3: building
  // The pool, with the states the learner and the person would have given it.
  refreshPool(db, scriptsConfig(), new Date(NOW));
  const set = (like: string, state: string, request: number | null) => db.query("UPDATE script_candidates SET state = ?, request = ? WHERE intent LIKE ?").run(state, request, like);
  set("git status%", "asked", 1);
  set("bun install%", "building", 3);
  db.query("INSERT INTO script_candidates (intent, params, output, span, evidence, estimate, found_by, state, first_seen_at, updated_at) VALUES ('Read: <path>', '[]', '', 'calls', ?, '{\"calls\":1,\"output_kb\":3,\"confidence\":\"low\",\"dependent\":false}', '[\"repeat\"]', 'dismissed', ?, ?)")
    .run(JSON.stringify([{ ticket: 1, session: 1, first: "2026-12-01T10:06:00Z", last: "2026-12-01T10:06:00Z", params: {}, output_bytes: 1024 }, { ticket: 2, session: 2, first: "2026-12-02T10:06:00Z", last: "2026-12-02T10:06:00Z", params: {}, output_bytes: 1024 }]), NOW, NOW);
  db.query("INSERT INTO meta (key, value) VALUES ('learner:decision:candidate:' || (SELECT id FROM script_candidates WHERE intent = 'Read: <path>'), ?)").run(JSON.stringify({ answer: "no", at: "2026-12-05T00:00:00Z", ask: 0, why: "Not a script's job." }));
  return { db, home };
}

test("the page on a fixture: scripts in each state, candidates in each state, decisions", () => {
  const { db } = fixture();
  const page = scriptsPage(db, { now: NOW });
  expect(validateScriptsPage(page)).toEqual([]);
  expect(page.at).toBe(NOW);
  const by = Object.fromEntries(page.scripts.map((s) => [s.name, s]));
  expect(Object.keys(by).sort()).toEqual(["ctx", "lint", "old"]);
  expect(by.lint).toMatchObject({ state: "live", scope: "global", effects: "read", roles: ["spec"], description: "does lint", usage: "lint <n>" });
  expect(by.ctx).toMatchObject({ state: "trial", runs: 1, calls_saved: 1, source_cut: 0 });
  expect(by.ctx.history).toMatchObject({ trial_at: "2026-12-02T00:00:00Z", request: "7" });
  expect(by.ctx.history.decisions.map((d) => d.verdict)).toEqual(["keep"]);
  expect(by.ctx.history.events.map((e) => e.kind)).toEqual(["trial", "keep"]);
  expect(by.ctx.history.events.map((e) => e.kind)).toEqual(["trial", "keep"]);
  expect(by.ctx.recent_runs.map((r) => r.exit)).toEqual([0]);
  expect(by.ctx.daily.at(-1)!.day).toBe("2026-12-06");
  // the replaced calls with their average output: git log is 1 KB; gh issue was never seen
  expect(by.ctx.replaces).toEqual([{ label: "Bash: gh issue", avg_output_kb: null }, { label: "Bash: git log", avg_output_kb: 1 }]);
  expect(by.ctx.brief).toEqual(["- factory script ctx <n>", "  does ctx", "  Use instead of: Bash: gh issue, Bash: git log"]);
  expect(by.ctx.source.startsWith("#!/usr/bin/env bash")).toBe(true);
  // archived: no brief lines, its source and its state history remain
  expect(by.old).toMatchObject({ state: "archived", brief: null });
  expect(by.old.source).toContain("factory-script");
  // an ask on a decision comes with its text and state
  expect(page.decisions.map((d) => `${d.verdict} ${d.script}`)).toEqual(["archive old", "ask lint", "keep ctx"]);
  expect(page.decisions[1].ask).toEqual({ id: 2, to: "overwatch", text: "Archive lint or raise the budget?", state: "delivered" });
  expect(page.decisions[2].ask).toBeNull();
  expect(page.totals).toMatchObject({ scripts_in_use: 2, calls_saved: 1, runs: 1 });
  expect(page.budget).toBeNull(); // no repo
  // candidates from the pool: new, asked (request #1, undelivered), building (request #3, delivered), dismissed; the Glob > Grep > Read run is dependent
  const c = (first: string) => page.candidates.find((x) => x.intent.startsWith(first))!;
  expect(page.candidates.map((x) => x.state).sort()).toEqual(["asked", "building", "dismissed", "new"]);
  expect(c("git status")).toMatchObject({ intent: "git status > git diff --stat > git log -<n>", state: "asked", tickets: 3, runs: 3, dependent: false, found_by: ["window"], name: "git-state", why: null, when: null, request: { id: 1, name: "git-state", delivered_at: null } });
  expect(c("git status").out_kb).toBeGreaterThan(0);
  expect(c("git status").example).toEqual({ ticket: 3, role: "spec", commands: ["git status", "git diff --stat", "git log -3"] });
  expect(c("bun install")).toMatchObject({ state: "building", request: { id: 3, name: "verify" } });
  expect(c("Glob")).toMatchObject({ state: "new", dependent: true, request: null, example: { commands: ["Glob: src/**", "Grep: export", "Read: /a.ts"] } });
  expect(c("Read")).toMatchObject({ state: "dismissed", why: "Not a script's job.", when: "2026-12-05T00:00:00Z" });
  expect(page.totals.candidates).toBe(2); // the dependent and the dismissed aren't waiting on anyone
  // a script that now replaces a candidate's run takes it off the list
  put(join(process.env.FACTORY_HOME!, "scripts"), "git-state", "Bash: git status > Bash: git diff > Bash: git log");
  expect(scriptsPage(db, { now: NOW }).candidates.some((x) => x.intent.startsWith("git status"))).toBe(false);
});

test("source is capped at 20 KB, with the bytes cut counted", () => {
  const { db, home } = fixture();
  put(join(home, "scripts"), "big", "Bash: a > Bash: b", `# ${"x".repeat(SOURCE_CAP + 500)}\n`);
  const big = scriptsPage(db, { now: NOW }).scripts.find((s) => s.name === "big")!;
  expect(Buffer.byteLength(big.source)).toBe(SOURCE_CAP);
  expect(big.source_cut).toBeGreaterThan(400);
});

test("the validator names what is wrong", () => {
  const { db } = fixture();
  const page = scriptsPage(db, { now: NOW });
  expect(validateScriptsPage(null)).toHaveLength(1);
  expect(validateScriptsPage({ ...page, candidates: [{ ...page.candidates[0], state: "lost" }] })[0]).toContain("candidates[0]");
  expect(validateScriptsPage({ ...page, scripts: [{ ...page.scripts[0], brief: ["one"] }] })[0]).toContain("scripts[0].brief");
});

function factory() {
  process.env.FACTORY_HOME = mkdtempSync(join(tmpdir(), "page-cli-"));
  put(join(process.env.FACTORY_HOME, "scripts"), "ctx", "Bash: gh issue > Bash: git log");
  put(join(process.env.FACTORY_HOME, "scripts", ".archive"), "old", "Bash: ls > Bash: pwd");
  const repo = mkdtempSync(join(tmpdir(), "page-repo-"));
  main(["init", "--repo", "acme/api", "--path", repo, "--name", "pg"], () => {});
  return { repo, p: paths("pg") };
}
const run = (...argv: string[]) => { const out: string[] = []; main([...argv, "--name", "pg"], (s) => out.push(s)); return out.join("\n"); };

test("factory script page --json prints the page with the budget; the daemon's scripts.json is the same object", () => {
  const { p, repo } = factory();
  const doc = JSON.parse(run("script", "page", "--json"));
  expect(validateScriptsPage(doc)).toEqual([]);
  expect(doc.scripts.map((s: { name: string }) => s.name).sort()).toEqual(["ctx", "old"]);
  expect(doc.budget).toHaveProperty("resets_at");
  const db = open(p.db);
  writeScriptsPage(db, p.scripts, repo);
  db.close();
  expect(existsSync(p.scripts)).toBe(true);
  expect(JSON.parse(readFileSync(p.scripts, "utf8")).scripts.map((s: { name: string }) => s.name).sort()).toEqual(["ctx", "old"]);
});

test("factory script live: goes live and records a promote by the person; refuses archived and missing", () => {
  const { p } = factory();
  expect(run("script", "live", "ctx")).toContain("ctx [global] is live");
  const db = open(p.db);
  expect(db.query("SELECT state FROM script_state WHERE script = 'ctx'").get()).toEqual({ state: "live" });
  expect(db.query("SELECT verdict, why, ask FROM script_decisions WHERE script = 'ctx'").all()).toEqual([{ verdict: "promote", why: "by the person", ask: null }]);
  db.close();
  expect(run("script", "live", "ctx")).toContain("already live");
  const db2 = open(p.db);
  expect((db2.query("SELECT COUNT(*) AS n FROM script_decisions").get() as { n: number }).n).toBe(1);
  db2.close();
  expect(() => run("script", "live", "old")).toThrow(/archived/);
  expect(() => run("script", "live", "nope")).toThrow(/no script/);
});

test("the page carries each script's scripter cost, its params and output, and the scripter's jobs", () => {
  const { db, home } = fixture();
  writeFileSync(join(home, "scripts", "fn"), "#!/usr/bin/env bash\n# factory-script\n# name: fn\n# description: a function\n# effects: read\n# params: ticket: the ticket number; repo: owner/name\n# output: one line\necho hi\n");
  chmodSync(join(home, "scripts", "fn"), 0o755);
  const job = (kind: string, name: string, status: string, ti: number, to: number, usd: number | null, runs: number, at: string, result: string | null) => {
    const id = Number(db.query("INSERT INTO script_jobs (kind, name, scope, spec, status, tokens_in, tokens_out, usd, runs, created_at, done_at, result) VALUES (?, ?, 'global', '{}', ?, ?, ?, ?, ?, ?, ?, ?)").run(kind, name, status, ti, to, usd, runs, at, status === "done" || status === "failed" ? at : null, result).lastInsertRowid);
    if (runs) db.query("INSERT INTO script_job_runs (job, at, model, tokens_in, tokens_out, usd, outcome) VALUES (?, ?, 'm', ?, ?, ?, 'ok')").run(id, at, ti, to, usd);
  };
  job("build", "fn", "done", 40000, 8000, 0.5, 1, "2026-12-01T00:00:00Z", "wrote fn");
  job("fix", "fn", "done", 10000, 2000, 0.1, 1, "2026-12-03T00:00:00Z", "fixed fn");
  job("build", "other", "held", 0, 0, null, 0, "2026-12-05T00:00:00Z", "budget.scripts is spent for today");
  job("build", "old-one", "done", 99999, 1, null, 1, "2026-09-01T00:00:00Z", "old");
  const page = scriptsPage(db, { now: NOW });
  expect(validateScriptsPage(page)).toEqual([]);
  const fn = page.scripts.find((s) => s.name === "fn")!;
  expect(fn.cost).toEqual({ build: { input: 40000, output: 8000, usd: 0.5, runs: 1 }, fix: { input: 10000, output: 2000, usd: 0.1, runs: 1 }, total_tokens: 60000 });
  expect(fn.params).toEqual([{ name: "ticket", meaning: "the ticket number" }, { name: "repo", meaning: "owner/name" }]);
  expect(fn.output).toBe("one line");
  const lint = page.scripts.find((s) => s.name === "lint")!;
  expect(lint.cost).toEqual({ build: { input: 0, output: 0, usd: null, runs: 0 }, fix: { input: 0, output: 0, usd: null, runs: 0 }, total_tokens: 0 });
  expect([lint.params, lint.output]).toEqual([null, null]);
  expect(page.jobs.map((j) => [j.name, j.status])).toEqual([["other", "held"], ["old-one", "done"], ["fn", "done"], ["fn", "done"]]);
  expect(page.totals.build_tokens_30d).toBe(48000); // build runs in the last 30 days only
});
