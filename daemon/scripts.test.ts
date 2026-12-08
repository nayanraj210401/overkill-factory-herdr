import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveScript, briefScripts, findScript, listScripts, parseHeader, runScript, scriptChecks, scriptsConfig, restoreScript, trialScript, needsApproval, setAutoCreate, withAutoCreate } from "./scripts.ts";
import { main, paths } from "./cli.ts";
import { open } from "./db.ts";
import { validateAccount, validateFile, scriptsDeprecations } from "./validate.ts";
import { withHandoffHook } from "./handoff-hook.ts";

const before = process.env.FACTORY_HOME;
afterEach(() => { if (before === undefined) delete process.env.FACTORY_HOME; else process.env.FACTORY_HOME = before; });

const home = () => (process.env.FACTORY_HOME = mkdtempSync(join(tmpdir(), "scripts-home-")));
const repo = () => mkdtempSync(join(tmpdir(), "scripts-repo-"));
const text = (name: string, o: { effects?: string; body?: string; drop?: string } = {}) => [
  "#!/usr/bin/env bash", "# factory-script",
  ...[`# name: ${name}`, "# description: Shows things.", "# usage: x <n>", "# replaces: Bash: gh issue > Bash: git log", `# effects: ${o.effects ?? "read"}`, "# roles: spec, plan", "# origin: learner request #1"].filter((l) => !o.drop || !l.startsWith(`# ${o.drop}:`)),
  "set -e", o.body ?? "echo hi", ""].join("\n");
const put = (dir: string, name: string, content: string, mode = 0o755) => {
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(join(dir, "scripts", name), content);
  chmodSync(join(dir, "scripts", name), mode);
};
const errorsOf = (dir: string, path: string) => scriptChecks(dir).find((r) => r.path.endsWith(path))!.errors;

test("the header: keys, replaces split on ' > ', roles on commas", () => {
  const { header, errors } = parseHeader(text("a"));
  expect(errors).toEqual([]);
  expect(header).toMatchObject({ name: "a", effects: "read", origin: "learner request #1", replaces: ["Bash: gh issue", "Bash: git log"], roles: ["spec", "plan"] });
});

test("lookup: the repo's script wins over the account's; archived ones show only with all", () => {
  const h = home();
  const r = repo();
  put(h, "both", text("both").replace("Shows things.", "Global."));
  put(join(r, ".factory"), "both", text("both").replace("Shows things.", "Repo."));
  put(h, "only-global", text("only-global"));
  mkdirSync(join(r, ".factory/scripts/old"), { recursive: true });
  mkdirSync(join(h, "scripts/.archive"), { recursive: true });
  writeFileSync(join(h, "scripts/.archive/gone"), text("gone"));
  chmodSync(join(h, "scripts/.archive/gone"), 0o755);
  // A folder script: scripts/<name>/run, with helpers beside it.
  mkdirSync(join(r, ".factory/scripts/folder"), { recursive: true });
  writeFileSync(join(r, ".factory/scripts/folder/run"), text("folder"));
  chmodSync(join(r, ".factory/scripts/folder/run"), 0o755);

  const live = listScripts({ repo: r });
  expect(live.map((s) => [s.name, s.scope])).toEqual([["both", "repo"], ["folder", "repo"], ["only-global", "global"]]);
  expect(live[0].description).toBe("Repo.");
  expect(live[1].path.endsWith("folder/run")).toBe(true);
  expect(listScripts({ repo: r, all: true }).find((s) => s.name === "gone")).toMatchObject({ archived: true, scope: "global" });
  expect(findScript("gone", { repo: r })?.archived).toBe(true);
  expect(findScript("../x", { repo: r })).toBeNull();
});

test("validate: a bad header, a name mismatch, a non-executable file and a push in a read script", () => {
  const h = home();
  put(h, "good", text("good"));
  put(h, "nohdr", "#!/bin/sh\necho hi\n");
  put(h, "nokeys", text("nokeys", { drop: "usage" }));
  put(h, "named", text("other"));
  put(h, "badfx", text("badfx", { effects: "maybe" }));
  put(h, "plain", text("plain"), 0o644);
  put(h, "pushy", text("pushy", { body: "git push origin main" }));
  put(h, "wipe", text("wipe", { body: "rm -rf /" }));
  put(h, "writer", text("writer", { effects: "write", body: "git push origin feature" }));
  expect(errorsOf(h, "scripts/good")).toEqual([]);
  expect(errorsOf(h, "scripts/nohdr")[0]).toContain("factory-script");
  expect(errorsOf(h, "scripts/nokeys")).toEqual(["header: missing `usage`"]);
  expect(errorsOf(h, "scripts/named")).toEqual(['header: name "other" must match the file name "named"']);
  expect(errorsOf(h, "scripts/badfx")).toEqual(['header: effects must be read or write, not "maybe"']);
  expect(errorsOf(h, "scripts/plain")).toEqual(["file: not executable (chmod +x)"]);
  expect(errorsOf(h, "scripts/pushy")[0]).toContain("effects is read but the script does this");
  expect(errorsOf(h, "scripts/wipe")[0]).toContain("rm");
  expect(errorsOf(h, "scripts/writer")).toEqual([]);
});

test("factory script list and show, and factory validate, use the lead repo over the account", () => {
  const h = home();
  const r = repo();
  put(h, "both", text("both").replace("Shows things.", "Global."));
  put(join(r, ".factory"), "both", text("both").replace("Shows things.", "Repo."));
  put(join(r, ".factory"), "pushy", text("pushy", { body: "git push" }));
  main(["init", "--repo", "acme/api", "--path", r, "--name", "sc"], () => {});
  const out: string[] = [];
  const log = (s: string) => out.push(s);
  main(["script", "list", "--json", "--name", "sc"], log);
  const list = JSON.parse(out[0]);
  expect(list.map((s: any) => [s.name, s.scope])).toEqual([["both", "repo"], ["pushy", "repo"]]);
  out.length = 0;
  main(["script", "show", "both", "--name", "sc"], log);
  expect(out.join("\n")).toContain("description: Repo.");
  expect(() => main(["script", "show", "nope", "--name", "sc"], log)).toThrow('no script "nope"');
  const cwd = process.cwd();
  try {
    process.chdir(r);
    out.length = 0;
    expect(() => main(["validate", "--name", "sc"], log)).toThrow("have problems");
    expect(out.join("\n")).toMatch(/✗ .*scripts\/pushy\n\s+line \d+: effects is read/);
    expect(out.join("\n")).toMatch(/✓ .*scripts\/both/);
  } finally { process.chdir(cwd); }
});

test("factory script candidate dismiss and restore move a pool candidate and keep the person's why", () => {
  home();
  const r = repo();
  main(["init", "--repo", "acme/api", "--path", r, "--name", "sc"], () => {});
  const db = open(paths("sc").db);
  const id = Number(db.query("INSERT INTO script_candidates (intent, params, output, span, evidence, estimate, found_by, state, first_seen_at, updated_at) VALUES ('Read: <path>', '[]', '', 'calls', '[]', '{}', '[\"repeat\"]', 'new', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')").run().lastInsertRowid);
  const state = () => (db.query("SELECT state FROM script_candidates WHERE id = ?").get(id) as { state: string }).state;
  const why = () => db.query("SELECT value FROM meta WHERE key = ?").get(`learner:decision:candidate:${id}`) as { value: string } | null;
  const out: string[] = [];
  main(["script", "candidate", "dismiss", String(id), "Not", "worth", "a script", "--name", "sc"], (s) => out.push(s));
  expect(state()).toBe("dismissed");
  expect(JSON.parse(why()!.value).why).toBe("Not worth a script");
  expect(out[0]).toContain("dismissed");
  main(["script", "candidate", "restore", String(id), "--name", "sc"], (s) => out.push(s));
  expect(state()).toBe("new");
  expect(why()).toBeNull();
  expect(() => main(["script", "candidate", "dismiss", "999", "--name", "sc"], () => {})).toThrow("no candidate #999");
  expect(() => main(["script", "candidate", "dismiss", "--name", "sc"], () => {})).toThrow("usage");
  db.close();
});

// factory script <name>: runs, records, caps (slice 2).
function runnable(body: string, name = "go") {
  const h = home();
  const r = repo();
  put(join(r, ".factory"), name, text(name, { body }));
  main(["init", "--repo", "acme/api", "--path", r, "--name", "sc"], () => {});
  const db = open(paths("sc").db);
  db.query("INSERT INTO tickets (id, title, updated_at) VALUES (7, 't', '2026-12-01T00:00:00Z')").run();
  const session = Number(db.query("INSERT INTO sessions (ticket, stage, agent, argv, started_at) VALUES (7, 'build', 'builder', '[]', '2026-12-01T00:00:00Z')").run().lastInsertRowid);
  return { h, r, db, session };
}
const inSession = (env: Record<string, string>, fn: () => void) => {
  const keep = { ...process.env };
  Object.assign(process.env, { FACTORY_TICKET: "7", FACTORY_REPO: "acme/api", FACTORY_NAME: "sc", ...env });
  try { fn(); } finally { for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k]; Object.assign(process.env, keep); process.exitCode = 0; }
};

test("a run prints the output, passes the args and env through, and writes its row with ticket and session", () => {
  const { r, db, session } = runnable('echo "args=$* ticket=$FACTORY_TICKET repo=$FACTORY_REPO cwd=$PWD"; test -d "$T" && echo T-ok; echo "$T" > "$PWD/.t"');
  const out: string[] = [];
  inSession({ FACTORY_AGENT: "builder" }, () => {
    const cwd = process.cwd();
    process.chdir(r);
    try { main(["script", "go", "--repo", "x/y", "two"], (s) => out.push(s)); } finally { process.chdir(cwd); }
  });
  expect(out.join("\n")).toContain("args=--repo x/y two ticket=7 repo=acme/api");
  expect(out.join("\n")).toContain("T-ok");
  expect(existsSync(readFileSync(join(r, ".t"), "utf8").trim())).toBe(false); // T is removed afterwards
  const row = db.query("SELECT * FROM script_runs").get() as any;
  expect(row).toMatchObject({ script: "go", scope: "repo", ticket: 7, session, agent: "builder", exit: 0, args: JSON.stringify(["--repo", "x/y", "two"]) });
  expect(row.output_bytes).toBeGreaterThan(10);
  const listed: string[] = [];
  main(["script", "runs", "go", "--json", "--name", "sc"], (s) => listed.push(s));
  expect(JSON.parse(listed[0])).toMatchObject([{ script: "go", ticket: 7, session, args: ["--repo", "x/y", "two"] }]);
});

test("the exit code passes through and is recorded; stderr is not part of the output", () => {
  const { db } = runnable('echo out; echo err >&2; exit 3');
  const out: string[] = [];
  inSession({}, () => {
    main(["script", "run", "go"], (s) => out.push(s));
    expect(process.exitCode).toBe(3);
  });
  expect(out).toEqual(["out"]);
  expect((db.query("SELECT exit FROM script_runs").get() as any).exit).toBe(3);
});

test("output beyond scripts.max_output_kb is cut and the cut is said", () => {
  const { r, db } = runnable('head -c 5000 /dev/zero | tr "\\0" x; echo');
  writeFileSync(join(r, ".factory/factory.yaml"), "name: sc\nrepos: [acme/api]\nscripts: { max_output_kb: 1 }\n");
  const out: string[] = [];
  inSession({}, () => main(["script", "go"], (s) => out.push(s)));
  expect(out[0]).toContain("[factory script: output cut at 1 KB; 3977 more bytes not shown]");
  expect(out[0].split("\n")[0].length).toBe(1024);
  expect((db.query("SELECT output_bytes FROM script_runs").get() as any).output_bytes).toBe(5001);
});

test("an archived script does not run, and a run outside a session has no ticket or session", () => {
  const { h, r, db } = runnable("echo hi");
  mkdirSync(join(h, "scripts/.archive"), { recursive: true });
  writeFileSync(join(h, "scripts/.archive/old"), text("old"));
  chmodSync(join(h, "scripts/.archive/old"), 0o755);
  expect(() => runScript(db, { name: "old", args: [], repo: r, cwd: r, maxKb: 16, env: {} })).toThrow('no script "old"');
  expect(db.query("SELECT COUNT(*) AS n FROM script_runs").get()).toEqual({ n: 0 });
  runScript(db, { name: "go", args: [], repo: r, cwd: r, maxKb: 16, env: {} });
  expect(db.query("SELECT ticket, session, agent FROM script_runs").get()).toEqual({ ticket: null, session: null, agent: null });
});

test("scripts config: defaults, factory.yaml over the account, and bad values are refused", () => {
  expect(scriptsConfig()).toMatchObject({ enabled: true, nudge: true, max_output_kb: 16, brief_max: 5, min_tickets: 2, trial_tickets: 10, min_adoption: 0.5, max_error_rate: 0.05, archive_unused_after: 20, auto_create: "read" });
  expect(scriptsConfig({ scripts: { max_output_kb: 4 } }, { scripts: { enabled: false, max_output_kb: 8 } })).toMatchObject({ enabled: false, nudge: true, max_output_kb: 4, brief_max: 5 });
  expect(scriptsConfig({ scripts: { brief_max: 2 } }, { scripts: { brief_max: 9 } }).brief_max).toBe(2);
  expect(validateFile("factory.yaml", "name: x\nscripts: { brief_max: -1 }\n").join()).toContain("scripts.brief_max");
  expect(validateFile("factory.yaml", "name: x\nscripts: { brief_max: 1.5 }\n").join()).toContain("scripts.brief_max");
  expect(validateFile("factory.yaml", "name: x\nscripts: { brief_max: 0 }\n")).toEqual([]);
  expect(validateFile("factory.yaml", "name: x\nscripts: { enabled: yes-please }\n")).not.toEqual([]);
  expect(validateFile("factory.yaml", "name: x\nscripts: { max_output_kb: 0 }\n").join()).toContain("scripts.max_output_kb");
  expect(validateFile("factory.yaml", "name: x\nscripts: { enabled: false, max_output_kb: 32 }\n")).toEqual([]);
  expect(validateAccount("scripts: { max_output_kb: 8 }\n")).toEqual([]);
  expect(validateAccount("scripts: { bogus: 1 }\n")).not.toEqual([]);
});

test("session settings let a worker run factory script without a prompt", () => {
  const dir = mkdtempSync(join(tmpdir(), "scripts-settings-"));
  const argv = withHandoffHook(["claude"], dir, 7, null, []);
  const settings = JSON.parse(readFileSync(argv[argv.indexOf("--settings") + 1], "utf8"));
  expect(settings.permissions.allow).toContain("Bash(factory script:*)");
});

// The brief's scripts section.
const named = (name: string, o: { roles?: string; desc?: string } = {}) => text(name).replace("# roles: spec, plan", o.roles === undefined ? "# roles: spec, plan" : `# roles: ${o.roles}`).replace("Shows things.", o.desc ?? "Shows things.").replace("x <n>", `${name} <n>`);
const state = (db: ReturnType<typeof open>, script: string, scope: string, st: string) => db.query("INSERT INTO script_state (script, scope, state, updated_at) VALUES (?, ?, ?, ?)").run(script, scope, st, "2026-01-01T00:00:00Z");
const ran = (db: ReturnType<typeof open>, script: string, scope: string, at: string, n = 1) => { for (let i = 0; i < n; i++) db.query("INSERT INTO script_runs (script, scope, at, ms, exit, output_bytes, args) VALUES (?, ?, ?, 1, 0, 1, '[]')").run(script, scope, at); };
const NOW = "2026-06-30T00:00:00Z";

test("brief scripts: three lines each, a role's scripts only, no roles means every role", () => {
  const h = home();
  const db = open(":memory:");
  put(h, "for-spec", named("for-spec", { desc: "Spec help." }));
  put(h, "for-build", named("for-build", { roles: "build" }));
  put(h, "for-all", named("for-all", { roles: "" }));
  expect(briefScripts(db, { repos: [], role: "spec", max: 5, now: NOW })).toBe(
    "- factory script for-all <n>\n  Shows things.\n  Use instead of: Bash: gh issue, Bash: git log\n"
    + "- factory script for-spec <n>\n  Spec help.\n  Use instead of: Bash: gh issue, Bash: git log");
  expect(briefScripts(db, { repos: [], role: "build", max: 5, now: NOW })).toContain("for-build");
  expect(briefScripts(db, { repos: [], role: "build", max: 5, now: NOW })).not.toContain("for-spec");
  expect(briefScripts(db, { repos: [], role: undefined, max: 5, now: NOW })).not.toContain("for-spec");
});

test("brief scripts: the repo wins over the account by name; archived ones are left out", () => {
  const h = home();
  const r = repo();
  const db = open(":memory:");
  put(h, "both", named("both", { desc: "Global." }));
  put(join(r, ".factory"), "both", named("both", { desc: "Repo." }));
  put(h, "gone", named("gone"));
  state(db, "gone", "global", "archived");
  const out = briefScripts(db, { repos: [r], role: "spec", max: 5, now: NOW });
  expect(out).toContain("Repo.");
  expect(out).not.toContain("Global.");
  expect(out).not.toContain("gone");
});

test("brief scripts: live before trial, then runs in the last 30 days, then name; the cap says More", () => {
  const h = home();
  const db = open(":memory:");
  for (const n of ["a-trial", "b-busy", "c-live", "d-old"]) put(h, n, named(n));
  state(db, "c-live", "global", "live");
  ran(db, "b-busy", "global", "2026-06-20T00:00:00Z", 3);
  ran(db, "a-trial", "global", "2026-06-20T00:00:00Z", 1);
  ran(db, "d-old", "global", "2026-01-01T00:00:00Z", 9); // outside the window
  const names = (max: number) => briefScripts(db, { repos: [], role: "spec", max, now: NOW }).split("\n").filter((l) => l.startsWith("- ")).map((l) => l.split(" ")[3]);
  expect(names(9)).toEqual(["c-live", "b-busy", "a-trial", "d-old"]);
  expect(briefScripts(db, { repos: [], role: "spec", max: 9, now: NOW })).not.toContain("More:");
  const cut = briefScripts(db, { repos: [], role: "spec", max: 2, now: NOW });
  expect(names(2)).toEqual(["c-live", "b-busy"]);
  expect(cut.endsWith("\nMore: factory script list")).toBe(true);
});

test("brief scripts: off, a zero cap or no scripts give nothing", () => {
  const h = home();
  const db = open(":memory:");
  expect(briefScripts(db, { repos: [], role: "spec", max: 5, now: NOW })).toBe("");
  put(h, "x", named("x"));
  expect(briefScripts(db, { repos: [], role: "spec", max: 5, enabled: false, now: NOW })).toBe("");
  expect(briefScripts(db, { repos: [], role: "spec", max: 0, now: NOW })).toBe("");
  expect(briefScripts(db, { repos: [], role: "spec", max: 5, now: NOW })).not.toBe("");
});

const stateRow = (db: ReturnType<typeof open>, name: string, scope = "global") => db.query("SELECT state, trial_at, request FROM script_state WHERE script = ? AND scope = ?").get(name, scope) as { state: string; trial_at: string | null; request: string | null } | null;
const newDb = () => open(join(mkdtempSync(join(tmpdir(), "scripts-db-")), "f.db"));

test("trial: writes the state with trial_at and the request, and updates it on a second run", () => {
  const h = home();
  const db = newDb();
  put(h, "a", text("a"));
  expect(trialScript(db, { name: "a", request: "7", needsApproval: true, now: "2026-01-01T00:00:00Z" })).toContain("on trial");
  expect(stateRow(db, "a")).toEqual({ state: "trial", trial_at: "2026-01-01T00:00:00Z", request: "7" });
  trialScript(db, { name: "a", request: "9", needsApproval: true, now: "2026-02-01T00:00:00Z" });
  expect(stateRow(db, "a")).toEqual({ state: "trial", trial_at: "2026-02-01T00:00:00Z", request: "9" });
});

test("trial refuses an invalid, a missing and an archived script", () => {
  const h = home();
  const db = newDb();
  put(h, "bad", text("bad", { drop: "usage" }));
  put(h, "old", text("old"));
  archiveScript(db, { name: "old" });
  expect(() => trialScript(db, { name: "bad", needsApproval: true })).toThrow("missing `usage`");
  expect(() => trialScript(db, { name: "old", needsApproval: true })).toThrow("no live script");
  expect(() => trialScript(db, { name: "nope", autoCreate: "read" })).toThrow("no live script");
  expect(stateRow(db, "bad")).toBeNull();
  expect(stateRow(db, "old")?.state).toBe("archived");
});

test("trial: scripts.auto_create decides which scripts need --approved", () => {
  const h = home();
  const db = newDb();
  put(h, "w", text("w", { effects: "write", body: "echo hi" }));
  put(h, "r", text("r", { body: "echo hi" }));
  expect(() => trialScript(db, { name: "w", autoCreate: "read" })).toThrow("--approved");
  expect(stateRow(db, "w")).toBeNull();
  trialScript(db, { name: "w", autoCreate: "read", approved: true });
  expect(stateRow(db, "w")?.state).toBe("trial");
  trialScript(db, { name: "r", autoCreate: "read" }); // read: a read script is free
  expect(stateRow(db, "r")?.state).toBe("trial");
  trialScript(db, { name: "w", autoCreate: "all" });
  const o = home();
  put(o, "r2", text("r2", { body: "echo hi" }));
  expect(() => trialScript(db, { name: "r2", autoCreate: "off" })).toThrow("--approved");
  expect(stateRow(db, "r2")).toBeNull();
  trialScript(db, { name: "r2", autoCreate: "off", approved: true });
  expect(stateRow(db, "r2")?.state).toBe("trial");
});

test("needsApproval and the deprecated write_needs_approval fallback", () => {
  expect(["off", "read", "all"].map((m) => [needsApproval(m as any, "read"), needsApproval(m as any, "write")])).toEqual([[true, true], [false, true], [false, false]]);
  expect(scriptsConfig().auto_create).toBe("read");
  expect(scriptsConfig({ scripts: { write_needs_approval: false } }).auto_create).toBe("all");
  expect(scriptsConfig({ scripts: { write_needs_approval: true } }).auto_create).toBe("read");
  expect(scriptsConfig({ scripts: { write_needs_approval: false, auto_create: "off" } }).auto_create).toBe("off");
  expect(scriptsConfig({ scripts: { auto_create: "bogus" as any } }).auto_create).toBe("read");
  expect(scriptsConfig({ scripts: { auto_create: "all" } }, { scripts: { auto_create: "off" } }).auto_create).toBe("all");
});

test("validate: auto_create is an enum, write_needs_approval is deprecated with a note", () => {
  expect(validateFile("factory.yaml", "name: x\nscripts: { auto_create: all }\n")).toEqual([]);
  expect(validateFile("factory.yaml", "name: x\nscripts: { auto_create: sometimes }\n").join()).toContain("scripts.auto_create");
  expect(validateAccount("scripts: { auto_create: off }\n")).toEqual([]);
  expect(validateAccount("scripts: { auto_create: 3 }\n")).not.toEqual([]);
  expect(validateFile("factory.yaml", "name: x\nscripts: { write_needs_approval: false }\n")).toEqual([]);
  expect(scriptsDeprecations({ scripts: { write_needs_approval: false } })[0]).toContain("deprecated");
  expect(scriptsDeprecations({ scripts: { auto_create: "all" } })).toEqual([]);
});

test("withAutoCreate / setAutoCreate edit factory.yaml in place and keep comments", () => {
  expect(withAutoCreate("name: x\n", "all")).toBe("name: x\nscripts:\n  auto_create: all\n");
  expect(withAutoCreate("scripts: { nudge: true }  # c\n", "off")).toBe("scripts: { auto_create: off, nudge: true } # c\n");
  expect(withAutoCreate("scripts:\n  nudge: true\n  auto_create: read # keep\nname: x\n", "all")).toBe("scripts:\n  nudge: true\n  auto_create: all # keep\nname: x\n");
  expect(withAutoCreate("scripts:\n  nudge: true\nname: x\n", "off")).toBe("scripts:\n  auto_create: off\n  nudge: true\nname: x\n");
  const r = repo();
  mkdirSync(join(r, ".factory"), { recursive: true });
  writeFileSync(join(r, ".factory/factory.yaml"), "name: x # mine\n");
  expect(setAutoCreate(r, "all")).toMatchObject({ value: "all", changed: true });
  expect(setAutoCreate(r, "all").changed).toBe(false);
  expect(readFileSync(join(r, ".factory/factory.yaml"), "utf8")).toBe("name: x # mine\nscripts:\n  auto_create: all\n");
  expect(() => setAutoCreate(r, "maybe")).toThrow("expected off, read, all");
});

test("archive moves a file or a folder into .archive/ and is a no-op the second time; restore moves it back on trial", () => {
  const h = home();
  const r = repo();
  const db = newDb();
  put(h, "f", text("f"));
  mkdirSync(join(r, ".factory/scripts/d"), { recursive: true });
  writeFileSync(join(r, ".factory/scripts/d/run"), text("d"));
  chmodSync(join(r, ".factory/scripts/d/run"), 0o755);
  writeFileSync(join(r, ".factory/scripts/d/helper.sh"), "x");
  expect(archiveScript(db, { name: "f", repo: r })).toContain("archived");
  expect(existsSync(join(h, "scripts/f"))).toBe(false);
  expect(existsSync(join(h, "scripts/.archive/f"))).toBe(true);
  expect(stateRow(db, "f")?.state).toBe("archived");
  expect(archiveScript(db, { name: "f", repo: r })).toContain("already archived");
  archiveScript(db, { name: "d", repo: r });
  expect(existsSync(join(r, ".factory/scripts/.archive/d/helper.sh"))).toBe(true);
  expect(stateRow(db, "d", "repo")?.state).toBe("archived");
  expect(listScripts({ repo: r }).map((x) => x.name)).toEqual([]);
  restoreScript(db, { name: "d", repo: r, now: "2026-03-01T00:00:00Z" });
  expect(existsSync(join(r, ".factory/scripts/d/run"))).toBe(true);
  expect(stateRow(db, "d", "repo")).toEqual({ state: "trial", trial_at: "2026-03-01T00:00:00Z", request: null });
  expect(() => restoreScript(db, { name: "d", repo: r })).toThrow("not archived");
  expect(() => archiveScript(db, { name: "zz" })).toThrow('no script "zz"');
});

test("factory script trial | archive | restore work through the command", () => {
  const h = home();
  const r = repo();
  put(join(r, ".factory"), "c", text("c"));
  main(["init", "--repo", "acme/api", "--path", r, "--name", "sc3"], () => {});
  const out: string[] = [];
  const log = (s: string) => out.push(s);
  main(["script", "trial", "c", "--request", "4", "--name", "sc3"], log);
  expect(out[0]).toContain("answering request 4");
  main(["script", "archive", "c", "--name", "sc3"], log);
  expect(existsSync(join(r, ".factory/scripts/.archive/c"))).toBe(true);
  main(["script", "restore", "c", "--name", "sc3"], log);
  expect(existsSync(join(r, ".factory/scripts/c"))).toBe(true);
  const db = open(paths("sc3").db);
  try { expect(stateRow(db, "c", "repo")?.state).toBe("trial"); } finally { db.close(); }
  expect(h).toBeTruthy();
});
