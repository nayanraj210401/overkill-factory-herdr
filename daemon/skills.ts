// Factory skills (docs/flow-stack-skills.md, "How a skill comes into the factory"). A skill is a
// folder with a SKILL.md, in Claude Code's own format. The shipped ones live in examples/skills/
// here and are installed into <FACTORY_HOME>/skills/, where your own skills sit beside them. A repo
// may keep its own in .factory/skills/<name>/, which wins over the account's for that repo's agents.
//
// An agent gets only the skills its frontmatter lists (`skills: [tour]`) and, when it lists
// `tools:`, only those tools. A session's skills are copied into a plugin folder of its own,
// outside the repo checkout and outside ~/.claude, and the session starts with
// `--plugin-dir=<that folder>`, so it sees them as factory:<name>. `tools:` becomes `--tools=…`.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const SHIPPED_SKILLS = join(import.meta.dir, "../examples/skills");
const factoryHome = () => process.env.FACTORY_HOME ?? join(homedir(), ".factory");
export const skillsDir = (home = factoryHome()) => join(home, "skills");
// The plugin's name: a session sees each skill as factory:<name>.
export const PLUGIN = "factory";

const isSkill = (dir: string) => existsSync(join(dir, "SKILL.md"));
const skillNames = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((n) => !n.startsWith(".") && statSync(join(dir, n)).isDirectory() && isSkill(join(dir, n))).sort() : []);

// Setup: the shipped skills into <FACTORY_HOME>/skills/, once each. A skill folder already there
// is yours and is never overwritten, not even a file of it; one shipped later is added.
export function installSkills(home?: string) {
  const dir = skillsDir(home);
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  for (const name of skillNames(SHIPPED_SKILLS)) {
    const to = join(dir, name);
    if (existsSync(to)) continue;
    cpSync(join(SHIPPED_SKILLS, name), to, { recursive: true });
    written.push(name);
  }
  return written;
}

// The skills you have in <FACTORY_HOME>/skills/ (yours and the shipped ones), for `factory validate`.
export const skillFiles = (home?: string) => skillNames(skillsDir(home)).map((n) => join(skillsDir(home), n, "SKILL.md"));

// A skill's name is a folder name: no path in it.
export const badSkillName = (name: string) => !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.includes("..");

// Where the skill `name` is for an agent of `repos` (the repo the agent loads from first): each
// repo's .factory/skills/<name>/, then <FACTORY_HOME>/skills/<name>/, then the shipped examples
// (what `factory setup` installs, so a listed shipped skill works before that ran).
// A factory agent passes no repo.
export function skillDir(repos: (string | null | undefined)[], name: string): string | null {
  for (const repo of repos) if (repo && isSkill(join(repo, ".factory", "skills", name))) return join(repo, ".factory", "skills", name);
  const own = join(skillsDir(), name);
  if (isSkill(own)) return own;
  return isSkill(join(SHIPPED_SKILLS, name)) ? join(SHIPPED_SKILLS, name) : null;
}

// A listed name may also be a Claude Code skill of the user's own, or `plugin:skill` for one a
// plugin brings. A plugin's can't be checked on disk, so any well-formed one passes through.
export const pluginSkillName = (name: string) => /^[A-Za-z0-9][A-Za-z0-9._-]*:[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && !name.includes("..");
export const badListedSkill = (name: string) => badSkillName(name) && !pluginSkillName(name);

export type SkillSource = { kind: "factory" | "native"; dir: string } | { kind: "plugin"; dir: null };

// Where a listed name comes from: factory first (skillDir's order), else Claude Code's own
// (<repo>/.claude/skills/<name>, then ~/.claude/skills/<name>), else a `plugin:skill` pass-through.
// null when it is nowhere, or isn't a safe name.
export function resolveSkill(repos: (string | null | undefined)[], name: string): SkillSource | null {
  if (pluginSkillName(name)) return { kind: "plugin", dir: null };
  if (badSkillName(name)) return null;
  const f = skillDir(repos, name);
  if (f) return { kind: "factory", dir: f };
  for (const repo of repos) if (repo && isSkill(join(repo, ".claude", "skills", name))) return { kind: "native", dir: join(repo, ".claude", "skills", name) };
  const own = join(process.env.HOME ?? homedir(), ".claude", "skills", name);
  return isSkill(own) ? { kind: "native", dir: own } : null;
}

export const missingSkill = (name: string, repo: boolean) =>
  `no skill "${name}": looked in ${repo ? `.factory/skills/${name}/SKILL.md, then ` : ""}~/.factory/skills/${name}/SKILL.md, then ${repo ? `.claude/skills/${name}/SKILL.md, ` : ""}~/.claude/skills/${name}/SKILL.md`;

// The listed skills that aren't there, as errors.
export function skillErrors(skills: unknown, repos: (string | null | undefined)[]): string[] {
  if (!Array.isArray(skills)) return [];
  return skills.filter((s): s is string => typeof s === "string").flatMap((s) =>
    badListedSkill(s) ? [`skills: "${s}" is not a skill name (a folder name under skills/, or plugin:skill)`]
    : resolveSkill(repos, s) ? [] : [`skills: ${missingSkill(s, repos.some(Boolean))}`]);
}

// A SKILL.md: Claude Code's format, a YAML header with name and description, then the instructions.
export function skillFileErrors(text: string): string[] {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return ["skill: SKILL.md needs a YAML header between --- lines (name, description), then the instructions"];
  let doc: any;
  try { doc = Bun.YAML.parse(m[1]); } catch (e) { return [`YAML: ${(e as Error).message.split("\n")[0]}`]; }
  const errors: string[] = [];
  if (typeof doc?.description !== "string" || !doc.description.trim()) errors.push("description: the skill needs one; it is how a session knows when to use it");
  if (!m[2].trim()) errors.push("skill: the instructions after the header are empty");
  return errors;
}

export type Access = { skills?: unknown; tools?: unknown };

// The session's own plugin folder at `at`, holding exactly the listed skills; null when the agent
// lists none. Rewritten whole each time, so a skill dropped from the list is gone from the session.
export function sessionPlugin(at: string, all: string[], repos: (string | null | undefined)[]): string | null {
  // A missing skill is skipped, not an error: the session starts without it (problems.ts records it).
  const skills = all.filter((s) => !badSkillName(s) && skillDir(repos, s)); // factory skills only; native ones load on their own
  if (!skills.length) {
    rmSync(at, { recursive: true, force: true });
    return null;
  }
  const tmp = `${at}.${process.pid}-${Date.now()}`;
  mkdirSync(join(tmp, ".claude-plugin"), { recursive: true });
  writeFileSync(join(tmp, ".claude-plugin", "plugin.json"), JSON.stringify({ name: PLUGIN, description: "The skills this factory agent's frontmatter lists", version: "0.0.0" }, null, 2) + "\n");
  for (const s of skills) cpSync(skillDir(repos, s)!, join(tmp, "skills", s), { recursive: true });
  mkdirSync(dirname(at), { recursive: true });
  rmSync(at, { recursive: true, force: true });
  renameSync(tmp, at);
  return at;
}

const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

// The brief's one line naming the agent's skills; "" when it has none.
// Factory skills show as factory:<name>; Claude Code's own and plugin ones under their own name.
// `repos` (where to look) tells them apart; a name found nowhere is shown as a factory one.
export const skillsLine = (agent: Access | null, repos?: (string | null | undefined)[]) => {
  const s = list(agent?.skills);
  const name = (n: string) => { const k = resolveSkill(repos ?? [], n)?.kind; return k === "native" || k === "plugin" ? n : `${PLUGIN}:${n}`; };
  return s.length ? `Your skills: ${s.map(name).join(", ")}. Load one with the Skill tool when the work fits its description; you have no other skills.` : "";
};
export const withSkillsLine = (prompt: string | null | undefined, agent: Access | null, repos?: (string | null | undefined)[]) => [prompt ?? "", skillsLine(agent, repos)].filter(Boolean).join("\n\n") || null;

// A claude argv with the agent's skills and tools: `--plugin-dir=` for its session plugin, and
// `--tools=` when it lists tools (with Skill added when it has skills, or it couldn't load them).
// The `=` form, since both flags take several values and would swallow the brief after them.
// Another harness, or an agent that lists neither, runs as it is.
export function withAccess(argv: string[], agent: Access | null, plugin: string | null) {
  if (argv[0] !== "claude") return argv;
  const tools = list(agent?.tools);
  const all = (plugin || list(agent?.skills).length) && !tools.includes("Skill") ? [...tools, "Skill"] : tools;
  const flags = [...(plugin ? [`--plugin-dir=${plugin}`] : []), ...(Array.isArray(agent?.tools) ? [`--tools=${all.join(",")}`] : [])];
  return flags.length ? [argv[0], ...flags, ...argv.slice(1)] : argv;
}

// ---- the chat's / picker ---------------------------------------------------------------
// What a session can invoke, for the composer's `/` picker: the agent's listed skills, then the
// native Claude Code skills a plain `claude` loads by itself (<repo>/.claude/skills/*, then
// ~/.claude/skills/*). `name` is what you type after the slash: factory skills as factory:<name>,
// native and plugin ones as they are.
export type PickerSkill = { name: string; kind: "factory" | "native" | "plugin"; description: string };

const DESCRIPTION_MAX = 160;

// A SKILL.md's `description`, read defensively: never throws, "" when it isn't there.
export function skillDescription(file: string): string {
  try {
    const m = readFileSync(file, "utf8").match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!m) return "";
    let d: unknown;
    try { d = (Bun.YAML.parse(m[1]) as any)?.description; } catch { d = m[1].match(/^description:\s*(.+)$/m)?.[1]; }
    const s = typeof d === "string" ? d.replace(/\s+/g, " ").trim() : "";
    return s.length > DESCRIPTION_MAX ? `${s.slice(0, DESCRIPTION_MAX - 1).trimEnd()}…` : s;
  } catch { return ""; }
}

export function pickerSkills(agent: Access | null, repos: (string | null | undefined)[]): PickerSkill[] {
  const out: PickerSkill[] = [];
  const seen = new Set<string>();
  const add = (name: string, kind: PickerSkill["kind"], dir: string | null) => {
    if (seen.has(name)) return;
    seen.add(name);
    out.push({ name, kind, description: dir ? skillDescription(join(dir, "SKILL.md")) : "" });
  };
  for (const s of list(agent?.skills)) {
    const r = resolveSkill(repos, s);
    if (r) add(r.kind === "factory" ? `${PLUGIN}:${s}` : s, r.kind, r.dir);
  }
  const roots = [...repos.filter((r): r is string => !!r).map((r) => join(r, ".claude", "skills")), join(process.env.HOME ?? homedir(), ".claude", "skills")];
  for (const root of roots) for (const n of skillNames(root)) add(n, "native", join(root, n));
  return out;
}

// Both at once, for a session starting: its plugin at `at` and the flags for it.
export function giveAccess(argv: string[], agent: Access | null, at: string, repos: (string | null | undefined)[]) {
  if (argv[0] !== "claude") return argv;
  return withAccess(argv, agent, sessionPlugin(at, list(agent?.skills), repos));
}
