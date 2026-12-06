// Agent files, in two tiers (plan: The agents). Repo agents (triage, spec, planner,
// builder, reviewer…) live in each repo's .factory/agents/ and can differ per repo: a
// stage's agent loads from the repo it works in, then the lead repo, and nowhere else. The
// factory agents (Overwatch, babysitter, maintainer, learner, scripter) are one set for every repo:
// <FACTORY_HOME>/agents/<name>.md, else the default shipped in this repo's agents/. A
// repo's own copy of a factory agent is never read; `factory validate` warns about it.
//
// The example library is what a repo agent starts from: examples/agents/ here, installed
// into <FACTORY_HOME>/examples/agents/, where your own examples sit beside the shipped ones.
// Setup copies the examples a repo's blueprints name into it, and the maintainer copies one
// when it adds an agent. An example is never run: a stage only loads its repo's own file.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { validateFile } from "./validate.ts";
import { applySteps } from "./steps.ts";
import type { Database } from "bun:sqlite";
import { listRepos, ticketRepos } from "./db.ts";

export const FACTORY_AGENTS = ["overwatch", "babysitter", "maintainer", "learner", "scripter"] as const;
export type FactoryAgent = (typeof FACTORY_AGENTS)[number];
export const isFactoryAgent = (name: string): name is FactoryAgent => (FACTORY_AGENTS as readonly string[]).includes(name);

export const SHIPPED_AGENTS = join(import.meta.dir, "../agents");
export const SHIPPED_EXAMPLES = join(import.meta.dir, "../examples/agents");
const factoryHome = () => process.env.FACTORY_HOME ?? join(homedir(), ".factory");
export const factoryAgentsDir = (home = factoryHome()) => join(home, "agents");
export const examplesDir = (home = factoryHome()) => join(home, "examples", "agents");

// Where a repo agent is looked for, in order. One path, or several: the repo the stage
// works in first, then the lead repo (agentRepos). A null or repeated entry is skipped.
export type AgentRepos = string | null | (string | null | undefined)[];

// The file an agent loads from, and how to name it in an error; null when there is none.
export function agentFile(repos: AgentRepos, name: string): { file: string; label: string } | null {
  if (isFactoryAgent(name)) {
    const own = join(factoryAgentsDir(), `${name}.md`);
    if (existsSync(own)) return { file: own, label: `~/.factory/agents/${name}.md` };
    return { file: join(SHIPPED_AGENTS, `${name}.md`), label: `agents/${name}.md (shipped)` };
  }
  const list = [...new Set((Array.isArray(repos) ? repos : [repos]).filter((r): r is string => !!r))];
  for (const [i, repo] of list.entries()) {
    const file = join(repo, ".factory", "agents", `${name}.md`);
    if (existsSync(file)) return { file, label: i === 0 ? `.factory/agents/${name}.md` : `${file} (the lead repo's)` };
  }
  return null; // never an example: a repo runs only the agents it holds
}

// The repos a ticket's stages load their agents from (plan: The agents). Every stage of a
// ticket runs in one session opened in its own lead repo's worktree, the repo it works in:
// that repo's .factory/agents/ first, then the factory's lead repo's (`lead`). A cross-repo
// ticket's other repos are worked in from that session; their agent files don't apply.
export function agentRepos(db: Database, ticket: number, lead: string) {
  try { return [ticketRepos(db, ticket)[0]?.path ?? null, lead]; } catch { return [lead]; } // no repo rows: the lead
}

export type Agent = Record<string, any> & { prompt: string; role?: string; territory?: string };

export function parseAgent(text: string): Agent {
  const m = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/)!;
  return { ...(Bun.YAML.parse(m[1]) as Record<string, any>), prompt: m[2].trim() };
}

// The agent `name` as `repos` run it, checked; null when neither they nor the defaults have it.
export function loadAgent(repos: AgentRepos, name: string): Agent | null {
  const at = agentFile(repos, name);
  if (!at) return null;
  const text = readFileSync(at.file, "utf8");
  const errors = validateFile(`agents/${name}.md`, text);
  if (errors.length) throw new Error(`${at.label}: ${errors[0]}`);
  return parseAgent(text);
}

// Setup: the factory agents into <FACTORY_HOME>/agents/, once each. A file already there is
// yours (or the maintainer's) and is never overwritten. Returns the names written.
export function installFactoryAgents(home?: string) {
  const dir = factoryAgentsDir(home);
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  for (const name of FACTORY_AGENTS) {
    const to = join(dir, `${name}.md`);
    if (existsSync(to)) continue;
    copyFileSync(join(SHIPPED_AGENTS, `${name}.md`), to);
    written.push(name);
  }
  return written;
}

const mdFiles = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".md")).sort().map((f) => join(dir, f)) : []);

// The factory agents you have in <FACTORY_HOME>/agents/, for `factory validate`.
export const factoryAgentFiles = (home?: string) => mdFiles(factoryAgentsDir(home));

// ---- the example library ---------------------------------------------------------------
// Setup: the shipped examples into <FACTORY_HOME>/examples/agents/. Like the factory agents,
// a file already there is yours and is never overwritten; one shipped later is added.
export function installExamples(home?: string) {
  const dir = examplesDir(home);
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  for (const from of mdFiles(SHIPPED_EXAMPLES)) {
    const to = join(dir, basename(from));
    if (existsSync(to)) continue;
    copyFileSync(from, to);
    written.push(basename(from, ".md"));
  }
  return written;
}

// The examples you have in <FACTORY_HOME>/examples/agents/ (yours and the shipped ones), for `factory validate`.
export const exampleFiles = (home?: string) => mdFiles(examplesDir(home));

// The example called `name`: yours in <FACTORY_HOME>/examples/agents/ first, then the shipped one.
export function exampleFile(name: string, home?: string): { file: string; label: string } | null {
  const own = join(examplesDir(home), `${name}.md`);
  if (existsSync(own)) return { file: own, label: `~/.factory/examples/agents/${name}.md` };
  const shipped = join(SHIPPED_EXAMPLES, `${name}.md`);
  return existsSync(shipped) ? { file: shipped, label: `examples/agents/${name}.md (shipped)` } : null;
}

// The repo agents a .factory/ folder's blueprints and grooming name: every stage's agent (its step's too) and
// orchestrator, and grooming.agent. Factory agents (the maintainer) aren't repo files.
export function neededAgents(dir: string): string[] {
  const parse = (p: string) => { try { return Bun.YAML.parse(readFileSync(p, "utf8")) as any; } catch { return null; } };
  const names = new Set<string>();
  const g = parse(join(dir, "factory.yaml"))?.grooming?.agent;
  if (typeof g === "string") names.add(g);
  const bps = join(dir, "blueprints");
  for (const f of existsSync(bps) ? readdirSync(bps).filter((x) => /\.ya?ml$/.test(x)) : []) {
    const b = parse(join(bps, f));
    if (typeof b?.orchestrator === "string") names.add(b.orchestrator);
    // A stage's shared step names its agent: the folder's own steps/, then the account's (steps.ts).
    for (const s of Object.values<any>(applySteps(b?.stages && typeof b.stages === "object" ? b.stages : {}, dirname(dir), () => {}))) if (typeof s?.agent === "string") names.add(s.agent);
  }
  return [...names].filter((n) => !isFactoryAgent(n)).sort();
}

// ---- the neighbour map ---------------------------------------------------------------
// Every brief opens with the agents its agent may ask (plan: Peer review, Who can ask whom):
// name, tier, territory, and how to ask each. A repo agent's lists the factory agents and its
// own repo's; a global agent's, the factory agents and every repo's, by repo. It's built from
// the agents' headers only, sorted, so it reads the same in every session and stays in the
// cached front of the brief (plan: Cache-friendly order).

// An agent with no `territory:` gets its role's.
const ROLE_TERRITORY: Record<string, string> = {
  orchestrator: "Which stage runs next, when a blueprint offers more than one",
  triage: "Grooming one ticket before it starts", spec: "INTENT.md for its ticket", plan: "SLICES.md for its ticket",
  build: "Its ticket's work, in the ticket's worktree", review: "The review verdict on its ticket's diff", verify: "Hidden checks and the holdout verdict for its ticket",
  scorer: "Scoring benchmark runs", maintain: "The factory itself", overwatch: "Talking with you, and the state of every ticket",
  babysit: "Every PR the factory opened", learn: "What would move learn.target", script: "Writing and fixing factory scripts",
};
const HOW: Record<FactoryAgent, string> = {
  overwatch: 'factory ask overwatch "<what the person should hear or decide>"; the only agent that talks to the person',
  babysitter: 'factory ask babysitter "<text>"; read on its next run',
  maintainer: 'factory ask maintainer "<the change, and why>" --why "<evidence>"; any change to the factory, a new agent or blueprint included; it comes back as a PR',
  learner: 'factory ask learner "<text>" --why "<evidence>"; read on its next run',
  scripter: 'factory ask scripter "<what the script should do, and why>"; read on its next run (jobs come from the learner; factory scripter jobs lists them)',
};

const territoryOf = (a: Agent | null) => (a?.territory ?? (a?.role ? ROLE_TERRITORY[a.role] : undefined) ?? "Its own stage of its own ticket").replace(/\.$/, "");

function safeLoad(repo: string | null, name: string) {
  try { return loadAgent(repo, name); } catch { return null; } // a bad file fails its own stage, not every brief
}

// The repo agents of one repo, by name.
export function repoAgents(repo: string) {
  const dir = join(repo, ".factory", "agents");
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).filter((n) => !isFactoryAgent(n)).sort() : [];
}

// `own`: the repo a repo agent works in, whose agents alone it may ask; null for a global
// agent, which may ask every repo's agents in `repos`.
export function neighbourMap(repos: { slug: string; path: string }[], own: string | null = null) {
  const lines = [
    "## The factory's agents",
    "",
    "Each agent acts only in its own territory. When something belongs to another agent, ask it rather than doing it yourself.",
    "",
    "Factory agents, one each for every repo:",
    ...FACTORY_AGENTS.map((n) => `- ${n}: ${territoryOf(safeLoad(null, n))}. Ask: ${HOW[n]}.`),
  ];
  const shown = own == null ? repos : repos.filter((r) => r.slug === own);
  for (const r of [...shown].sort((a, b) => a.slug.localeCompare(b.slug))) {
    const names = repoAgents(r.path);
    if (!names.length) continue;
    const how = own == null ? `factory ask ${r.slug}:<agent> "<text>"` : `factory ask <agent> "<text>"`;
    lines.push("", `${own == null ? `Repo agents in ${r.slug}` : `Agents in your repo, ${r.slug}`}, each running one stage of one ticket. Ask: ${how}; it is typed into the agent's live session, else given to its next one:`);
    for (const n of names) {
      const a = safeLoad(r.path, n);
      lines.push(`- ${n}${a?.role ? ` (${a.role})` : ""}: ${territoryOf(a)}.`);
    }
  }
  if (own != null) lines.push("", "Agents in other repos are asked through a global agent: ask overwatch.");
  return lines.join("\n");
}

// The map in one factory's briefs. `own`: the repo a repo agent's session works in (its
// ticket's lead repo), so the map is the same for every ticket there and stays cached; null
// for a global agent, which sees every repo's agents.
export const factoryMap = (db: Database, own: string | null) => neighbourMap(listRepos(db), own);
