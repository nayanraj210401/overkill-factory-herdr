import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findScript, listScripts, parseHeader, runScript, scriptChecks, scriptsConfig } from "./scripts.ts";
import { main, paths } from "./cli.ts";
import { open } from "./db.ts";
import { validateAccount, validateFile } from "./validate.ts";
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
  expect(scriptsConfig()).toEqual({ enabled: true, max_output_kb: 16 });
  expect(scriptsConfig({ scripts: { max_output_kb: 4 } }, { scripts: { enabled: false, max_output_kb: 8 } })).toEqual({ enabled: false, max_output_kb: 4 });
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
