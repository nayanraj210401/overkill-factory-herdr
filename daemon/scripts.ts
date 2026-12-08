// Factory scripts (docs/scripts-plan.md, "Script file"). A script is one executable file
// `scripts/<name>`, or `scripts/<name>/run` with helpers beside it, with its header in comments:
//   #!/usr/bin/env bash
//   # factory-script
//   # name: ticket-context
//   # description: ...
// and, for a function-shaped script (the scripter writes these), `# params: <name>: <meaning>; …` and `# output: <the one short answer>`.
// A repo's .factory/scripts/ wins over <FACTORY_HOME>/scripts/ by name; archived ones sit in
// scripts/.archive/ and are found only when asked for. Same two-level lookup as skills.ts.
import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { bashHit } from "./guard.ts";
import { badSkillName } from "./skills.ts";
import { STRATEGIES, type StrategyName } from "./candidates/types.ts";

const factoryHome = () => process.env.FACTORY_HOME ?? join(homedir(), ".factory");
export const scriptsDir = (home = factoryHome()) => join(home, "scripts");

export type Header = { name?: string; description?: string; usage?: string; replaces: string[]; effects?: string; roles: string[]; origin?: string; params?: string; output?: string };
export type Script = Header & { name: string; scope: "repo" | "global"; path: string; archived: boolean; errors: string[] };

const REQUIRED = ["name", "description", "usage", "replaces", "effects"] as const;

// The header: `#!`, a `# factory-script` line, then `# key: value` lines up to the first line that isn't one.
export function parseHeader(text: string): { header: Header; errors: string[] } {
  const lines = text.split("\n");
  const header: Header = { replaces: [], roles: [] };
  const errors: string[] = [];
  const at = lines[0]?.startsWith("#!") ? 1 : 0;
  if (!at) errors.push("header: the file must start with a #! line");
  if (lines[at]?.trim() !== "# factory-script") return { header, errors: [...errors, "header: needs a `# factory-script` line after the #! line"] };
  const seen = new Set<string>();
  for (const line of lines.slice(at + 1)) {
    const m = line.match(/^#\s*([a-z]+):\s*(.*?)\s*$/);
    if (!m) break;
    const [, key, value] = m;
    seen.add(key);
    if (key === "replaces") header.replaces = value.split(" > ").map((s) => s.trim()).filter(Boolean);
    else if (key === "roles") header.roles = value.split(",").map((s) => s.trim()).filter(Boolean);
    else if (["name", "description", "usage", "effects", "origin", "params", "output"].includes(key)) (header as any)[key] = value;
  }
  for (const k of REQUIRED) if (!seen.has(k) || (k === "replaces" ? !header.replaces.length : !(header as any)[k])) errors.push(`header: missing \`${k}\``);
  return { header, errors };
}

// The script file of the entry `name` in `dir`: scripts/<name> or scripts/<name>/run.
function fileOf(dir: string, name: string) {
  const p = join(dir, name);
  if (!existsSync(p)) return null;
  if (statSync(p).isDirectory()) return existsSync(join(p, "run")) ? join(p, "run") : null;
  return p;
}

// What is wrong with the script at `file` (the entry `name`), one line each.
export function scriptErrors(file: string, name: string): string[] {
  const text = readFileSync(file, "utf8");
  const { header, errors } = parseHeader(text);
  const out = [...errors];
  if (header.name !== undefined) {
    if (badSkillName(header.name)) out.push(`header: name "${header.name}" is not a name (letters, digits, . _ -)`);
    else if (header.name !== name) out.push(`header: name "${header.name}" must match the ${file.endsWith("/run") ? "folder" : "file"} name "${name}"`);
  }
  if (header.effects !== undefined && header.effects !== "read" && header.effects !== "write") out.push(`header: effects must be read or write, not "${header.effects}"`);
  if (!(statSync(file).mode & 0o111)) out.push("file: not executable (chmod +x)");
  if (header.effects === "read") {
    // The hard-stop hook sees only `factory script <name>`, so a read script's own text is held to the guard's rules.
    const g = { stops: ["push-to-main", "destructive-commands", "outside-worktree"], roots: [tmpdir()], cwd: tmpdir() };
    text.split("\n").forEach((line, i) => {
      if (/^\s*#/.test(line)) return;
      const hit = bashHit(line, g);
      if (hit) out.push(`line ${i + 1}: effects is read but the script does this: ${hit.reason}`);
    });
  }
  return out;
}

const entries = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((n) => !n.startsWith(".") && fileOf(dir, n)).sort() : []);

function level(dir: string, scope: Script["scope"], archived: boolean): Script[] {
  return entries(dir).map((n) => {
    const path = fileOf(dir, n)!;
    const { header } = parseHeader(readFileSync(path, "utf8"));
    return { ...header, name: n, scope, path, archived, errors: scriptErrors(path, n).map((e) => `${path.replace(homedir(), "~")}: ${e}`) };
  });
}

export type Where = { repo?: string | null; home?: string; all?: boolean };

// The scripts a repo's agents see: the repo's, then the account's, the repo winning by name.
// `all` adds archived ones (a live script of a name wins over an archived one).
export function listScripts(o: Where = {}): Script[] {
  const dirs: [string, Script["scope"]][] = [...(o.repo ? [[join(o.repo, ".factory", "scripts"), "repo"] as [string, "repo"]] : []), [scriptsDir(o.home), "global"]];
  const found = [...dirs.flatMap(([d, s]) => level(d, s, false)), ...(o.all ? dirs.flatMap(([d, s]) => level(join(d, ".archive"), s, true)) : [])];
  const byName = new Map<string, Script>();
  for (const s of found) if (!byName.has(s.name)) byName.set(s.name, s);
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export const findScript = (name: string, o: Where = {}) => (badSkillName(name) ? null : listScripts({ ...o, all: true }).find((s) => s.name === name) ?? null);

// Every script under one factory folder (a repo's .factory/ or the account's), archived too, for `factory validate`.
export function scriptChecks(dir: string): { path: string; errors: string[] }[] {
  const scripts = join(dir, "scripts");
  return [scripts, join(scripts, ".archive")].flatMap((d) => entries(d).map((n) => {
    const file = fileOf(d, n)!;
    return { path: file.replace(homedir(), "~"), errors: scriptErrors(file, n) };
  }));
}

// scripts.enabled, scripts.nudge, scripts.max_output_kb and scripts.brief_max: the repo's factory.yaml over the account's config.yaml.
// The learner's thresholds (min_tickets, trial_tickets, min_adoption, max_error_rate, archive_unused_after) sit beside them. auto_create says which scripts the learner may build without asking (off: none, read: read-only ones, all: any);
// the older write_needs_approval: false still means all when auto_create is unset.
export const AUTO_CREATE = ["off", "read", "all"] as const;
export type AutoCreate = (typeof AUTO_CREATE)[number];
// Does a build or trial of a script with these effects wait for the person? One answer for the learner and trialScript.
export const needsApproval = (mode: AutoCreate, effects: string | undefined): boolean => mode === "off" || (mode === "read" && effects === "write");

export type ScriptsConfig = { enabled?: boolean; nudge?: boolean; max_output_kb?: number; brief_max?: number; min_tickets?: number; trial_tickets?: number; min_adoption?: number; max_error_rate?: number; archive_unused_after?: number; auto_create?: AutoCreate; write_needs_approval?: boolean; candidate_strategies?: string[]; candidate_days?: number; candidate_limit?: number; heavy_kb?: number; scripter?: { max_per_tick?: number; model?: string } };
export type ScriptsSettings = { enabled: boolean; nudge: boolean; max_output_kb: number; brief_max: number; min_tickets: number; trial_tickets: number; min_adoption: number; max_error_rate: number; archive_unused_after: number; auto_create: AutoCreate; candidate_strategies: StrategyName[]; candidate_days: number; candidate_limit: number; heavy_kb: number; scripter: { max_per_tick: number; model: string } };
const autoCreate = (v: unknown, legacy: unknown): AutoCreate => (AUTO_CREATE as readonly unknown[]).includes(v) ? (v as AutoCreate) : legacy === false ? "all" : "read";
export function scriptsConfig(...layers: ({ scripts?: ScriptsConfig } | undefined)[]): ScriptsSettings {
  const pick = <K extends keyof ScriptsConfig>(k: K) => layers.map((l) => l?.scripts?.[k]).find((v) => v !== undefined);
  const sc = <K extends "max_per_tick" | "model">(k: K) => layers.map((l) => l?.scripts?.scripter?.[k]).find((v) => v !== undefined);
  const kb = pick("max_output_kb");
  const max = pick("brief_max");
  const whole = (k: "min_tickets" | "trial_tickets" | "archive_unused_after", d: number) => { const v = pick(k); return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : d; };
  const frac = (k: "min_adoption" | "max_error_rate", d: number) => { const v = pick(k); return typeof v === "number" && v >= 0 && v <= 1 ? v : d; };
  return {
    enabled: pick("enabled") ?? true, nudge: pick("nudge") ?? true, max_output_kb: typeof kb === "number" && kb > 0 ? kb : 16, brief_max: typeof max === "number" && Number.isInteger(max) && max >= 0 ? max : 5,
    min_tickets: whole("min_tickets", 2), trial_tickets: whole("trial_tickets", 10), min_adoption: frac("min_adoption", 0.5), max_error_rate: frac("max_error_rate", 0.05),
    archive_unused_after: whole("archive_unused_after", 20), auto_create: autoCreate(pick("auto_create"), pick("write_needs_approval")),
    candidate_strategies: ((v) => (Array.isArray(v) ? STRATEGIES.filter((s) => v.includes(s)) : [...STRATEGIES]))(pick("candidate_strategies")),
    candidate_days: ((v) => (typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : 30))(pick("candidate_days")),
    candidate_limit: ((v) => (typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : 12))(pick("candidate_limit")),
    heavy_kb: ((v) => (typeof v === "number" && v > 0 ? v : 20))(pick("heavy_kb")),
    scripter: { max_per_tick: ((v) => (typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : 1))(sc("max_per_tick")), model: ((v) => (typeof v === "string" && v.trim() ? v.trim() : "sonnet"))(sc("model")) },
  };
}

// factory.yaml's text with scripts.auto_create set to `mode`: the key is changed in place (a block or a flow scripts:), or added; comments stay.
export function withAutoCreate(yaml: string, mode: AutoCreate): string {
  const lines = yaml.split("\n");
  const i = lines.findIndex((l) => /^scripts:/.test(l));
  if (i < 0) return `${yaml}${yaml && !yaml.endsWith("\n") ? "\n" : ""}scripts:\n  auto_create: ${mode}\n`;
  const flow = lines[i].match(/^scripts:\s*\{(.*)\}\s*(#.*)?$/);
  if (flow) {
    const body = /\bauto_create:/.test(flow[1]) ? flow[1].replace(/\bauto_create:\s*[^,}]*?(\s*)(?=,|$)/, `auto_create: ${mode}$1`) : ` auto_create: ${mode},${flow[1]}`;
    lines[i] = `scripts: {${body}}${flow[2] ? ` ${flow[2]}` : ""}`;
    return lines.join("\n");
  }
  let end = i + 1;
  while (end < lines.length && (lines[end] === "" || /^\s/.test(lines[end]))) end++;
  const at = lines.slice(i + 1, end).findIndex((l) => /^\s+auto_create:/.test(l));
  if (at >= 0) lines[i + 1 + at] = lines[i + 1 + at].replace(/^(\s+auto_create:)\s*[^#\n]*?(\s*#.*)?$/, (_m, k, note = "") => `${k} ${mode}${note}`);
  else lines.splice(i + 1, 0, `  auto_create: ${mode}`);
  return lines.join("\n");
}

// `factory config set scripts.auto_create off|read|all`: writes the lead repo's factory.yaml.
export function setAutoCreate(repo: string, raw: string) {
  if (!(AUTO_CREATE as readonly string[]).includes(raw)) throw new Error(`factory config set scripts.auto_create: expected ${AUTO_CREATE.join(", ")}, got ${JSON.stringify(raw ?? "")}`);
  const file = join(repo, ".factory", "factory.yaml");
  const before = existsSync(file) ? readFileSync(file, "utf8") : "";
  const after = withAutoCreate(before, raw as AutoCreate);
  const doc = Bun.YAML.parse(after) as any;
  if (doc?.scripts?.auto_create !== raw) throw new Error(`${file}: could not set scripts.auto_create here; edit it by hand (factory validate)`);
  if (after !== before) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, after); }
  return { file, value: raw, changed: after !== before };
}

// The brief's scripts section: trial and live scripts (one with no state row was written by hand: trial) for the
// agent's role across the session's repos and the account's, a repo's winning by name; live first, then the most
// runs in the last 30 days, then name; at most `max`, three lines each. "" when none, or when scripts are off.
type BriefOpts = { repos: string[]; role?: string; max: number; enabled?: boolean; home?: string; now?: string };
function rankedScripts(db: Database, o: BriefOpts): Script[] {
  if (o.enabled === false || o.max <= 0) return [];
  const byName = new Map<string, Script>();
  for (const dir of [...o.repos, null]) for (const s of listScripts({ repo: dir, home: o.home })) if (!byName.has(s.name) || (dir && byName.get(s.name)!.scope === "global")) byName.set(s.name, s);
  const since = new Date(Date.parse(o.now ?? new Date().toISOString()) - 30 * 86400_000).toISOString();
  const stateOf = db.query("SELECT state FROM script_state WHERE script = ? AND scope = ?");
  const runsOf = db.query("SELECT COUNT(*) AS n FROM script_runs WHERE script = ? AND scope = ? AND at >= ?");
  const ranked = [...byName.values()]
    .filter((s) => !s.errors.length && (!s.roles.length || (o.role !== undefined && s.roles.includes(o.role))))
    .map((s) => ({ s, state: (stateOf.get(s.name, s.scope) as { state: string } | null)?.state ?? "trial", runs: (runsOf.get(s.name, s.scope, since) as { n: number }).n }))
    .filter((x) => x.state !== "archived")
    .sort((a, b) => Number(b.state === "live") - Number(a.state === "live") || b.runs - a.runs || a.s.name.localeCompare(b.s.name));
  return ranked.map((x) => x.s);
}

// The scripts the brief lists: the same selection as briefScripts, for the reminder hook (nudge.ts).
export const listedScripts = (db: Database, o: BriefOpts): Script[] => rankedScripts(db, o).slice(0, o.max);

// The three lines a script takes in the brief.
export const briefLines = (s: Pick<Script, "usage" | "description" | "replaces">) => [`- factory script ${s.usage}`, `  ${s.description}`, `  Use instead of: ${s.replaces.join(", ")}`];

export function briefScripts(db: Database, o: BriefOpts): string {
  const ranked = rankedScripts(db, o);
  const lines = ranked.slice(0, o.max).map((s) => briefLines(s).join("\n"));
  if (ranked.length > o.max) lines.push("More: factory script list");
  return lines.join("\n");
}

// The session an agent runs a script from: its ticket's open session (the one of its stage when FACTORY_AT names it).
export function sessionOf(db: Database, ticket: number | null, at?: string | null): { id: number; agent: string | null } | null {
  if (ticket === null) return null;
  const open = (db.query("SELECT id, agent, stage FROM sessions WHERE ticket = ? AND ended_at IS NULL ORDER BY id DESC").all(ticket) as { id: number; agent: string | null; stage: string }[]);
  return open.find((s) => s.stage === at) ?? open[0] ?? null;
}

export type RunResult = { code: number; stdout: string; script: Script; ms: number; bytes: number; cut: number };

// Runs a live script (never an archived one) in `cwd`, with FACTORY_TICKET, FACTORY_REPO and a fresh T folder
// in its environment, and writes its script_runs row. stdout is capped at `maxKb`; stderr goes straight through.
export function runScript(db: Database | null, o: { name: string; args: string[]; repo?: string | null; cwd: string; maxKb: number; env?: Record<string, string | undefined>; now?: string }): RunResult {
  const env = o.env ?? process.env;
  const script = badSkillName(o.name) ? null : listScripts({ repo: o.repo }).find((s) => s.name === o.name) ?? null;
  if (!script) throw new Error(`no script "${o.name}": looked in .factory/scripts/${o.name} and ~/.factory/scripts/${o.name} (archived scripts don't run; factory script list)`);
  const ticket = env.FACTORY_TICKET && Number.isInteger(Number(env.FACTORY_TICKET)) ? Number(env.FACTORY_TICKET) : null;
  const T = mkdtempSync(join(tmpdir(), "factory-script-"));
  const at = o.now ?? new Date().toISOString();
  const t0 = Date.now();
  let r: ReturnType<typeof Bun.spawnSync>;
  try {
    r = Bun.spawnSync([script.path, ...o.args], { cwd: o.cwd, env: Object.fromEntries(Object.entries({ ...env, ...(ticket !== null ? { FACTORY_TICKET: String(ticket) } : {}), ...(env.FACTORY_REPO ? { FACTORY_REPO: env.FACTORY_REPO } : {}), T }).filter(([, v]) => v !== undefined)), stdin: "inherit", stdout: "pipe", stderr: "inherit" });
  } finally { rmSync(T, { recursive: true, force: true }); }
  const ms = Date.now() - t0;
  const out = Buffer.from(r.stdout ?? []);
  const cap = Math.floor(o.maxKb * 1024);
  const cut = Math.max(0, out.length - cap);
  const stdout = out.subarray(0, cap).toString("utf8") + (cut ? `${out.subarray(0, cap).toString("utf8").endsWith("\n") ? "" : "\n"}[factory script: output cut at ${o.maxKb} KB; ${cut} more bytes not shown]` : "");
  const code = r.exitCode ?? 1;
  if (db) {
    const s = sessionOf(db, ticket, env.FACTORY_AT);
    db.query("INSERT INTO script_runs (script, scope, ticket, session, agent, at, ms, exit, output_bytes, args) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(script.name, script.scope, ticket, s?.id ?? null, env.FACTORY_AGENT ?? s?.agent ?? null, at, ms, code, out.length, JSON.stringify(o.args));
  }
  return { code, stdout, script, ms, bytes: out.length, cut };
}

export type ScriptRun = { id: number; script: string; scope: string; ticket: number | null; session: number | null; agent: string | null; at: string; ms: number; exit: number; output_bytes: number; args: string[] };
export function scriptRuns(db: Database, name: string, limit = 20): ScriptRun[] {
  return (db.query("SELECT * FROM script_runs WHERE script = ? ORDER BY id DESC LIMIT ?").all(name, limit) as any[]).map((r) => ({ ...r, args: JSON.parse(r.args) }));
}

// The lifecycle commands the maintainer runs (docs/scripts-plan.md, "The maintainer"): trial, archive, restore.
const setState = (db: Database, s: Script, state: "trial" | "archived", at: string, request: string | null = null) =>
  db.query("INSERT INTO script_state (script, scope, state, trial_at, request, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(script, scope) DO UPDATE SET state = excluded.state, trial_at = excluded.trial_at, request = excluded.request, updated_at = excluded.updated_at")
    .run(s.name, s.scope, state, state === "trial" ? at : null, request, at);

// The file or folder to move: scripts/<name>, or its folder when the script is <name>/run.
const entryOf = (s: Script) => (s.path.endsWith("/run") && basename(dirname(s.path)) === s.name ? dirname(s.path) : s.path);

// Puts a live script on trial: it must exist, not be archived, and pass validation; a script needs `approved` when
// scripts.auto_create says it waits for the person (needsApproval). trial_at is when its trial starts; request is the ask it answers.
export function trialScript(db: Database, o: { name: string; repo?: string | null; home?: string; request?: string | null; approved?: boolean; autoCreate: AutoCreate; now?: string }): string {
  if (badSkillName(o.name)) throw new Error(`"${o.name}" is not a script name`);
  const s = listScripts({ repo: o.repo, home: o.home }).find((x) => x.name === o.name);
  if (!s) throw new Error(`no live script "${o.name}" (archived ones need factory script restore ${o.name})`);
  if (s.errors.length) throw new Error(`script "${o.name}" does not validate:\n${s.errors.map((e) => `  ${e}`).join("\n")}`);
  if (needsApproval(o.autoCreate, s.effects) && !o.approved) throw new Error(`"${o.name}" has effects: ${s.effects}, and scripts.auto_create is ${o.autoCreate}: only after the person approved it through Overwatch, with --approved`);
  const at = o.now ?? new Date().toISOString();
  setState(db, s, "trial", at, o.request ?? null);
  return `${s.name} [${s.scope}] is on trial from ${at}${o.request ? `, answering request ${o.request}` : ""}`;
}

// The person's "Make live" (the Scripts page, through the maintainer): the script goes live and the decision is recorded
// as theirs. An archived or missing script is refused. The trial's start and request stay as they were.
export function liveScript(db: Database, o: { name: string; repo?: string | null; home?: string; now?: string }): string {
  if (badSkillName(o.name)) throw new Error(`"${o.name}" is not a script name`);
  const s = listScripts({ repo: o.repo, home: o.home, all: true }).find((x) => x.name === o.name);
  if (!s) throw new Error(`no script "${o.name}"`);
  if (s.archived) throw new Error(`"${o.name}" is archived: factory script restore ${o.name} first`);
  if ((db.query("SELECT state FROM script_state WHERE script = ? AND scope = ?").get(s.name, s.scope) as { state: string } | null)?.state === "live") return `${s.name} [${s.scope}] is already live: nothing to do`;
  const at = o.now ?? new Date().toISOString();
  db.query("INSERT INTO script_state (script, scope, state, trial_at, updated_at) VALUES (?, ?, 'live', NULL, ?) ON CONFLICT(script, scope) DO UPDATE SET state = 'live', updated_at = excluded.updated_at").run(s.name, s.scope, at);
  db.query("INSERT INTO script_decisions (script, verdict, why, run, at, ask) VALUES (?, 'promote', 'by the person', NULL, ?, NULL)").run(s.name, at);
  return `${s.name} [${s.scope}] is live`;
}

// Moves a live script into its level's scripts/.archive/ and marks it archived; archiving an archived one changes nothing.
export function archiveScript(db: Database, o: { name: string; repo?: string | null; home?: string; now?: string }): string {
  if (badSkillName(o.name)) throw new Error(`"${o.name}" is not a script name`);
  const all = listScripts({ repo: o.repo, home: o.home, all: true });
  const live = all.find((x) => x.name === o.name && !x.archived);
  if (!live) {
    const old = all.find((x) => x.name === o.name);
    if (!old) throw new Error(`no script "${o.name}"`);
    setState(db, old, "archived", o.now ?? new Date().toISOString());
    return `${o.name} is already archived: nothing to do`;
  }
  const from = entryOf(live);
  const dir = join(dirname(from), ".archive");
  mkdirSync(dir, { recursive: true });
  rmSync(join(dir, o.name), { recursive: true, force: true });
  renameSync(from, join(dir, o.name));
  setState(db, live, "archived", o.now ?? new Date().toISOString());
  return `${o.name} [${live.scope}] moved to ${join(dir, o.name).replace(homedir(), "~")}, archived`;
}

// Moves an archived script back and puts it on trial from now.
export function restoreScript(db: Database, o: { name: string; repo?: string | null; home?: string; now?: string }): string {
  if (badSkillName(o.name)) throw new Error(`"${o.name}" is not a script name`);
  const all = listScripts({ repo: o.repo, home: o.home, all: true });
  const old = all.find((x) => x.name === o.name && x.archived);
  if (!old) throw new Error(all.some((x) => x.name === o.name) ? `"${o.name}" is not archived` : `no script "${o.name}"`);
  const from = entryOf(old);
  const to = join(dirname(dirname(from)), o.name);
  if (existsSync(to)) throw new Error(`cannot restore "${o.name}": ${to.replace(homedir(), "~")} already exists`);
  renameSync(from, to);
  const at = o.now ?? new Date().toISOString();
  setState(db, old, "trial", at);
  return `${o.name} [${old.scope}] restored to ${to.replace(homedir(), "~")}, on trial from ${at}`;
}
