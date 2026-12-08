// `factory validate`: checks every .factory/ file against its kind's shape, one
// line per problem. Unknown keys are errors, so a typo never silently does nothing.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { whyNotTunable } from "./learn.ts";
import { PLACEHOLDERS, templateErrors } from "./prompts.ts";
import { featureErrors } from "./features.ts";
import { exampleFile, FACTORY_AGENTS, isFactoryAgent, loadAgent } from "./agents.ts";
import { skillErrors, skillFileErrors } from "./skills.ts";
import { applySteps } from "./steps.ts";
import { formatErrors } from "./review-format.ts";
import { leadErrors } from "./lead.ts";
import { STRATEGIES } from "./candidates/types.ts";

type Rule =
  | "string" | "number" | "boolean" | "strings" | "any"
  | { enum: string[] }
  | { object: Record<string, Rule>; required?: string[]; open?: boolean }
  | { map: Rule }
  | { list: Rule }
  | { either: [Rule, Rule] }; // the first for a plain value, the second for a map

const str = "string" as const, num = "number" as const, strs = "strings" as const;
const open = { object: {}, open: true };
const gate = { enum: ["human", "auto"] };
// away: in factory.yaml and in the account's config.yaml (daemon/away.ts).
const AWAY: Rule = { object: { blueprints: strs, budget: str, review_rounds: num, never: strs, min_agreement: num } };
// cloud: in factory.yaml and in the account's config.yaml (daemon/sleep.ts).
// scripts: in factory.yaml and in the account's config.yaml (daemon/scripts.ts).
const SCRIPTS: Rule = { object: { enabled: "boolean", nudge: "boolean", max_output_kb: num, brief_max: num, min_tickets: num, trial_tickets: num, min_adoption: num, max_error_rate: num, archive_unused_after: num, auto_create: { enum: ["off", "read", "all"] }, write_needs_approval: "boolean", candidate_strategies: strs, candidate_days: num, candidate_limit: num, heavy_kb: num, scripter: { object: { max_per_tick: num, model: str } } } };
const CLOUD: Rule = { object: { on_sleep: { enum: ["move", "off"] } } };
// artifacts: in factory.yaml and in the account's config.yaml (daemon/artifacts.ts).
export const PUBLISHABLE = ["INTENT.md", "SLICES.md", "PR.md", "HANDOFF.md", "STORY.md"];
const ARTIFACTS: Rule = { object: { as: { enum: ["artifact", "doc", "off"] }, publish: { list: { enum: PUBLISHABLE } } } };
// review.levels: what a PR at each risk level gets (daemon/review-post.ts).
const LEVEL: Rule = { object: { output: { enum: ["pending", "submit"] } } };
const REVIEW_LEVELS: Rule = { object: { low: LEVEL, medium: LEVEL, high: LEVEL } };
const TICKET_SOURCE = { enum: ["github", "linear", "local"] };
const LEARN_TARGETS = ["cost_per_pr", "time_to_pr", "interactions_per_pr", "review_rounds_per_pr", "tool_calls_per_pr", "ci_pass_rate"];

// What a stage runs. A shared step (steps/<name>.yaml, daemon/steps.ts) holds the same fields
// and a description; a stage naming it with `step:` keeps the graph and may override any field.
const WORK = {
  agent: str, prompt: str, check: { enum: ["evidence", "tests", "lint", "factory"] }, output: str,
  max_retries: num, per: { enum: ["ticket", "slice"] }, requires: str, template: str, gate,
} satisfies Record<string, Rule>;
const SPAWN: Rule = { enum: ["allow", "deny"] }; // may an agent at this stage run factory new --from
// `label`: the text the page shows for the stage (a button or step, "Publish v1.8.0"); `irreversible`:
// the stage does something that can't be undone (the page says so; the daemon doesn't act on it yet).
// `parallel`: a group stage. Its branches (stages of their own) run at once; the group's next
// and on_fail apply once every branch is over (runner.ts startGroup).
const STAGE: Rule = { object: { step: str, ...WORK, spawn: SPAWN, next: strs, on_fail: str, parallel: strs, label: str, irreversible: "boolean", stages: "any" } };

export const KINDS: Record<string, Rule> = {
  factory: {
    required: ["name"],
    object: {
      name: str, repos: strs, cross_check: str, tickets: { either: [TICKET_SOURCE, { object: { source: TICKET_SOURCE, split: gate } }] },
      queue: { object: { github_project: str, column: str, assignee: str } },
      grooming: { object: { agent: str, blueprints: strs, questions: strs, product_owner: str, max_starts: num, start: { enum: ["auto", "manual"] } } },
      max_running: num, max_spawned: num, defaults: { object: { harness: str, model: str, effort: str } },
      budget: { object: { per_ticket: open, per_day: open, headroom: num, floor: "any", learning: "any", scripts: "any", show_cost: str, warn_at: "any" } }, plan: { object: { pause_at: "any", warn_at: "any" } }, learn: { object: { target: { enum: LEARN_TARGETS }, quality_floor: { object: { ci_pass_rate: num, first_try: num, max_revert_rate: num } }, tunable: strs, arms: open, warmup_tickets: num, pause_above: "any", promote_after: num, review_every: num, retire_after: num, memory_max_kb: num, memory_declined_days: num } }, review: { object: { pushbacks: num, judge_model: str, round_budget: "any", gate, queue: strs, never_low_risk: strs, blueprint: str, agent: str, auto_start: "boolean", concurrency: num, story: { enum: ["artifact", "off"] }, budget: "any", levels: REVIEW_LEVELS, format: str }, open: true }, away: AWAY, cloud: CLOUD, artifacts: ARTIFACTS, scripts: SCRIPTS, maintainer: { object: { gate } },
      attention: { object: { review_minutes_per_day: num } }, // the Reviews tab's line: your review minutes a day
      verify: { object: { features: str } }, memory: { object: { chunk_days: num } },
      ready: strs, quality_floor: strs, hard_stops: strs, merge: gate, merge_method: { enum: ["squash", "merge", "rebase"] }, pr: { object: { draft: "boolean" } }, ticket_lead: { object: { enabled: "any", mode: "any", keep: "any", sleep_minutes: "any", idle_minutes: num, escalate: "any", lead_cap: "any" } }, recovery: { object: { enabled: "any", idle_minutes: num, max_attempts: num, actions: strs, budget: { object: { done_percent: num, factor: num, ceiling: "any" } } } }, secrets: { map: "any" }, mcp: "any",
      V2_UI: "boolean", // the V2 UI gate (account.ts v2UI), over the account's
      V2_SIDEBAR: "boolean", // the v2 sidebar gate (account.ts v2Sidebar), over the account's
    },
  },
  blueprint: { required: ["name", "start", "stages"], object: { name: str, description: str, orchestrator: str, spawn: SPAWN, start: str, stages: { map: STAGE } } },
  step: { required: ["description"], object: { description: str, ...WORK } },
  agent: {
    object: {
      // overwatch, babysit, maintain and learn are the factory agents' roles (agents.ts).
      role: { enum: ["orchestrator", "triage", "spec", "plan", "build", "review", "verify", "scorer", "peer-review", "maintain", "overwatch", "babysit", "learn", "script"] },
      territory: str, // one line: what only this agent acts on, for every brief's neighbour map
      harness: str, model: str, effort: str, from: str, tools: strs, mcp: strs, skills: strs, context: strs,
    },
  },
  trigger: {
    required: ["on", "blueprint"],
    object: { on: { enum: ["manual", "project_ready", "pr_review_comment", "schedule"] }, filter: open, blueprint: str, concurrency: num, schedule: str, every: str, run: { enum: ["ticket", "health"] }, setup: strs, enabled: "boolean" },
  },
  benchmark: {
    required: ["target", "variants"],
    object: {
      target: { object: { stage: str, blueprint: str } }, size: { enum: ["smoke", "mini", "full"] },
      tasks: { object: { from: { enum: ["merged-prs"] }, repo: str, pick: num, holdout: { enum: ["tests-added-by-pr"] } } },
      variants: { list: { object: { name: str, set: { map: "any" } }, required: ["name"] } },
      score: { list: { enum: ["holdout_pass", "cost_usd", "minutes", "diff_lines"] } },
      limits: { object: { max_usd: num, max_tokens: num, parallel: num } }, schedule: str,
    },
  },
};

// <FACTORY_HOME>/config.yaml, the account-wide layer (daemon/account.ts).
export const ACCOUNT: Rule = {
  object: {
    plan: { object: { limits: { object: { five_hour: "any", week: "any" } }, pause_at: "any" } },
    budget: { object: { per_day: { object: { input: "any", output: "any" } } } },
    away: AWAY,
    cloud: CLOUD,
    artifacts: ARTIFACTS,
    scripts: SCRIPTS,
    profile: { object: { taste: strs, rules: strs } },
    claude: { object: { path: str } }, // which claude every session runs (claude-bin.ts)
    editors: { object: { default: str, commands: { map: str } } }, // Open in IDE (editors.ts)
    V2_UI: "boolean", // the V2 UI gate, for every factory unless its factory.yaml says otherwise
    V2_SIDEBAR: "boolean", // the v2 sidebar gate, the same shape
  },
};

export function validateAccount(text: string): string[] {
  let doc: unknown;
  try { doc = Bun.YAML.parse(text); } catch (e) { return [`YAML: ${(e as Error).message.split("\n")[0]}`]; }
  const errors = duplicateKeys(text);
  if (doc != null) check(doc, ACCOUNT, "", errors);
  awayRange(doc, errors);
  scriptsRange(doc, errors);
  return errors;
}

// scripts.max_output_kb: a positive number of kilobytes. scripts.brief_max: a whole number, 0 or more.
function scriptsRange(doc: unknown, errors: string[]) {
  const kb = (doc as any)?.scripts?.max_output_kb;
  if (typeof kb === "number" && !(kb > 0)) errors.push("scripts.max_output_kb: kilobytes of output kept per run, above 0 (default 16)");
  const max = (doc as any)?.scripts?.brief_max;
  if (max !== undefined && !(Number.isInteger(max) && max >= 0)) errors.push("scripts.brief_max: scripts listed in an agent's brief, a whole number from 0 (default 5)");
  const sc = (doc as any)?.scripts ?? {};
  for (const [k, d] of [["min_tickets", 2], ["trial_tickets", 10], ["archive_unused_after", 20]] as const)
    if (sc[k] !== undefined && !(Number.isInteger(sc[k]) && sc[k] >= 0)) errors.push(`scripts.${k}: tickets, a whole number from 0 (default ${d})`);
  for (const [k, d] of [["candidate_days", 30], ["candidate_limit", 12]] as const)
    if (sc[k] !== undefined && !(Number.isInteger(sc[k]) && sc[k] >= 1)) errors.push(`scripts.${k}: a whole number from 1 (default ${d})`);
  const bad = Array.isArray(sc.candidate_strategies) ? sc.candidate_strategies.filter((s: unknown) => !(STRATEGIES as readonly unknown[]).includes(s)) : [];
  if (bad.length) errors.push(`scripts.candidate_strategies: unknown ${bad.join(", ")}; known: ${STRATEGIES.join(", ")} (default all)`);
  if (sc.heavy_kb !== undefined && !(typeof sc.heavy_kb === "number" && sc.heavy_kb > 0)) errors.push("scripts.heavy_kb: kilobytes of output that make a call heavy, above 0 (default 20)");
  const mpt = sc.scripter?.max_per_tick;
  if (mpt !== undefined && !(Number.isInteger(mpt) && mpt >= 1)) errors.push("scripts.scripter.max_per_tick: scripter jobs run in one tick, a whole number from 1 (default 1)");
  for (const [k, d] of [["min_adoption", 0.5], ["max_error_rate", 0.05]] as const)
    if (typeof sc[k] === "number" && !(sc[k] >= 0 && sc[k] <= 1)) errors.push(`scripts.${k}: a share from 0 to 1 (default ${d})`);
}

// A share, so 85 (meaning 85%) can't quietly close the gate for good.
function awayRange(doc: unknown, errors: string[]) {
  const m = (doc as any)?.away?.min_agreement;
  if (typeof m === "number" && (m < 0 || m > 1)) errors.push("away.min_agreement: a share from 0 to 1, like 0.85 (0 turns the agreement gate off)");
}

// `every: 30m | 6h | 1d`, in milliseconds; null when it isn't that.
export function parseEvery(v: unknown): number | null {
  const m = typeof v === "string" ? v.trim().match(/^(\d+)([mhd])$/) : null;
  return m && Number(m[1]) > 0 ? Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "m" | "h" | "d"] : null;
}

// A benchmark's `schedule:` in milliseconds: hourly, daily, weekly, or the triggers' 30m / 6h / 1d.
export function parseSchedule(v: unknown): number | null {
  const named = ({ hourly: 3_600_000, daily: 86_400_000, weekly: 7 * 86_400_000 } as Record<string, number>)[String(v).trim()];
  return named ?? parseEvery(v);
}

// Where a variant's `set:` path may start: agents.<name>.<key>, factory.<key>…, blueprints.<name>.…
export const SET_HEADS = ["agents", "factory", "blueprints"];
const AGENT_KEYS = Object.keys((KINDS.agent as { object: object }).object);

const kindOf = (path: string) =>
  path === "factory.yaml" ? "factory"
  : path === "blueprint.yaml" || /^blueprints\/[^/]+\.ya?ml$/.test(path) ? "blueprint"
  : /^steps\/[^/]+\.ya?ml$/.test(path) ? "step"
  : /^agents\/[^/]+\.md$/.test(path) ? "agent"
  : /^prompts\/[^/]+\.md$/.test(path) ? "prompt"
  : /^triggers\/[^/]+\.ya?ml$/.test(path) ? "trigger"
  : /^benchmarks\/[^/]+\.ya?ml$/.test(path) ? "benchmark"
  : /^features\/[^/]+\.md$/.test(path) ? "feature"
  : path === "review-format.md" ? "review-format"
  : /^skills\/[^/]+\/SKILL\.md$/.test(path) ? "skill"
  : /^skills\/[^/]+\/./.test(path) ? "skill-file" // a skill's scripts and references: Claude Code's to read
  : null;

const typeName = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "a list" : typeof v === "object" ? "a map" : typeof v);

function check(v: unknown, rule: Rule, at: string, errors: string[]) {
  const bad = (want: string) => errors.push(`${at}: expected ${want}, got ${typeName(v)}`);
  if (rule === "any") return;
  if (typeof rule === "object" && "either" in rule) return check(v, rule.either[typeof v === "object" && v !== null && !Array.isArray(v) ? 1 : 0], at, errors);
  if (rule === "string") return typeof v === "string" || bad("text");
  if (rule === "number") return typeof v === "number" || bad("a number");
  if (rule === "boolean") return typeof v === "boolean" || bad("true or false");
  if (rule === "strings") return (Array.isArray(v) && v.every((x) => typeof x === "string")) || bad("a list of text");
  if ("enum" in rule) return rule.enum.includes(v as string) || errors.push(`${at}: "${v}" is not one of ${rule.enum.join(", ")}`);
  if ("list" in rule) {
    if (!Array.isArray(v)) return bad("a list");
    return v.forEach((x, i) => check(x, rule.list, `${at}[${i}]`, errors));
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return bad("a map");
  const o = v as Record<string, unknown>;
  if ("map" in rule) return Object.entries(o).forEach(([k, x]) => check(x, rule.map, `${at}.${k}`, errors));
  for (const k of rule.required ?? []) if (!(k in o)) errors.push(`${at || "file"}: missing ${k}`);
  for (const [k, x] of Object.entries(o)) {
    if (k in rule.object) check(x, rule.object[k], at ? `${at}.${k}` : k, errors);
    else if (!rule.open) errors.push(`${at ? `${at}.` : ""}${k}: unknown key (allowed: ${Object.keys(rule.object).join(", ")})`);
  }
}

// A blueprint's stages must name each other: start, next and on_fail. A stage id is
// lowercase: the ticket keeps the stage it is in lowercased (enterStage), and the runner
// looks the stage up by that, so `writeSpec` would leave its ticket stuck after the stage.
function blueprintRefs(b: any, errors: string[]) {
  const ids = new Set(Object.keys(b?.stages ?? {}));
  for (const id of ids) if (id !== id.toLowerCase()) errors.push(`stages.${id}: a stage id is lowercase (${id.toLowerCase()})`);
  if (b?.start && !ids.has(b.start)) errors.push(`start: no stage "${b.start}"`);
  for (const [id, s] of Object.entries<any>(b?.stages ?? {})) {
    for (const n of s?.next ?? []) if (n !== "end" && !ids.has(n)) errors.push(`stages.${id}.next: no stage "${n}"`);
    if (s?.on_fail && !ids.has(s.on_fail)) errors.push(`stages.${id}.on_fail: no stage "${s.on_fail}"`);
    if (typeof s?.label === "string" && !s.label.trim()) errors.push(`stages.${id}.label: text for the page's button or step, like "Publish v1.8.0" (or remove it)`);
  }
  parallelRefs(b?.stages ?? {}, ids, errors);
}

// A group runs its branches and does no work itself; a branch is one stage of work whose way
// on is the group's: the runner never follows a branch's own next or on_fail.
function parallelRefs(stages: Record<string, any>, ids: Set<string>, errors: string[]) {
  const owner = new Map<string, string>();
  for (const [id, s] of Object.entries<any>(stages)) {
    if (!Array.isArray(s?.parallel)) continue;
    const at = `stages.${id}.parallel`;
    if (s.parallel.length < 2) errors.push(`${at}: a group runs two or more branches`);
    const work = Object.keys(WORK).filter((k) => s[k] != null);
    if (s.step || work.length) errors.push(`stages.${id}: a group runs its branches and does no work itself (remove ${[...(s.step ? ["step"] : []), ...work].join(", ")})`);
    if (!s.next?.length) errors.push(`stages.${id}.next: a group says where the ticket goes once every branch passes`);
    for (const n of s.parallel) {
      if (n === "end" || n === id || !ids.has(n)) { errors.push(`${at}: no stage "${n}"`); continue; }
      if (owner.has(n)) errors.push(`${at}: ${n} is a branch of ${owner.get(n)} already`);
      owner.set(n, id);
      const br = stages[n];
      if (Array.isArray(br?.parallel)) errors.push(`${at}: ${n} is a group; a branch is one stage`);
      else if (!br?.agent && !br?.check && !br?.step) errors.push(`stages.${n}: a branch runs an agent or a check (agent, check or step)`);
      for (const k of ["next", "on_fail", "gate", "requires"]) if (br?.[k] != null) errors.push(`stages.${n}.${k}: ${n} is a branch of ${id}; ${k === "next" || k === "on_fail" ? `the group's ${k} applies` : `a branch can't have a ${k}`}`);
      if (br?.per === "slice") errors.push(`stages.${n}.per: a branch runs once; slices run one at a time`);
    }
  }
}

// YAML keeps the last of two equal keys and drops the first without a word.
export function duplicateKeys(text: string): string[] {
  const errors: string[] = [];
  const scopes: { indent: number; keys: Set<string> }[] = [];
  text.split("\n").forEach((line, i) => {
    const m = line.match(/^(\s*)(- )?([A-Za-z_][\w.-]*):(\s|$)/);
    if (!m || line.trimStart().startsWith("#")) return;
    const indent = m[1].length + (m[2] ? 2 : 0);
    while (scopes.length && scopes.at(-1)!.indent > indent) scopes.pop();
    if (m[2] || !scopes.length || scopes.at(-1)!.indent < indent) scopes.push({ indent, keys: new Set() });
    const keys = scopes.at(-1)!.keys;
    if (keys.has(m[3])) errors.push(`line ${i + 1}: ${m[3]} appears twice; YAML would keep only this one`);
    keys.add(m[3]);
  });
  return errors;
}

export function validateFile(path: string, text: string): string[] {
  const kind = kindOf(path);
  if (!kind) return [`not a .factory file kind (factory.yaml, blueprints/, steps/, agents/, prompts/, triggers/, benchmarks/, features/, skills/<name>/SKILL.md)`];
  if (kind === "skill") return skillFileErrors(text);
  if (kind === "skill-file") return [];
  if (kind === "review-format") return formatErrors(text);
  // flow-stack's feature map, copied by the migration (daemon/features.ts).
  if (kind === "feature") return featureErrors(text, path.slice("features/".length));
  if (kind === "prompt") {
    const name = path.slice("prompts/".length, -".md".length);
    return [...(text.trim() ? [] : ["prompt: the file is empty"]), ...templateErrors(name, text)];
  }
  let doc: unknown;
  try {
    if (kind === "agent") {
      const m = text.match(/^---\n([\s\S]*?)\n---\n/);
      if (!m) return ["agent: needs a YAML header between --- lines, then the prompt"];
      doc = Bun.YAML.parse(m[1]);
      if (!text.slice(m[0].length).trim()) return ["agent: the prompt after the header is empty"];
    } else doc = Bun.YAML.parse(text);
  } catch (e) {
    return [`YAML: ${(e as Error).message.split("\n")[0]}`];
  }
  const errors: string[] = duplicateKeys(kind === "agent" ? text.split(/\n---\n/)[0] : text);
  check(doc, KINDS[kind], "", errors);
  if (kind === "agent" && !(doc as any)?.role && !(doc as any)?.from) errors.push("file: needs role, or from another agent");
  if (kind === "blueprint") blueprintRefs(doc, errors);
  if (kind === "factory") {
    // The learner may only move settings; what steers the work stays yours.
    const tunable = (doc as any)?.learn?.tunable;
    if (Array.isArray(tunable)) for (const k of tunable) {
      const why = typeof k === "string" ? whyNotTunable(k) : null;
      if (why) errors.push(`learn.tunable: ${k} ${why}`);
    }
    // learn.arms: the values an experiment tries for a tunable setting (experiments.ts).
    const arms = (doc as any)?.learn?.arms;
    if (arms && typeof arms === "object") for (const [k, v] of Object.entries(arms)) {
      if (!Array.isArray(tunable) || !tunable.includes(k)) errors.push(`learn.arms.${k}: not in learn.tunable`);
      if (!Array.isArray(v) || v.length < 1) errors.push(`learn.arms.${k}: a list of values to try`);
    }
    scriptsRange(doc, errors);
    const rb = (doc as any)?.review?.round_budget;
    if (rb !== undefined && !/^\s*(\d+(\.\d+)?\s*%|\d+(\.\d+)?\s*[kKmM]?(\s*\/\s*\d+(\.\d+)?\s*[kKmM]?)?)\s*$/.test(String(rb)))
      errors.push("review.round_budget: a share of the ticket's budget (25%) or tokens (200k, or 200k/20k for input/output)");
    const fl = (doc as any)?.budget?.floor;
    if (fl !== undefined && !/^\s*\d+(\.\d+)?\s*%?\s*$/.test(String(fl)))
      errors.push("budget.floor: a share of budget.per_ticket, like 50% or 0.5");
    for (const k of ["budget", "plan"]) {
      const w = (doc as any)?.[k]?.warn_at;
      if (w !== undefined && !(parseFloat(String(w)) > 0 && parseFloat(String(w)) <= 100)) errors.push(`${k}.warn_at: a share more than 0 up to 100%, like 80% or 0.8`);
    }
    awayRange(doc, errors);
    errors.push(...leadErrors(doc), ...recoveryErrors(doc));
  }
  if (kind === "trigger") {
    const t = doc as any;
    if (t?.on === "schedule" && parseEvery(t.every) === null) errors.push("every: a schedule trigger needs every: 30m, 6h or 1d");
    if (t?.on === "manual" && t?.every !== undefined) errors.push("every: a manual trigger doesn't poll");
    if (t?.on !== "schedule" && t?.on !== "manual" && t?.every !== undefined && parseEvery(t.every) === null) errors.push("every: how often it polls GitHub, in whole minutes or more: 2m, 5m or 1h");
    if (t?.run === "health" && !["schedule", "manual"].includes(t?.on)) errors.push("run: health runs on: schedule (or on: manual, by factory health only)");
    if (t?.run !== "health" && t?.setup !== undefined) errors.push("setup: only a run: health trigger has it");
  }
  if (kind === "benchmark") benchmarkRefs(doc, errors);
  return errors;
}

function benchmarkRefs(b: any, errors: string[]) {
  const t = b?.target;
  if (t && typeof t === "object" && !t.stage === !t.blueprint) errors.push("target: name exactly one of stage or blueprint");
  if (b?.schedule !== undefined && parseSchedule(b.schedule) === null) errors.push("schedule: hourly, daily, weekly, or 30m, 6h, 1d");
  const seen = new Set<string>();
  (Array.isArray(b?.variants) ? b.variants : []).forEach((v: any, i: number) => {
    if (seen.has(v?.name)) errors.push(`variants[${i}].name: "${v.name}" is used twice`);
    seen.add(v?.name);
    for (const path of Object.keys(v?.set ?? {})) {
      const parts = path.split(".");
      if (!SET_HEADS.includes(parts[0]) || parts.length < (parts[0] === "factory" ? 2 : 3))
        errors.push(`variants[${i}].set.${path}: use a dotted path like agents.builder.model, factory.defaults.model or blueprints.feature.stages.verify.max_retries`);
      else if (parts[0] === "agents" && !AGENT_KEYS.includes(parts[2]))
        errors.push(`variants[${i}].set.${path}: agents have no ${parts[2]} (allowed: ${AGENT_KEYS.join(", ")})`);
    }
  });
}

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

// Names that point at other files: a stage's agent and prompt, a blueprint's orchestrator, the
// grooming agent and the blueprints it may pick, a trigger's blueprint. A name with
// no file would break the first run, so it fails here for every user's factory.
function danglingNames(dir: string, paths: string[]): Record<string, string[]> {
  const base = (p: string, folder: string) => p.startsWith(`${folder}/`) ? p.slice(folder.length + 1).replace(/\.(md|ya?ml)$/, "") : null;
  // A factory agent (the maintainer, say) is there for every repo, with or without a file here.
  const agents = new Set([...paths.map((p) => base(p, "agents")).filter(Boolean), ...FACTORY_AGENTS]);
  const blueprints = new Set(paths.map((p) => base(p, "blueprints")).filter(Boolean));
  const prompts = new Set([...paths.map((p) => base(p, "prompts")).filter(Boolean), "stage"]); // stage.md is built in
  const parse = (p: string) => { try { return Bun.YAML.parse(readFileSync(join(dir, p), "utf8")) as any; } catch { return null; } };
  const out: Record<string, string[]> = {};
  const add = (p: string, e: string) => (out[p] ??= []).push(e);
  // A missing agent the example library has: say where to copy it from (agents.ts).
  const noAgent = (n: string) => {
    const ex = exampleFile(n);
    return `no file agents/${n}.md${ex ? `; the example library has one: copy it from ${ex.label.replace(/ \(shipped\)$/, "")}${ex.label.startsWith("~") ? "" : " in the factory's repo"}, or ask Overwatch` : ""}`;
  };
  for (const p of paths) {
    if (kindOf(p) === "blueprint") {
      const b = parse(p);
      if (typeof b?.orchestrator === "string" && !agents.has(b.orchestrator)) add(p, `orchestrator: ${noAgent(b.orchestrator)}`);
      // A stage's shared step: the repo's steps/, then the account's (steps.ts). Its fields count as the stage's.
      const raw = b?.stages && typeof b.stages === "object" ? b.stages : {};
      const stages = applySteps(raw, dirname(dir), (id, e) => add(p, `stages.${id}.step: ${e}`));
      const from = (id: string, k: string) => typeof raw[id]?.step === "string" && raw[id]?.[k] === undefined ? ` (from step ${raw[id].step})` : "";
      for (const [id, s] of Object.entries<any>(stages))
        if (typeof s?.agent === "string" && !agents.has(s.agent)) add(p, `stages.${id}.agent: ${noAgent(s.agent)}${from(id, "agent")}`);
      // An agent stage with an output file: its agent must be able to Write it and Bash `factory stage-done`.
      for (const [id, s] of Object.entries<any>(stages)) {
        if (typeof s?.agent !== "string" || typeof s?.output !== "string") continue;
        let tools: unknown;
        try { const m = readFileSync(join(dir, `agents/${s.agent}.md`), "utf8").match(/^---\n([\s\S]*?)\n---\n/); tools = m ? Bun.YAML.parse(m[1])?.tools : undefined; } catch {}
        const miss = Array.isArray(tools) ? ["Write", "Bash"].filter((t) => !tools.includes(t)) : [];
        if (miss.length) add(p, `stages.${id}.agent: ${s.agent} lists tools without ${miss.join(" and ")}, so it can't save ${s.output} and run factory stage-done`);
      }
      for (const [id, s] of Object.entries<any>(stages))
        if (typeof s?.prompt !== "string") continue;
        else if (s.prompt !== "stage" && s.prompt in PLACEHOLDERS) add(p, `stages.${id}.prompt: ${s.prompt} is not a stage template (it is for ${s.prompt === "groom" ? "grooming" : s.prompt === "handoff" ? "handoffs" : "overwatch"})${from(id, "prompt")}`);
        else if (!prompts.has(s.prompt)) add(p, `stages.${id}.prompt: no file prompts/${s.prompt}.md${from(id, "prompt")}`);
    } else if (p === "factory.yaml") {
      const g = parse(p)?.grooming;
      if (typeof g?.agent === "string" && !agents.has(g.agent)) add(p, `grooming.agent: ${noAgent(g.agent)}`);
      for (const n of Array.isArray(g?.blueprints) ? g.blueprints : []) if (!blueprints.has(n)) add(p, `grooming.blueprints: no file blueprints/${n}.yaml`);
    } else if (kindOf(p) === "trigger") {
      const n = parse(p)?.blueprint;
      if (typeof n === "string" && !blueprints.has(n)) add(p, `blueprint: no file blueprints/${n}.yaml`);
    }
  }
  return out;
}

// An agent file's listed skills that don't exist for it: in `repo`'s .factory/skills/, else
// ~/.factory/skills/. A factory agent or an example passes no repo (skills.ts).
export function agentSkillErrors(text: string, repo: string | null): string[] {
  const m = text.match(/^---\n([\s\S]*?)\n---\n/);
  let doc: any = null;
  try { doc = m ? Bun.YAML.parse(m[1]) : null; } catch { return []; } // the schema check reports it
  return skillErrors(doc?.skills, [repo]);
}

export function validateDir(dir: string) {
  const paths = files(dir)
    .map((p) => relative(dir, p))
    .filter((p) => !p.split("/").some((part) => part.startsWith(".")))
    .sort();
  const dangling = danglingNames(dir, paths);
  return paths.map((path) => {
    const text = readFileSync(join(dir, path), "utf8");
    const skills = kindOf(path) === "agent" ? agentSkillErrors(text, dirname(dir)) : [];
    const r: { path: string; errors: string[]; warnings?: string[]; off?: true } = { path, errors: [...validateFile(path, text), ...(dangling[path] ?? []), ...skills] };
    if (kindOf(path) === "trigger" && triggerOff(text)) r.off = true; // `factory validate` prints it "(off)"
    const w = [warningOf(path), ...gateWarnings(path, join(dir, path))].filter((x): x is string => !!x);
    if (w.length) r.warnings = w;
    return r;
  });
}

// A trigger file with `enabled: false`: valid, and never fires (triggers.ts).
function triggerOff(text: string) {
  try { return (Bun.YAML.parse(text) as any)?.enabled === false; } catch { return false; }
}

// A gate turned to auto: it passes without you, and for the merge gate the factory merges the PR
// itself. Never refused, always said (plan: Every gate is yours to set).
export function gateWarnings(path: string, file: string): string[] {
  const kind = kindOf(path);
  if (kind !== "blueprint" && kind !== "factory") return [];
  let doc: any;
  try { doc = Bun.YAML.parse(readFileSync(file, "utf8")); } catch { return []; }
  if (kind === "factory") return [...(doc?.maintainer?.gate != null ? ["maintainer.gate is ignored: the maintainer edits the factory's files in place, with backups, and has no PR to gate. Remove it"] : []), ...scriptsDeprecations(doc)];
  // A gate set by a shared step counts too; the repo is the folder above .factory/ (steps.ts).
  const repo = dirname(file.endsWith(path) ? file.slice(0, -path.length - 1) : dirname(file));
  const stages = applySteps(doc?.stages && typeof doc.stages === "object" ? doc.stages : {}, repo, () => {});
  return [...Object.entries<any>(stages).filter(([, s]) => s?.gate === "auto")
    .map(([id]) => `stages.${id}.gate is auto: this stage passes without you${(stages[id].next ?? []).every((n: string) => n === "end") ? ", and ready PRs of this blueprint merge themselves" : ""}. Check this blueprint's revert rate on Home`),
    ...parallelWarnings(stages, repo)];
}

// scripts.write_needs_approval still works when scripts.auto_create is unset; `factory validate` says to move to auto_create.
export function scriptsDeprecations(doc: any): string[] {
  return doc?.scripts?.write_needs_approval !== undefined ? ["scripts.write_needs_approval is deprecated: use scripts.auto_create (off, read or all); false is all, true is read"] : [];
}

export function accountDeprecations(text: string): string[] {
  try { return scriptsDeprecations(Bun.YAML.parse(text)); } catch { return []; }
}

// Branches share the ticket's one worktree: two that build can edit the same files at once.
function parallelWarnings(stages: Record<string, any>, repo: string) {
  const role = (agent?: string) => { try { return agent ? loadAgent([repo], agent)?.role : undefined; } catch { return undefined; } };
  return Object.entries<any>(stages).flatMap(([id, s]) => {
    const builders = (Array.isArray(s?.parallel) ? s.parallel : []).filter((n: string) => role(stages[n]?.agent) === "build");
    return builders.length > 1 ? [`stages.${id}: ${builders.join(" and ")} build in parallel in the same worktree and can overwrite each other's edits; keep one builder per group`] : [];
  });
}

// Files that pass but do nothing: a repo's copy of a factory agent, of a global agent's template, or of the retired maintainer blueprint.
function warningOf(path: string) {
  if (path === "blueprints/factory.yaml") return "ignored: requests to the maintainer no longer run as tickets on this blueprint; delete the file";
  const global = path.match(/^prompts\/(overwatch|maintainer)\.md$/)?.[1];
  if (global) return `ignored: ${global === "overwatch" ? "Overwatch" : "the maintainer"} is one for every repo and uses the built-in template; change ~/.factory/agents/${global}.md instead (through the maintainer)`;
  const name = path.match(/^agents\/([^/]+)\.md$/)?.[1];
  return name && isFactoryAgent(name) ? `ignored: ${name} is a factory agent, one for every repo; change ~/.factory/agents/${name}.md instead (through the maintainer)` : null;
}

// For factory validate: the recovery errors the shape rules can't say.
export function recoveryErrors(doc: any): string[] {
  const c = doc?.recovery;
  if (!c || typeof c !== "object") return [];
  const errors: string[] = [];
  if (c.enabled !== undefined && ![true, false, "on", "off"].includes(c.enabled)) errors.push("recovery.enabled: on or off");
  if (c.idle_minutes !== undefined && !(typeof c.idle_minutes === "number" && c.idle_minutes > 0)) errors.push("recovery.idle_minutes: minutes, more than 0");
  if (c.max_attempts !== undefined && !(Number.isInteger(c.max_attempts) && c.max_attempts > 0)) errors.push("recovery.max_attempts: a whole number, 1 or more");
  if (c.actions !== undefined && !(Array.isArray(c.actions) && c.actions.every((a: unknown) => typeof a === "string"))) errors.push("recovery.actions: a list of strings");
  return errors;
}
