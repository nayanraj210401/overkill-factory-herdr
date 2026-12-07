import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SHIPPED_SKILLS, installSkills, pickerSkills, skillDescription, resolveSkill, sessionPlugin, skillDir, skillFileErrors, skillsLine, withAccess } from "./skills.ts";
import { validateDir, validateFile } from "./validate.ts";
import { main } from "./cli.ts";
import { open, setRepo } from "./db.ts";
import { sh, startTicket, type Run } from "./runner.ts";
import { overwatch } from "./overwatch.ts";

const before = process.env.FACTORY_HOME;
const beforeHome = process.env.HOME;
afterEach(() => {
  if (before === undefined) delete process.env.FACTORY_HOME; else process.env.FACTORY_HOME = before;
  if (beforeHome === undefined) delete process.env.HOME; else process.env.HOME = beforeHome;
});

const FIXTURE = join(import.meta.dir, "../fixtures/acme-api/.factory");
const home = () => (process.env.FACTORY_HOME = mkdtempSync(join(tmpdir(), "skills-home-")));
const repo = () => {
  const r = mkdtempSync(join(tmpdir(), "skills-repo-"));
  cpSync(FIXTURE, join(r, ".factory"), { recursive: true });
  return r;
};
const skill = (dir: string, name: string, body = `Do ${name}.`) => {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: Use for ${name}.\n---\n${body}\n`);
};
const agentText = (extra: string) => `---\nrole: spec\n${extra}---\nWrite the spec.\n`;
const errorsOf = (dir: string, path: string) => validateDir(dir).find((r) => r.path === path)!.errors;

test("validate: skills and tools are lists of text", () => {
  expect(validateFile("agents/x.md", agentText("skills: tour\n"))).toEqual(["skills: expected a list of text, got string"]);
  expect(validateFile("agents/x.md", agentText("tools: [Read, 3]\n"))).toEqual(["tools: expected a list of text, got a list"]);
  expect(validateFile("agents/x.md", agentText("skills: [tour]\ntools: [Read, Bash]\n"))).toEqual([]);
});

test("validate: a listed skill is found in the repo's .factory/skills, else ~/.factory/skills; a missing one names both", () => {
  const h = home();
  const r = repo();
  writeFileSync(join(r, ".factory/agents/spec-writer.md"), agentText("skills: [mine, shared, ghost, ../up]\n"));
  skill(join(r, ".factory/skills"), "mine");
  skill(join(h, "skills"), "shared");
  expect(errorsOf(join(r, ".factory"), "agents/spec-writer.md")).toEqual([
    'skills: no skill "ghost": looked in .factory/skills/ghost/SKILL.md, then ~/.factory/skills/ghost/SKILL.md, then .claude/skills/ghost/SKILL.md, ~/.claude/skills/ghost/SKILL.md',
    'skills: "../up" is not a skill name (a folder name under skills/, or plugin:skill)',
  ]);
  // The repo's skill files are checked too, and a skill's other files are left alone.
  writeFileSync(join(r, ".factory/skills/mine/helper.sh"), "echo hi\n");
  writeFileSync(join(r, ".factory/skills/mine/SKILL.md"), "no header\n");
  expect(errorsOf(join(r, ".factory"), "skills/mine/SKILL.md")[0]).toContain("needs a YAML header");
  expect(errorsOf(join(r, ".factory"), "skills/mine/helper.sh")).toEqual([]);
  expect(skillFileErrors("---\nname: x\n---\nDo it.\n")).toEqual(["description: the skill needs one; it is how a session knows when to use it"]);
});

test("setup installs the shipped skills once each, never overwriting one, and adds one removed", () => {
  const h = home();
  const shipped = readdirSync(SHIPPED_SKILLS).filter((n) => existsSync(join(SHIPPED_SKILLS, n, "SKILL.md"))).sort();
  expect(shipped).toContain("commit-message");
  expect(installSkills()).toEqual(shipped);
  for (const n of shipped) expect(skillFileErrors(readFileSync(join(h, "skills", n, "SKILL.md"), "utf8"))).toEqual([]);
  // Yours: an edited shipped one (one file of it gone, too) and one of your own. Neither is touched.
  writeFileSync(join(h, "skills/commit-message/SKILL.md"), "MINE");
  skill(join(h, "skills"), "own");
  expect(installSkills()).toEqual([]);
  expect(readFileSync(join(h, "skills/commit-message/SKILL.md"), "utf8")).toBe("MINE");
  rmSync(join(h, "skills/commit-message"), { recursive: true });
  expect(installSkills()).toEqual(["commit-message"]);
  expect(existsSync(join(h, "skills/own/SKILL.md"))).toBe(true);
});

test("factory init installs the skills, and factory validate lists them and checks the factory agents' skills", () => {
  const h = home();
  const r = repo();
  const out: string[] = [];
  const cwd = process.cwd();
  main(["init", "--repo", "acme/api", "--path", r, "--name", "sk"], (s) => out.push(s));
  expect(out.join("\n")).toMatch(/the factory skills \(commit-message, [a-z-, ]+\)/);
  try {
    process.chdir(r);
    out.length = 0;
    main(["validate", "--name", "sk"], (s) => out.push(s));
    expect(out.join("\n")).toMatch(/✓ .*skills\/commit-message\/SKILL\.md/);
    // A factory agent's skills come from ~/.factory/skills/ only.
    writeFileSync(join(h, "agents/learner.md"), readFileSync(join(h, "agents/learner.md"), "utf8").replace(/\n---\n/, "\nskills: [commit-message, ghost]\n---\n"));
    out.length = 0;
    expect(() => main(["validate", "--name", "sk"], (s) => out.push(s))).toThrow("1 of");
    expect(out.join("\n")).toContain('learner.md\n    skills: no skill "ghost": looked in ~/.factory/skills/ghost/SKILL.md, then ~/.claude/skills/ghost/SKILL.md');
  } finally { process.chdir(cwd); }
});

test("a session's plugin holds exactly the listed skills, and is rewritten when the list changes", () => {
  const h = home();
  const r = repo();
  skill(join(h, "skills"), "a");
  skill(join(h, "skills"), "b", "Home b.");
  skill(join(r, ".factory/skills"), "b", "Repo b.");
  skill(join(h, "skills"), "unlisted");
  const at = join(mkdtempSync(join(tmpdir(), "skills-folder-")), ".skills", "builder");
  expect(sessionPlugin(at, ["a", "b"], [r])).toBe(at);
  expect(readdirSync(join(at, "skills")).sort()).toEqual(["a", "b"]);
  expect(readFileSync(join(at, "skills/b/SKILL.md"), "utf8")).toContain("Repo b."); // the repo's wins
  expect(JSON.parse(readFileSync(join(at, ".claude-plugin/plugin.json"), "utf8")).name).toBe("factory");
  sessionPlugin(at, ["a"], [r]);
  expect(readdirSync(join(at, "skills"))).toEqual(["a"]);
  expect(sessionPlugin(at, [], [r])).toBeNull();
  expect(existsSync(at)).toBe(false);
  expect(sessionPlugin(at, ["ghost"], [r])).toBeNull(); // a missing skill is skipped, not an error (problems.ts records it)
});

test("the claude flags: --plugin-dir for skills, --tools for tools (with Skill when it has skills), nothing when neither", () => {
  const argv = ["claude", "--model", "m", "the brief"];
  expect(withAccess(argv, {}, null)).toEqual(argv);
  expect(withAccess(argv, { tools: ["Read", "Bash"] }, null)).toEqual(["claude", "--tools=Read,Bash", "--model", "m", "the brief"]);
  expect(withAccess(argv, { skills: ["a"], tools: ["Read"] }, "/p")).toEqual(["claude", "--plugin-dir=/p", "--tools=Read,Skill", "--model", "m", "the brief"]);
  expect(withAccess(argv, { skills: ["a"] }, "/p")).toEqual(["claude", "--plugin-dir=/p", "--model", "m", "the brief"]);
  expect(withAccess(["codex", "x"], { tools: ["Read"] }, null)).toEqual(["codex", "x"]);
});

test("a listed shipped skill resolves from the examples before setup installed it", () => {
  process.env.FACTORY_HOME = mkdtempSync(join(tmpdir(), "skills-empty-"));
  expect(skillDir([], "commit-message")).toBe(join(SHIPPED_SKILLS, "commit-message"));
  expect(skillDir([], "ghost")).toBeNull();
  // The shipped examples all pass the SKILL.md check.
  for (const n of readdirSync(SHIPPED_SKILLS).filter((x) => existsSync(join(SHIPPED_SKILLS, x, "SKILL.md"))))
    expect([n, skillFileErrors(readFileSync(join(SHIPPED_SKILLS, n, "SKILL.md"), "utf8"))]).toEqual([n, []]);
});

const git = (dir: string) => {
  for (const c of [["init", "-q", "-b", "main"], ["config", "user.email", "t@t"], ["config", "user.name", "t"], ["commit", "-q", "--allow-empty", "-m", "init"]]) sh(["git", "-C", dir, ...c]);
};

function stageArgv(agent: string) {
  const r = repo();
  git(r);
  writeFileSync(join(r, ".factory/agents/spec-writer.md"), agent);
  const db = open(join(mkdtempSync(join(tmpdir(), "skills-db-")), "factory.db"));
  setRepo(db, { slug: "acme/api", path: r, lead: true });
  db.query("INSERT INTO tickets (id, title, blueprint, state, updated_at) VALUES (1, 'Skills', 'feature', 'queued', 'x')").run();
  db.query("INSERT INTO ticket_repos (ticket, repo, lead) VALUES (1, 'acme/api', 1)").run();
  const dir = mkdtempSync(join(tmpdir(), "skills-factory-"));
  const calls: string[][] = [];
  const run: Run = (argv, cwd) => (argv[0] === "hc" ? (calls.push(argv), { code: 0, out: '{"address":"t1"}' }) : sh(argv, cwd));
  startTicket(db, { dir, repo: r, id: 1, run, now: "2026-11-23T10:00:00Z" });
  return { r, dir, argv: calls.find((c) => c[1] === "run")! };
}

test("a stage session gets exactly its agent's skills and tools, from a folder outside the repo", () => {
  const h = home();
  skill(join(h, "skills"), "tour");
  skill(join(h, "skills"), "deslop");
  skill(join(h, "skills"), "unlisted");
  const { r, dir, argv } = stageArgv(agentText("skills: [tour, deslop]\ntools: [Read, Grep, Bash]\n"));
  const plugin = join(dir, "tickets/1/.skills/spec-writer");
  expect(argv).toContain(`--plugin-dir=${plugin}`);
  expect(argv).toContain("--tools=Read,Grep,Bash,Write,Skill");
  expect(readdirSync(join(plugin, "skills")).sort()).toEqual(["deslop", "tour"]);
  expect(argv.at(-1)).toContain("Your skills: factory:tour, factory:deslop.");
  // Nothing written into the repo checkout or the user's Claude folder.
  expect(sh(["git", "-C", r, "status", "--porcelain"]).out).not.toContain("skills");
  expect(existsSync(join(process.env.CLAUDE_CONFIG_DIR!, "skills"))).toBe(false);
});

test("an agent with neither skills nor tools runs as today: no plugin, no tool limit, no skills line", () => {
  const h = home();
  skill(join(h, "skills"), "tour");
  const { dir, argv } = stageArgv(agentText(""));
  expect(argv.some((a) => a.startsWith("--plugin-dir") || a.startsWith("--tools"))).toBe(false);
  expect(argv.at(-1)).not.toContain("Your skills");
  expect(existsSync(join(dir, "tickets/1/.skills"))).toBe(false);
});

test("Overwatch, a factory agent, gets the skills its file lists from ~/.factory/skills", () => {
  const h = home();
  skill(join(h, "skills"), "tour");
  mkdirSync(join(h, "agents"), { recursive: true });
  writeFileSync(join(h, "agents/overwatch.md"), `---\nrole: overwatch\nskills: [tour]\ntools: [Read]\n---\nTalk with the person.\n`);
  const calls: string[][] = [];
  const run: Run = (argv) => (calls.push(argv), argv[1] === "get" ? { code: 1, out: "" } : { code: 0, out: '{"address":"w1"}' });
  overwatch({ run, now: "2026-11-23T10:00:00Z", home: h, factories: [] });
  const argv = calls.find((c) => c[1] === "run")!;
  expect(argv).toContain(`--plugin-dir=${join(h, ".skills/overwatch")}`);
  expect(argv).toContain("--tools=Read,Skill");
  expect(readdirSync(join(h, ".skills/overwatch/skills"))).toEqual(["tour"]);
});

// Claude Code's own skills: <repo>/.claude/skills/<name>, ~/.claude/skills/<name>, or plugin:skill.
const native = () => {
  const h = home();
  const r = repo();
  const fakeHome = (process.env.HOME = mkdtempSync(join(tmpdir(), "skills-claude-home-"))); // never the real ~/.claude
  return { h, r, mine: join(r, ".claude/skills"), theirs: join(fakeHome, ".claude/skills") };
};

test("a listed name resolves factory first, else the repo's .claude/skills, else ~/.claude/skills", () => {
  const { h, r, mine, theirs } = native();
  skill(mine, "repo-native");
  skill(theirs, "home-native");
  skill(theirs, "clash", "Native.");
  skill(join(h, "skills"), "clash", "Factory.");
  skill(mine, "both");
  skill(theirs, "both");
  expect(resolveSkill([r], "repo-native")).toEqual({ kind: "native", dir: join(mine, "repo-native") });
  expect(resolveSkill([r], "home-native")).toEqual({ kind: "native", dir: join(theirs, "home-native") });
  expect(resolveSkill([], "home-native")?.kind).toBe("native");
  expect(resolveSkill([], "repo-native")).toBeNull(); // no repo: only ~/.claude
  expect(resolveSkill([r], "clash")).toEqual({ kind: "factory", dir: join(h, "skills", "clash") }); // factory wins
  expect(resolveSkill([r], "both")?.dir).toBe(join(mine, "both")); // the repo's native wins over the account's
  expect(resolveSkill([r], "ghost")).toBeNull();
  expect(resolveSkill([r], "superpowers:brainstorming")).toEqual({ kind: "plugin", dir: null });
});

test("traversal and malformed names never resolve", () => {
  const { r } = native();
  for (const bad of ["../up", "a/b", "..", "a:../b", "a:b:c", ":x", "x:", "a:b/c", "/etc"]) expect([bad, resolveSkill([r], bad)]).toEqual([bad, null]);
});

test("validate: a native or plugin-qualified skill is not missing; a ghost still is", () => {
  const { r, mine, theirs } = native();
  skill(mine, "n1");
  skill(theirs, "n2");
  writeFileSync(join(r, ".factory/agents/spec-writer.md"), agentText("skills: [n1, n2, ghost, plug:thing, a:../b]\n"));
  const errors = errorsOf(join(r, ".factory"), "agents/spec-writer.md");
  expect(errors).toHaveLength(2);
  expect(errors[0]).toContain('no skill "ghost"');
  expect(errors[0]).toContain(".claude/skills/ghost/SKILL.md");
  expect(errors[1]).toContain('"a:../b" is not a skill name');
});

test("a native skill is not copied into the session plugin; only factory ones are", () => {
  const { h, r, mine } = native();
  skill(join(h, "skills"), "f");
  skill(mine, "n");
  const at = join(mkdtempSync(join(tmpdir(), "skills-folder-")), ".skills", "builder");
  expect(sessionPlugin(at, ["f", "n", "p:q"], [r])).toBe(at);
  expect(readdirSync(join(at, "skills"))).toEqual(["f"]);
  expect(sessionPlugin(at, ["n"], [r])).toBeNull();
});

test("tools plus only native skills: Skill is added to --tools", () => {
  const argv = ["claude", "--model", "m", "the brief"];
  expect(withAccess(argv, { skills: ["n"], tools: ["Read"] }, null)).toEqual(["claude", "--tools=Read,Skill", "--model", "m", "the brief"]);
  expect(withAccess(argv, { skills: ["n"], tools: ["Read", "Skill"] }, null)).toEqual(["claude", "--tools=Read,Skill", "--model", "m", "the brief"]);
  expect(withAccess(argv, { skills: ["n"] }, null)).toEqual(argv); // no tools list: every tool already
  expect(withAccess(argv, { skills: [], tools: ["Read"] }, null)).toEqual(["claude", "--tools=Read", "--model", "m", "the brief"]);
});

test("the brief's skills line: factory skills as factory:<name>, native and plugin ones plain", () => {
  const { h, r, mine } = native();
  skill(join(h, "skills"), "f");
  skill(mine, "n");
  expect(skillsLine({ skills: ["f", "n", "p:q"] }, [r])).toBe("Your skills: factory:f, n, p:q. Load one with the Skill tool when the work fits its description; you have no other skills.");
  expect(skillsLine({ skills: ["f"] })).toContain("factory:f");
  expect(skillsLine({})).toBe("");
});

test("the / picker lists the agent's skills first (factory ones as factory:<name>), then the native ones a plain claude loads", () => {
  const { h, r, mine, theirs } = native();
  skill(join(h, "skills"), "f");
  skill(mine, "repo-n");
  skill(theirs, "home-n");
  skill(theirs, "repo-n"); // the repo's copy wins, shown once
  const got = pickerSkills({ skills: ["f", "home-n", "p:q", "ghost"] }, [r]);
  expect(got.map((s) => [s.name, s.kind])).toEqual([["factory:f", "factory"], ["home-n", "native"], ["p:q", "plugin"], ["repo-n", "native"]]);
  expect(got[0].description).toBe("Use for f.");
  expect(got[2].description).toBe("");
  // Your own session lists no skills of its own: only the native ones.
  expect(pickerSkills(null, [r]).map((s) => s.name)).toEqual(["repo-n", "home-n"]);
});

test("factory skills <id> --json: the ticket's session skills for the chat picker (the agent's, then native)", () => {
  const { h, r, mine } = native();
  skill(join(h, "skills"), "f");
  skill(mine, "repo-n");
  const file = join(r, ".factory/agents/reviewer.md");
  writeFileSync(file, readFileSync(file, "utf8").replace(/^skills:.*$/m, "skills: [f]"));
  const out: string[] = [];
  const run = (...a: string[]) => { out.length = 0; main([...a, "--name", "sk"], (s) => out.push(s)); return out; };
  run("init", "--repo", "acme/api", "--path", r);
  run("ticket", "add", "412", "Rate-limit", "login");
  expect(JSON.parse(run("skills", "412", "--json")[0]).map((s: any) => s.name)).toEqual(["repo-n"]); // your own session: native only
  const got = JSON.parse(run("skills", "412", "--agent", "reviewer", "--json")[0]);
  expect(got.map((s: any) => s.name)).toEqual(["factory:f", "repo-n"]);
  expect(got[0]).toEqual({ name: "factory:f", kind: "factory", description: "Use for f." });
  expect(JSON.parse(run("skills", "412", "--agent", "nobody", "--json")[0]).map((s: any) => s.name)).toEqual(["repo-n"]);
  expect(() => run("skills", "9", "--json")).toThrow("no ticket 9");
});

test("a skill's description is read defensively and truncated", () => {
  const d = mkdtempSync(join(tmpdir(), "skills-desc-"));
  const at = (name: string, text: string) => { writeFileSync(join(d, name), text); return join(d, name); };
  expect(skillDescription(at("a", "---\ndescription: one\n  two\n---\nbody"))).toBe("one two");
  expect(skillDescription(at("b", "---\ndescription: [broken\n---\nbody"))).toBe("[broken");
  expect(skillDescription(at("c", "no header"))).toBe("");
  expect(skillDescription(at("d", "---\ndescription: 5\n---\n"))).toBe("");
  expect(skillDescription(join(d, "missing"))).toBe("");
  const long = skillDescription(at("e", `---\ndescription: ${"x".repeat(400)}\n---\n`));
  expect(long.length).toBe(160);
  expect(long.endsWith("…")).toBe(true);
});
