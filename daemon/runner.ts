// The graph runner's first half: a ticket gets its own worktree (a Herdr worktree
// space when the app runs), enters its blueprint's first stage, and that stage's
// agent starts in a tab there, or in a free-floating herdr-core terminal.
import { staleEvidence } from "./recover.ts";
import type { Database } from "bun:sqlite";
import { giveAccess, withSkillsLine } from "./skills.ts";
import { checkAccess, degraded, recordProblem } from "./problems.ts";
import { appendFileSync, existsSync, readFileSync, mkdirSync, statSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { validateFile } from "./validate.ts";
import { enterStage } from "./ticket.ts";
import { closesIssue, openPr, prBody, prText, readyRules, ruleLine, rulesPass, VERDICT_OF_ROLE, type VerdictKind } from "./ready.ts";
import { closeSpace, openAgent, openTab, toolPath, withFactory, worktreePath } from "./herdr.ts";
import { answerQuestions, finishGrooming } from "./groom.ts";
import { commentGate } from "./comments.ts";
import { getMeta, mergeOrder, repoOf, setMeta, setWork, ticketRepos } from "./db.ts";
import { budgetCap, forbiddenTouched } from "./away.ts";
import { leadDrives } from "./lead.ts";
import { STOPS, guardSettings, hardStopLog, takeHardStop } from "./guard.ts";
import { withHandoffHook } from "./handoff-hook.ts";
import { budgetUse, roundUse, startHold } from "./budget.ts";
import { isReview, reviewEnds, reviewStageDone, storyPolicy, withReviewAgent } from "./review-run.ts";
import { profileText, readAccount } from "./account.ts";
import { briefScripts, listedScripts, scriptsConfig } from "./scripts.ts";
import { recordListings } from "./scriptstats.ts";
import { DEFAULT_MODEL, pinModel } from "./models.ts";
import { lessonsFor, settingOf, snapshotSettings, ticketPaths } from "./learn.ts";
import { memoryBlock, remember } from "./memory.ts";
import { outcomesBlock } from "./review-outcomes.ts";
import { recordOutcome, startExperiments } from "./experiments.ts";
import { closeRound, latestBrief } from "./round.ts";
import { loadPrompt, render } from "./prompts.ts";
import { applySteps } from "./steps.ts";
import { finishSlice, readSlices, sliceInHand } from "./slices.ts";
import { childrenOf, decideSplit, pendingParts, splitGate } from "./split.ts";
import { chooseNext } from "./orchestrate.ts";
import { readFeatures, touched } from "./features.ts";
import { resolveClaude } from "./claude-bin.ts";
import { artifactPolicy, publishGap, publishStep, sharedLine, sharedLinks } from "./artifacts.ts";
import { agentRepos, factoryMap, loadAgent, type AgentRepos } from "./agents.ts";
import { briefNotes, deliveredInBrief, notesForBrief } from "./ask.ts";
import { classify, EVIDENCE_OF, fileRepair, repairs, type CheckResult } from "./broken.ts";
import { factoryChanges, LOCAL_REASON } from "./local.ts";
import { emit } from "./events.ts";
import { claudeSession, endSessions, journal, journalSessionStart } from "./journal.ts";
import { digestBlock, writeMemoryFile } from "./digest.ts";
import { closeChat } from "./chat.ts";

export type Run = (argv: string[], cwd?: string) => { code: number; out: string };
// change() (cli.ts) sets this while it holds the write lock: a command first commits what the change
// wrote so far, so git, gh, hc and npm test never run with the lock held, and it takes the lock again after.
export const lockHook: { release: (() => () => void) | null } = { release: null };

// For tests: a run that throws when a command would start with a write transaction open.
export const guardRun = (db: { inTransaction: boolean }, run: Run): Run => (argv, cwd) => {
  if (db.inTransaction) throw new Error(`command ran while a write transaction is open: ${argv.slice(0, 3).join(" ")}`);
  return run(argv, cwd);
};

export const sh: Run = (argv, cwd) => {
  const reacquire = lockHook.release?.();
  try { return spawn(argv, cwd); } finally { reacquire?.(); }
};

const spawn: Run = (argv, cwd) => {
  // Tests stub claude; one that forgot must never start the user's real Claude.
  // Tests never reach real agents or GitHub: a stub that falls through to sh gets a failure.
  if (["claude", "codex", "gh"].includes(argv[0]) && process.env.FACTORY_TEST_SANDBOX) return { code: 1, out: `${argv[0]} is stubbed in tests` };
  // Nor start a real terminal: a test that reaches `hc run` through sh would leave a live agent behind.
  if (argv[0] === "hc" && argv[1] === "run" && process.env.FACTORY_TEST_SANDBOX) return { code: 1, out: "hc run is stubbed in tests" };
  const r = Bun.spawnSync(resolveClaude(argv), { cwd }); // the one claude every session runs (claude-bin.ts)
  return { code: r.exitCode, out: (r.stdout.toString() + r.stderr.toString()).trim() };
};

type Stage = { spawn?: "allow" | "deny"; step?: string; agent?: string; check?: string; next?: string[]; output?: string; prompt?: string; per?: "ticket" | "slice"; parallel?: string[] };
type Blueprint = { name: string; spawn?: "allow" | "deny"; orchestrator?: string; start: string; stages: Record<string, Stage> };

function readYaml(repo: string, path: string) {
  const file = join(repo, ".factory", path);
  if (!existsSync(file)) return null;
  const text = readFileSync(file, "utf8");
  const errors = validateFile(path, text);
  if (errors.length) throw new Error(`.factory/${path}: ${errors[0]}`);
  return text;
}

export function loadBlueprint(repo: string, name: string): Blueprint {
  const text = readYaml(repo, `blueprints/${name}.yaml`) ?? (name === "default" ? readYaml(repo, "blueprint.yaml") : null);
  if (!text) throw new Error(`no blueprint "${name}" in ${repo}/.factory/blueprints/`);
  const b = Bun.YAML.parse(text) as Blueprint;
  // A stage naming a shared step gets the step's fields under its own (steps.ts).
  try { b.stages = applySteps(b.stages, repo); } catch (e) { throw new Error(`blueprint "${name}": ${(e as Error).message}`); }
  return b;
}

// The path the blueprint would take with no surprises: the first `next` each time.
export function plannedPath(b: Blueprint, from: string) {
  const path: string[] = [];
  for (let at = b.stages[from]?.next?.[0]; at && at !== "end" && !path.includes(at); at = b.stages[at]?.next?.[0]) path.push(at);
  return path;
}

export const title = (id: string) => (id.length <= 2 ? id.toUpperCase() : id[0].toUpperCase() + id.slice(1)); // pr → PR
export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);

// A session starts from files, not chat: the brief names them (plan: Worktrees and sessions).
// `share`: the claude.ai links and the publish step for the stage's output (artifacts.ts); "" when sharing is off.
// `neighbours`: the map of the factory's agents (agents.ts), first in the brief.
// `digest`: the ticket's memory (digest.ts digestBlock), with the pointer to `factory recall`.
// The scripts section of a worker's brief: the ticket's worktrees' scripts and the account's, per scripts.* config.
// The scripts that brief lists, for the reminder hook: none when scripts.nudge is off.
export function nudgeScriptsFor(db: Database, o: { repo: string; repos: string[]; role?: string }) {
  const cfg = scriptsConfig(readFactory(o.repo), readAccount());
  return cfg.nudge ? listedScriptsFor(db, o).map((s) => ({ name: s.name, usage: s.usage ?? s.name, replaces: s.replaces })) : [];
}

// The scripts the brief lists, whether or not the reminder hook is on.
export function listedScriptsFor(db: Database, o: { repo: string; repos: string[]; role?: string }) {
  const cfg = scriptsConfig(readFactory(o.repo), readAccount());
  return listedScripts(db, { repos: o.repos, role: o.role, max: cfg.brief_max, enabled: cfg.enabled });
}

// Writes the listings of a session just inserted (its brief was built before its row existed).
export function recordBriefListings(db: Database, session: number, o: { repo: string; repos: string[]; role?: string }, at: string) {
  recordListings(db, session, listedScriptsFor(db, o), at);
}

export function scriptsFor(db: Database, o: { repo: string; repos: string[]; role?: string }) {
  const cfg = scriptsConfig(readFactory(o.repo), readAccount());
  return briefScripts(db, { repos: o.repos, role: o.role, max: cfg.brief_max, enabled: cfg.enabled });
}

export function brief(t: { id: number; title: string; notes?: string | null }, stage: string, prompt: string | null, folder: string, role?: string, repos: { repo: string; worktree: string | null }[] = [], lessons: string[] = [], template = loadPrompt(null, "stage"), slice = "", share: { shared?: string; publish?: string } = {}, neighbours = "", memory = "", digest = "", scripts = "") {
  const verdict = role ? VERDICT_OF_ROLE[role] : undefined;
  return render(template, {
    neighbours,
    "ticket.id": String(t.id),
    "ticket.title": t.title,
    "ticket.notes": t.notes,
    stage,
    folder,
    "agent.prompt": prompt,
    repos: repos.length > 1 ? repos.map((r, i) => `${r.repo} in ${r.worktree}${i ? "" : " (here)"}`).join(", ") : "",
    repo_count: repos.length > 1 ? String(repos.length) : "",
    verdict:
      verdict === "holdout" ? `Write hidden checks the builder never sees: keep them in ${folder}/holdout/, never in the worktree. Run them against the worktree, then record the result: factory verdict ${t.id} holdout pass, or factory verdict ${t.id} holdout fail <what fails, without the check's code>.`
      : verdict === "review" ? `Record your verdict before you finish: factory verdict ${t.id} review pass, or factory verdict ${t.id} review fail <each blocker>. Only a blocker fails; put suggestions in a pass's detail.`
      : "",
    profile: profileText(),
    lessons: lessons.map((l) => `- ${l}`).join("\n"),
    scripts,
    memory,
    digest,
    fix_brief: latestBrief(folder),
    slice,
    shared: share.shared,
    publish: share.publish,
  });
}

// The agent's harness, model and effort for one ticket: its snapshot's override
// (learn.ts), else the agent file's value, else the defaults.
export function agentSettings(t: { settings?: string | null }, name: string, agent: Record<string, any> | null, defaults: Record<string, any>) {
  const pick = (f: string) => settingOf(t, `agents.${name}.${f}`, agent?.[f] ?? defaults[f]);
  return { harness: pick("harness") as string, model: pick("model") as string | undefined, effort: pick("effort") as string | undefined };
}

// `settings` is the hard-stop guard's JSON; only Claude sessions take it (Codex has no hooks).
export function argvFor(agent: { harness?: string; model?: string } | null, defaults: { harness: string; model?: string }, text: string, settings?: string | null) {
  const harness = agent?.harness ?? defaults.harness;
  const model = agent?.model ?? defaults.model;
  if (harness === "claude") return ["claude", ...(model ? ["--model", pinModel(model)!] : []), ...(settings ? ["--settings", settings] : []), text];
  if (harness === "codex") return ["codex", ...(model ? ["--model", model] : []), text];
  return [harness, text]; // any other program gets the brief as its last argument
}

export function startTicket(db: Database, o: { dir: string; repo: string; id: number; run?: Run; now?: string }) {
  const run = o.run ?? sh;
  const now = o.now ?? new Date().toISOString();
  const t = db.query("SELECT * FROM ticket_lead WHERE id = ?").get(o.id) as Record<string, any> | null;
  if (!t) throw new Error(`no ticket ${o.id}`);
  if (!["queued", "grooming"].includes(t.state) || t.needs_kind) throw new Error(`#${o.id} is ${t.state}${t.needs_kind ? " with open questions" : ""}; only a groomed or queued ticket starts`);
  const hold = startHold(db, o.repo, new Date(now));
  if (hold) throw new Error(`#${o.id} waits: ${hold}`);
  const b = loadBlueprint(o.repo, t.blueprint);
  const branch = `factory/${o.id}-${slug(t.title)}`;
  // Every repo the ticket works in gets a worktree on the same branch; a repo factory.yaml
  // stopped listing refuses the start.
  const listed = readFactory(o.repo).repos;
  const repos = ticketRepos(db, o.id).map((r) => ({ slug: r.repo, lead: r.lead === 1, path: repoOf(db, r.repo, listed).path }));
  for (const r of repos) {
    const worktree = worktreePath(r.path, branch);
    mkdirSync(dirname(worktree), { recursive: true });
    // Idempotent: a start that failed after this step (its rows rolled back) left the
    // branch and checkout behind; reuse them, as Herdr's New worktree does a branch.
    const here = existsSync(worktree) && run(["git", "-C", worktree, "rev-parse", "--abbrev-ref", "HEAD"]).out === branch;
    if (!here) {
      const known = run(["git", "-C", r.path, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).code === 0;
      // A split's part that keeps the work starts from its parent's branch (split.ts).
      const base = r.lead && t.base ? [t.base] : [];
      const wt = run(["git", "-C", r.path, "worktree", "add", ...(known ? [worktree, branch] : ["-b", branch, worktree, ...base])]);
      if (wt.code !== 0) throw new Error(`git worktree add failed in ${r.slug}: ${wt.out}`);
    }
    setWork(db, o.id, { worktree, branch }, r.slug);
  }
  // The ticket runs on the settings in force now, whatever is tuned while it runs.
  snapshotSettings(db, o.id, readFactory(o.repo).learn?.tunable);
  startExperiments(db, { repo: o.repo, id: o.id, now }); // and the values it tries, logged with their context
  db.query("UPDATE tickets SET state = 'running' WHERE id = ?").run(o.id);
  return startStage(db, { ...o, run, now, blueprint: b, stage: b.start });
}

// What a stage's brief says about shared copies on claude.ai: the links, the publish step for its
// output, and the tool the session may use for it without asking.
export function shareFor(db: Database, o: { repo: string; id: number; folder: string; output?: string }) {
  const p = storyPolicy(db, o.id, o.repo, artifactPolicy(readFactory(o.repo)));
  const links = sharedLinks(db, o.id, p);
  return {
    policy: p, links,
    shared: sharedLine(links, o.folder),
    publish: o.output ? publishStep(p, { id: o.id, file: o.output, path: join(o.folder, o.output), links }) : "",
    allow: p.as === "artifact" ? ["Artifact"] : p.as === "doc" ? ["mcp__claude_ai_Claude_Docs"] : [],
  };
}

// At stage-done: a stage whose output is shared but wasn't published this stage gets a line in the
// decision log. Never more: the stage passes on the local file, and a broken config can't stop it.
export function notePublishGap(db: Database, o: { repo: string; id: number; now: string }) {
  try {
    const t = db.query("SELECT blueprint, stage FROM tickets WHERE id = ?").get(o.id) as { blueprint: string; stage: string | null } | null;
    if (!t?.stage) return false;
    const b = loadBlueprint(o.repo, t.blueprint);
    const key = Object.keys(b.stages).find((k) => k.toLowerCase() === t.stage); // tickets.stage is the name, lowercased
    const since = (db.query("SELECT started_at FROM stages WHERE ticket = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1").get(o.id) as { started_at: string } | null)?.started_at ?? null;
    return publishGap(db, { id: o.id, file: key ? b.stages[key].output : undefined, since, policy: artifactPolicy(readFactory(o.repo)), now: o.now });
  } catch { return false; }
}

// `opening`: what the session does before anything else, last in its brief (talk(): ask the person).
// `keep`: a restart of a session in the stage the ticket is in: no stage is entered (unstick.ts).
// `branch`: the stage is one branch of the parallel group the ticket is in (startGroup); the
// ticket stays in the group, and the session knows its branch (FACTORY_STAGE) for stage-done.
export function startStage(db: Database, o: { dir: string; repo: string; id: number; run: Run; now: string; blueprint: Blueprint; stage: string; opening?: string; branch?: boolean; keep?: boolean }): string | null {
  const t = db.query("SELECT * FROM ticket_lead WHERE id = ?").get(o.id) as Record<string, any>;
  const found = o.blueprint.stages[o.stage];
  if (!found) throw new Error(`blueprint ${o.blueprint.name} has no stage "${o.stage}"`);
  if (found.parallel) {
    const g = startGroup(db, { ...o, b: o.blueprint, group: o.stage });
    if (g.open) return g.terminal;
    // Every branch was a check and is over already: the group ends now, and the ticket goes on.
    const r = follow(db, { dir: o.dir, repo: o.repo, id: o.id, run: o.run, now: o.now, b: o.blueprint, t, at: o.stage, failed: g.failed });
    return "terminal" in r ? (r.terminal as string | null) : null;
  }
  const s = withReviewAgent(db, o.id, o.repo, found); // a review ticket runs review.agent
  const review = isReview(db, o.id);
  // per: slice: this session builds the first slice not done yet (slices.ts).
  const all = s.per === "slice" ? readSlices(o.dir, o.id) : [];
  const slice = s.per === "slice" ? sliceInHand(db, { dir: o.dir, id: o.id, stage: o.stage }) : null;
  const of = slice ? ` · slice ${all.findIndex((x) => x.key === slice.key) + 1} of ${all.length}` : "";
  if (!o.branch && !o.keep) enterStage(db, o.id, title(o.stage), s.agent ? `${s.agent} agent${of}` : s.check ? `check: ${s.check}` : null, plannedPath(o.blueprint, o.stage).map(title), o.now);
  if (!s.agent) return null; // check and gate stages are the daemon's own (D4b)
  const from = agentRepos(db, o.id, o.repo);
  const declared = loadAgent(from, s.agent);
  // Every stage needs Bash for `factory stage-done`; one with an output file needs Write. A gap is
  // journaled and filed (problems.ts), and the session starts with the tool granted, never asked about.
  const need = ["Bash", ...(s.output ? ["Write"] : [])];
  checkAccess(db, { ticket: o.id, agent: s.agent, declared, repos: from, need, now: o.now });
  const agent = degraded(declared, from, need);
  const defaults = { harness: "claude", model: DEFAULT_MODEL };
  const repos = ticketRepos(db, o.id);
  // Hard stops factory.yaml lists (all four when it lists none) are enforced by a hook on the worker's tool calls;
  // the handoff hook joins it in the same settings file (Claude Code takes one --settings).
  const guard = guardSettings({ stops: readFactory(o.repo).hard_stops ?? [...STOPS], roots: [...repos.flatMap((r) => r.worktree ?? []), join(o.dir, "tickets", String(o.id))], log: hardStopLog(o.dir, o.id), lead: leadDrives(o.repo) });
  const folder = join(o.dir, "tickets", String(o.id));
  const intent = existsSync(join(folder, "INTENT.md")) ? readFileSync(join(folder, "INTENT.md"), "utf8") : "";
  const lessons = lessonsFor(db, ticketPaths({ repos, intent, run: o.run }), o.now).map((l) => `(${l.area}) ${l.text}`);
  const ask = { agent: s.agent, repo: t.repo ?? "", query: `${t.title} ${intent.slice(0, 1000)}` };
  const memory = [memoryBlock(db, ask), outcomesBlock(db, ask)].filter(Boolean).join("\n\n");
  const use = agentSettings(t, s.agent, agent, defaults);
  const share = shareFor(db, { repo: o.repo, id: o.id, folder, output: s.output });
  try { writeMemoryFile(db, o.id); } catch {} // TICKET-MEMORY.md beside the code: a parent's digest has none yet
  // The repo the session works in (its ticket's lead): its agents are the ones this agent may ask,
  // and notes other agents left this agent there come last in the brief (ask.ts).
  const workRepo = repos[0].repo;
  const notes = notesForBrief(db, { agent: s.agent, repo: workRepo, ticket: o.id });
  const text = [brief(t as any, o.stage, withSkillsLine(agent?.prompt, agent, from), folder, review ? undefined : agent?.role, repos, lessons, loadPrompt(o.repo, s.prompt ?? "stage"), slice?.text, share, factoryMap(db, workRepo), memory, digestBlock(db, o.id), scriptsFor(db, { repo: o.repo, repos: repos.flatMap((r) => r.worktree ?? []), role: agent?.role })), briefNotes(notes, basename(o.dir)), o.opening].filter(Boolean).join("\n\n");
  // Only the skills and tools its frontmatter lists (skills.ts); the plugin sits in the ticket folder, never the repo.
  // A known Claude session id, so the session's row names its transcript (journal.ts).
  const cs = claudeSession(withHandoffHook(giveAccess(argvFor(use, defaults, text), agent, join(folder, ".skills", s.agent), from), o.dir, o.id, guard, readFactory(o.repo).quality_floor ?? [], [folder, ...repos.flatMap((r) => r.worktree ?? [])], share.allow, nudgeScriptsFor(db, { repo: o.repo, repos: repos.flatMap((r) => r.worktree ?? []), role: agent?.role })), t.worktree);
  const argv = cs.argv;
  const cmd = withFactory(argv, o.dir, { agent: s.agent, ticket: o.id, repo: workRepo, at: o.stage, ...(o.branch ? { stage: o.stage } : {}) }); // sessions keep the agent's own argv
  const name = `f${o.id}-${o.stage}`.slice(0, 32);
  const labels = [`factory.ticket=${o.id}`, `factory.stage=${o.stage}`];
  // The ticket's first worktree stage: the other repos' shell tabs join its space with it.
  const first = !db.query("SELECT 1 FROM sessions WHERE ticket = ? AND stage != 'groom' AND in_space = 1").get(o.id);
  const made = openAgent(o.run, { folder: t.worktree, space: t.space, name: o.stage, argv: cmd });
  let terminal: string;
  if (made) {
    terminal = made.terminal;
    o.run(["hc", "label", terminal, ...labels]);
    db.query("UPDATE tickets SET space = ? WHERE id = ?").run(made.space, o.id);
    // A new space, or the first stage in grooming's: each other repo's worktree gets a shell tab in it.
    if (made.space !== t.space || first) for (const r of repos.slice(1)) if (r.worktree) openTab(o.run, { space: made.space, folder: r.worktree, name: r.repo.slice(r.repo.indexOf("/") + 1) });
  } else {
    const hc = o.run(["hc", "run", "--bg", "--json", "--no-parent", "--outlive-parent", "--name", name, "--cwd", t.worktree,
      ...labels.flatMap((l) => ["--label", l]), ...cmd]);
    if (hc.code !== 0) throw new Error(`hc run failed: ${hc.out}`);
    terminal = (() => { try { return JSON.parse(hc.out).address ?? name; } catch { return name; } })();
  }
  const session = Number(db.query("INSERT INTO sessions (ticket, stage, agent, terminal, argv, started_at, in_space, cwd, slice, claude_session, transcript) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(o.id, o.stage, s.agent, terminal, JSON.stringify(argv), o.now, made ? 1 : 0, t.worktree, slice?.key ?? null, cs.id, cs.transcript).lastInsertRowid);
  recordBriefListings(db, session, { repo: o.repo, repos: repos.flatMap((r) => r.worktree ?? []), role: agent?.role }, o.now);
  journalSessionStart(db, { ticket: o.id, session, stage: o.stage, agent: s.agent, transcript: cs.transcript, at: o.now, why: slice ? `slice ${slice.key}` : undefined });
  deliveredInBrief(db, notes, o.now);
  return terminal;
}

export type Factory = { attention?: { review_minutes_per_day?: number }; tickets?: string | { source?: string; split?: "human" | "auto" }; learn?: { target?: string; quality_floor?: { ci_pass_rate?: number; first_try?: number; max_revert_rate?: number }; tunable?: string[]; arms?: Record<string, unknown[]>; warmup_tickets?: number; pause_above?: number | string; promote_after?: number; review_every?: number; retire_after?: number; memory_max_kb?: number; memory_declined_days?: number }; hard_stops?: string[]; repos?: string[]; cross_check?: string; review?: { pushbacks?: number; gate?: "human" | "auto"; queue?: string[]; never_low_risk?: string[]; blueprint?: string; agent?: string; auto_start?: boolean; concurrency?: number; story?: "artifact" | "off"; budget?: { per_pr?: string }; levels?: Partial<Record<"low" | "medium" | "high", { output?: "pending" | "submit" }>>; format?: string }; merge_method?: "squash" | "merge" | "rebase"; pr?: { draft?: boolean }; quality_floor?: string[]; ready?: string[]; max_running?: number; max_spawned?: number; budget?: Record<string, unknown>; plan?: Record<string, unknown>; queue?: { github_project?: string; column?: string; assignee?: string }; grooming?: { agent?: string; blueprints?: string[]; questions?: string[]; product_owner?: string; start?: "auto" | "manual"; max_starts?: number }; verify?: { features?: string }; cloud?: { on_sleep?: "move" | "off" }; memory?: { chunk_days?: number }; scripts?: import("./scripts.ts").ScriptsConfig; V2_UI?: boolean; recovery?: { enabled?: unknown; idle_minutes?: number; max_attempts?: number; actions?: string[]; budget?: { done_percent?: number; factor?: number; ceiling?: string } }; ticket_lead?: { enabled?: unknown; idle_minutes?: number; escalate?: string[]; lead_cap?: unknown } };
const DEFAULT_READY = ["evidence", "holdout", "quality_floor", "review", "template", "budget"];
export const readFactory = (repo: string): Factory => {
  const text = readYaml(repo, "factory.yaml");
  return text ? (Bun.YAML.parse(text) as Factory) : {};
};

// The verdict an agent stage owes: its agent's role decides (verify → holdout, review → review).
const verdictOf = (repos: AgentRepos, s: Stage | undefined): VerdictKind | undefined => {
  const role = s?.agent ? loadAgent(repos, s.agent)?.role : undefined;
  return role ? VERDICT_OF_ROLE[role] : undefined;
};

// The ready rules as the pr stage sees them: factory.yaml's list, and the verdicts
// the ticket's blueprint has stages for.
export function checkReady(db: Database, o: { dir: string; repo: string; id: number; run: Run }) {
  const t = db.query("SELECT worktree, blueprint FROM ticket_lead WHERE id = ?").get(o.id) as { worktree: string | null; blueprint: string } | null;
  if (!t) throw new Error(`no ticket ${o.id}`);
  if (!t.worktree) throw new Error(`#${o.id} has no worktree yet; factory start ${o.id}`);
  const b = loadBlueprint(o.repo, t.blueprint);
  const expects = Object.values(b.stages).map((s) => verdictOf(agentRepos(db, o.id, o.repo), s)).filter((k): k is VerdictKind => !!k);
  const repos = ticketRepos(db, o.id);
  const rules = readFactory(o.repo).ready ?? DEFAULT_READY;
  // A cross-repo ticket is ready only when its branches pass the cross check together.
  return readyRules(db, { id: o.id, dir: o.dir, worktrees: repos.flatMap((r) => r.worktree ?? []), rules: repos.length > 1 ? [...rules, "cross_check"] : rules,
    run: o.run, expects, cap: budgetCap(db, o.repo) });
}

// A check stage the daemon runs itself. Returns whether it passed, after recording evidence.
// A command check's result: pass, fail, or broken (broken.ts). Returns false only on a fail:
// a broken check doesn't send the ticket back to implement, it files one repair chore.
function commandResult(db: Database, o: { id: number; now: string; dir?: string; record: Record_ }, name: string, r: { code: number; out: string }, passed = "passed", prefix = "") {
  // Agents see the first failing lines; full logs stay out of the prompt (PRD 6.10).
  const tail = r.out.split("\n").filter(Boolean).slice(-3).join(" / ").slice(0, 200);
  let result = classify(r.code, r.out);
  if (result === "broken" && repairs(db, o.id, name)) result = "fail"; // the repair ticket's own work
  const detail = `${prefix}${result === "pass" ? passed : `exit ${r.code}: ${tail}`}`;
  if (result === "broken") {
    const fix = fileRepair(db, { dir: o.dir, check: name, detail, from: o.id, now: o.now });
    o.record(name, "broken", `check broken: ${detail} · repair #${fix.id}`);
    db.query("INSERT INTO decisions (ticket, who, what, why, at) VALUES (?, 'daemon', ?, ?, ?)")
      .run(o.id, `check broken: ${name}`, `${detail}; it can't run, so it doesn't send the work back. ${fix.filed ? "Filed" : "Repair already filed:"} #${fix.id}`, o.now);
  } else o.record(name, result, detail);
  return result !== "fail";
}

type Record_ = (name: string, result: CheckResult | boolean, detail: string) => void;

export function runCheck(db: Database, o: { id: number; repo: string; worktree: string; check: string; run: Run; now: string; dir?: string }) {
  const record: Record_ = (name, result, detail) => {
    const r = EVIDENCE_OF[result === true ? "pass" : result === false ? "fail" : result];
    const id = db.query("INSERT INTO evidence (ticket, check_name, result, detail, at) VALUES (?, ?, ?, ?, ?)").run(o.id, name, r, detail, o.now).lastInsertRowid;
    journal(db, { ticket: o.id, kind: "check", text: `${name} ${r}${detail ? `: ${detail}` : ""}`, ref: `evidence:${id}`, at: o.now });
  };
  if (o.check === "tests" || o.check === "lint") {
    const commands = readFactory(o.repo).quality_floor ?? [];
    if (!commands.length) { record(o.check, false, "factory.yaml has no quality_floor commands"); return false; }
    let ok = true;
    for (const c of commands) ok = commandResult(db, { ...o, record }, c, o.run(["env", `PATH=${toolPath()}`, "sh", "-c", c], o.worktree)) && ok;
    const features = o.check === "tests" ? featureScenarios(db, { ...o, record }) : true;
    return crossCheck(db, { ...o, record }) && features && ok;
  }
  if (o.check === "evidence") {
    // The quality floor runs now, on the work as it stands, so a PASS is always newer than
    // the last edit (flow-stack's evidence.sh). Then every check's latest result must be a
    // PASS, and there must be at least one. The evidence check's own rows don't count.
    runCheck(db, { ...o, check: "tests" });
    const latest = db.query(`SELECT check_name, result FROM evidence e WHERE ticket = ? AND check_name != 'evidence' AND id = (SELECT MAX(id) FROM evidence WHERE ticket = e.ticket AND check_name = e.check_name)`).all(o.id) as { result: string }[];
    // A broken check doesn't fail it: implement can't fix what can't run (broken.ts).
    const failing = latest.filter((r) => r.result === "FAIL").length;
    const broken = latest.filter((r) => r.result === "BROKEN").length;
    const ok = latest.length > 0 && !failing;
    record("evidence", ok, ok ? `${latest.length - broken} checks pass${broken ? `, ${broken} broken` : ""}` : latest.length ? `${failing} failing` : "no checks recorded");
    return ok;
  }
  throw new Error(`unknown check "${o.check}"`);
}

// verify.features (flow-stack's feature map): the scenario of each feature the ticket's
// changes touch runs in its worktree, as `feat:<id>` (features.ts).
function featureScenarios(db: Database, o: { id: number; repo: string; worktree: string; run: Run; now: string; dir?: string; record: Record_ }) {
  const dir = readFactory(o.repo).verify?.features;
  if (!dir) return true;
  const files = changedFiles(o.run, o.repo, o.worktree);
  let ok = true;
  // A map in .factory/ is the checkout's (.factory/ stays local, local.ts); one elsewhere is the branch's.
  const at = /^\.factory(\/|$)/.test(dir.replace(/^\.\//, "")) ? o.repo : o.worktree;
  for (const f of readFeatures(join(at, dir)).filter((x) => x.scenario && touched(x, files))) {
    ok = commandResult(db, o, `feat:${f.id}`, o.run(["env", `PATH=${toolPath()}`, "sh", "-c", f.scenario], o.worktree), "passed", `${f.scenario}: `) && ok;
  }
  return ok;
}

// The .factory/ files a ticket's branches committed, in every repo it works in (a repo's own
// name first when it isn't the lead). `base`: where the lead's worktree started.
export function localChanges(run: Run, repos: { repo: string; lead: number; path: string; worktree: string | null }[], base?: string) {
  return repos.flatMap((r) => (r.worktree ? factoryChanges(run, r.path, r.worktree, r.lead ? base : undefined).map((f) => (r.lead ? f : `${r.repo}:${f}`)) : []));
}

// Files the ticket's branch changed since it left the repo's checkout (or `from`, where
// its worktree started), committed or not.
function changedFiles(run: Run, repo: string, worktree: string, from?: string) {
  const head = from ?? run(["git", "-C", repo, "rev-parse", "HEAD"]).out.trim();
  const fork = run(["git", "-C", worktree, "merge-base", "HEAD", head]);
  const committed = fork.code === 0 ? run(["git", "-C", worktree, "diff", "--name-only", fork.out.trim(), "HEAD"]).out.split("\n") : [];
  const loose = [["diff", "--name-only", "HEAD"], ["ls-files", "--others", "--exclude-standard"]].flatMap((a) => run(["git", "-C", worktree, ...a]).out.split("\n"));
  return [...new Set([...committed, ...loose].map((f) => f.trim()).filter(Boolean))];
}

// A cross-repo ticket's tests check also runs factory.yaml's cross_check, in the lead's
// worktree, with each repo's worktree in FACTORY_REPO_<NAME> (acme/web → FACTORY_REPO_WEB).
function crossCheck(db: Database, o: { id: number; repo: string; worktree: string; run: Run; now: string; dir?: string; record: Record_ }) {
  const repos = ticketRepos(db, o.id);
  if (repos.length < 2) return true;
  const cmd = readFactory(o.repo).cross_check;
  if (!cmd) { o.record("cross_check", false, "factory.yaml has no cross_check command for cross-repo tickets"); return false; }
  const env = repos.map((r) => `FACTORY_REPO_${r.repo.slice(r.repo.indexOf("/") + 1).toUpperCase().replace(/[^A-Z0-9]+/g, "_")}=${r.worktree}`);
  return commandResult(db, o, "cross_check", o.run(["env", ...env, "sh", "-c", cmd], o.worktree), `passed across ${repos.map((x) => x.repo).join(", ")}`);
}

type BlueprintStage = Stage & { on_fail?: string; max_retries?: number; gate?: string; requires?: string };

// The current stage's work is over (an agent said so, its terminal exited, or a
// check ran): close its session, then follow the blueprint until something waits.
// An agent stage's end, into that agent's memory: the ticket it worked on, and the stage's output
// file (or what the stage ended with). Failed now, or merged, reverted or closed later (memory.ts).
function rememberStage(db: Database, o: { dir: string; t: Record<string, any>; at: string; s: BlueprintStage | undefined; failed?: string; now: string }) {
  if (!o.s?.agent) return;
  const folder = join(o.dir, "tickets", String(o.t.id));
  const read = (f: string) => (existsSync(join(folder, f)) ? readFileSync(join(folder, f), "utf8") : "");
  const session = db.query("SELECT tokens_in + tokens_out AS n FROM sessions WHERE ticket = ? AND stage = ? ORDER BY id DESC LIMIT 1").get(o.t.id, o.at) as { n: number } | null;
  const output = (o.s.output ? read(o.s.output) : "") || `${o.at} stage done${o.failed ? `: failed: ${o.failed}` : ""}`;
  remember(db, { agent: o.s.agent, repo: o.t.repo ?? "unknown", kind: "stage-output", ticket: o.t.id, pr: o.t.pr_number ?? null, ref: o.at,
    input: `${o.t.title}\n${read("INTENT.md").slice(0, 2000)}`, output, tokens: session?.n || null, at: o.now,
    ...(o.failed ? { outcome: "failed", outcome_source: "stage-done" } : {}) });
}

// The stage's output file in the ticket's folder, when the blueprint names one and it is there: a run's `output`.
function producedFile(dir: string, id: number, output?: string | null) {
  const f = output ? join(dir, "tickets", String(id), output) : null;
  return f && existsSync(f) ? f : null;
}

// An agent stage whose output file is missing or empty when the agent says it's done, exits or goes
// idle (#10075). Never parks. The first time, the stage restarts in a fresh session with Write and
// Bash granted ("retried"); the second, a DEGRADED placeholder takes the file's place and the ticket
// goes on ("degraded"). "ok" when the file is there or the stage has none.
export function settleOutput(db: Database, o: { dir: string; repo: string; id: number; run: Run; now?: string }): "ok" | "retried" | "degraded" {
  const now = o.now ?? new Date().toISOString();
  const t = db.query("SELECT stage, blueprint FROM ticket_lead WHERE id = ? AND state = 'running'").get(o.id) as { stage: string; blueprint: string } | null;
  const bp = t ? loadBlueprint(o.repo, t.blueprint) : null;
  const key = bp ? Object.keys(bp.stages).find((k) => k.toLowerCase() === t!.stage) : undefined;
  const s = bp && key ? bp.stages[key] : null;
  const f = s?.agent && s.output ? join(o.dir, "tickets", String(o.id), s.output) : null;
  if (!f || (existsSync(f) && readFileSync(f, "utf8").trim())) return "ok";
  recordProblem(db, { kind: "no-output", agent: s!.agent!, item: s!.output!, detail: `The ${t!.stage} stage ended or went idle without writing ${s!.output}.`, ticket: o.id, now });
  const since = (db.query("SELECT started_at FROM stages WHERE ticket = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1").get(o.id) as { started_at: string } | null)?.started_at ?? "";
  if (!db.query("SELECT 1 FROM ticket_events WHERE ticket = ? AND kind = 'output-retry' AND at >= ?").get(o.id, since)) {
    journal(db, { ticket: o.id, kind: "output-retry", text: `${t!.stage} ended without ${s!.output}; retrying once in a fresh session`, at: now, who: "daemon" });
    endSessions(db, { ticket: o.id, at: now, why: `no ${s!.output}; retrying` });
    startStage(db, { dir: o.dir, repo: o.repo, id: o.id, run: o.run, now, blueprint: bp!, stage: key! });
    return "retried";
  }
  writeFileSync(f, `# DEGRADED\n\nThe ${s!.agent} agent ended the ${t!.stage} stage twice without writing ${s!.output}. This placeholder lets the ticket go on; the stage's work is not recorded here. See Factory health on Home.\n`);
  journal(db, { ticket: o.id, kind: "output-degraded", text: `${t!.stage}: still no ${s!.output} after a retry; a DEGRADED placeholder takes its place and the ticket goes on`, at: now, who: "daemon" });
  return "degraded";
}

// A parallel group (`parallel: [a, b]`): every branch starts now, side by side in the ticket's
// worktree, while the ticket stays in the group. Agent branches get a session each; check
// branches run here, once the agents are going. `open`: branches still running.
function startGroup(db: Database, o: { dir: string; repo: string; id: number; run: Run; now: string; b: Blueprint; group: string }) {
  const branches = o.b.stages[o.group].parallel!;
  enterStage(db, o.id, title(o.group), `${branches.length} in parallel: ${branches.join(", ")}`, plannedPath(o.b, o.group).map(title), o.now);
  db.query("DELETE FROM branches WHERE ticket = ?").run(o.id);
  for (const id of branches) db.query("INSERT INTO branches (ticket, grp, stage) VALUES (?, ?, ?)").run(o.id, o.group, id);
  const terminals = branches.filter((id) => !o.b.stages[id].check)
    .map((id) => startStage(db, { dir: o.dir, repo: o.repo, id: o.id, run: o.run, now: o.now, blueprint: o.b, stage: id, branch: true }));
  const terminal = terminals[0] ?? null;
  const worktree = (db.query("SELECT worktree FROM ticket_lead WHERE id = ?").get(o.id) as { worktree: string }).worktree;
  for (const id of branches.filter((id) => o.b.stages[id].check)) {
    const check = o.b.stages[id].check!;
    const ok = runCheck(db, { id: o.id, repo: o.repo, worktree, check, run: o.run, now: o.now, dir: o.dir });
    endBranch(db, { id: o.id, group: o.group, branch: id, failed: ok ? null : `${check} check failed`, now: o.now });
  }
  const open = (db.query("SELECT COUNT(*) AS n FROM branches WHERE ticket = ? AND done_at IS NULL").get(o.id) as { n: number }).n;
  return { terminal, open, failed: open ? null : joinGroup(db, o.id) };
}

function endBranch(db: Database, o: { id: number; group: string; branch: string; failed: string | null; now: string }) {
  db.query("UPDATE branches SET failed = ?, done_at = ? WHERE ticket = ? AND stage = ?").run(o.failed, o.now, o.id, o.branch);
  journal(db, { ticket: o.id, kind: "stage-end", text: `${o.branch} ${o.failed ? `failed: ${o.failed}` : "done"} (in ${o.group})`, at: o.now });
}

// Every branch is over: the group passes when none failed, else fails once with every failure.
function joinGroup(db: Database, id: number) {
  const rows = db.query("SELECT stage, failed FROM branches WHERE ticket = ? ORDER BY rowid").all(id) as { stage: string; failed: string | null }[];
  db.query("DELETE FROM branches WHERE ticket = ?").run(id);
  const fails = rows.filter((r) => r.failed);
  return fails.length ? fails.map((r) => `${r.stage}: ${r.failed}`).join("; ") : null;
}

// One agent branch of the group the ticket is in is over: `branch` names it (the session's
// FACTORY_STAGE, or the watcher's session), or the one branch still running. Its session ends
// and its verdict is kept; the last branch to end joins the group.
function finishBranch(db: Database, o: { dir: string; repo: string; id: number; b: Blueprint; t: Record<string, any>; group: string; branch?: string; failed?: string; now: string }) {
  const open = (db.query("SELECT stage FROM branches WHERE ticket = ? AND done_at IS NULL ORDER BY rowid").all(o.id) as { stage: string }[]).map((r) => r.stage);
  if (o.branch && !open.includes(o.branch)) throw new Error(`#${o.id}: ${o.branch} isn't running in ${o.group}${open.length ? ` (still running: ${open.join(", ")})` : ""}`);
  const branch = o.branch ?? (open.length === 1 ? open[0] : null);
  if (!branch) throw new Error(`#${o.id} is in ${o.group}, which runs ${open.join(", ")} in parallel: say which is done (factory stage-done ${o.id} --stage <name>)`);
  const s = o.b.stages[branch];
  for (const x of db.query("SELECT id FROM sessions WHERE ticket = ? AND stage = ? AND ended_at IS NULL").all(o.id, branch) as { id: number }[])
    endSessions(db, { ticket: o.id, id: x.id, at: o.now, why: o.failed ? `failed: ${o.failed}` : "branch done", outcome: o.failed ? "failed" : "done", output: producedFile(o.dir, o.id, s.output) });
  rememberStage(db, { dir: o.dir, t: o.t, at: branch, s, failed: o.failed, now: o.now });
  const verdict = o.failed ? null : stageVerdict(db, { dir: o.dir, repo: o.repo, id: o.id, stage: branch, s, now: o.now });
  endBranch(db, { id: o.id, group: o.group, branch, failed: o.failed ?? verdict?.failed ?? null, now: o.now });
  const undo = verdict?.undo ?? (() => {});
  const left = open.length - 1;
  return left ? { joined: false as const, branch, left, undo } : { joined: true as const, branch, failed: joinGroup(db, o.id), undo };
}

// `branch`: in a parallel group, the branch whose session is over (finishBranch).
export function advance(db: Database, o: { dir: string; repo: string; id: number; run?: Run; now?: string; failed?: string; opened?: boolean; again?: boolean; branch?: string; from?: string }) {
  const run = o.run ?? sh;
  const now = o.now ?? new Date().toISOString();
  const t = db.query("SELECT * FROM ticket_lead WHERE id = ?").get(o.id) as Record<string, any> | null;
  if (t?.state === "grooming") return finishGrooming(db, { dir: o.dir, repo: o.repo, id: o.id, run, now });
  if (!t || t.state !== "running") throw new Error(`#${o.id} isn't running`);
  const b = loadBlueprint(o.repo, t.blueprint);
  const at = t.stage as string;
  // A stage that already ended (stage-done said so) stays as it is: a second call reports the state.
  const last = db.query("SELECT id, started_at, ended_at FROM sessions WHERE ticket = ? ORDER BY id DESC LIMIT 1").get(o.id) as { id: number; started_at: string; ended_at: string | null } | null;
  if (o.again && !o.opened && last?.ended_at && b.stages[at]?.agent && (db.query("SELECT stage FROM sessions WHERE id = ?").get(last.id) as { stage: string }).stage === at
    && db.query("SELECT 1 FROM ticket_events WHERE ticket = ? AND kind = 'stage-end' AND at >= ?").get(o.id, last.started_at)) {
    const why = t.detail ? String(t.detail).replace(/^\d+ of \d+ ready rules · /, "") : undefined;
    return { waiting: true, stage: at, why };
  }
  // A repeat from an agent whose stage is over (the ticket moved on): absorbed, the new stage is not its to end.
  if (o.from && o.from !== at && !b.stages[at]?.parallel?.includes(o.from)) return { waiting: true, stage: at, why: `${o.from} is already done; the ticket is at ${at}` };
  // In a parallel group, a branch ending only moves the ticket on once it is the last one.
  let undoBranch = () => {};
  if (b.stages[at]?.parallel) {
    const j = finishBranch(db, { dir: o.dir, repo: o.repo, id: o.id, b, t, group: at, branch: o.branch, failed: o.failed, now });
    if (!j.joined) return { waiting: true, stage: at, branch: j.branch, left: j.left };
    undoBranch = j.undo;
    o = { ...o, failed: j.failed ?? undefined };
  }
  return withNote(undoBranch, () => leave(db, { ...o, run, now, t, b, at }));
}

// The stage the ticket is in is over (a whole group, once its branches are): follow the blueprint.
function leave(db: Database, o: { dir: string; repo: string; id: number; run: Run; now: string; failed?: string; opened?: boolean; t: Record<string, any>; b: Blueprint; at: string }) {
  const { run, now, t, b, at } = o;
  endSessions(db, { ticket: o.id, at: now, why: o.failed ? `failed: ${o.failed}` : o.opened ? "PR opened" : "stage done", outcome: o.failed ? "failed" : "done", output: producedFile(o.dir, o.id, b.stages[at]?.output) });
  journal(db, { ticket: o.id, kind: "stage-end", text: `${at} ${o.failed ? `failed: ${o.failed}` : "done"}`, at: now });
  rememberStage(db, { dir: o.dir, t, at, s: b.stages[at], failed: o.failed, now });
  // Review comments the stage handled: each needs a verdict; an escalation stops for you.
  const gate = o.failed ? null : commentGate(db, o.id, now);
  // While you're away, a ticket that touched a path away.never names stops for you.
  // One that can't be checked stops too: away.never fails closed.
  let touched: string[] = [], unchecked: string | null = null;
  try { touched = t.worktree ? forbiddenTouched(db, { repo: o.repo, worktree: t.worktree, run }) : []; } catch (e) { unchecked = (e as Error).message; }
  // A worker the guard stopped (daemon/guard.ts) parks the ticket, whatever else it did.
  const hit = takeHardStop(hardStopLog(o.dir, o.id));
  if (hit) {
    db.query("INSERT INTO decisions (ticket, who, what, why, at) VALUES (?, 'guard', 'hard stop hit', ?, ?)").run(o.id, hit, now);
    emit(db, { ticket: o.id, kind: "hard-stop", text: `hard stop in ${at}: ${hit}`, at: now });
  }
  // A ticket at its budget stops here, at the stage boundary, not mid-edit.
  const use = budgetUse(t as any, budgetCap(db, o.repo));
  const round = gate ? null : roundUse(db, o.repo, t as any);
  const stop = hit ? `Hard stop hit: ${hit}` : round && round.frac >= 1 ? `Review round ${round.round} used its token cap (${round.text}; review.round_budget). Raise it, or take over`
    : use.frac >= 1 ? `Budget used up (${use.text}). Raise the budget or drop the ticket`
    : gate && "park" in gate ? gate.park : unchecked ? `Can't check what it touched against away.never (${unchecked})` : touched.length ? `Touched ${touched.slice(0, 3).join(", ")}${touched.length > 3 ? "…" : ""}, which never runs while you're away` : null;
  if (stop) {
    db.query("UPDATE tickets SET state = 'parked', needs_kind = 'parked', needs_text = ?, updated_at = ? WHERE id = ?").run(stop, now, o.id);
    db.query("UPDATE stages SET ended_at = ? WHERE ticket = ? AND ended_at IS NULL").run(now, o.id);
    journal(db, { ticket: o.id, kind: "parked", text: `parked at ${at}: ${stop}`, at: now });
    return { parked: true, stage: at };
  }
  // The stage's agent proposed a split: it stops for you, or the parts are made now.
  const split = o.failed ? null : splitGate(db, { dir: o.dir, repo: o.repo, id: o.id, run, now });
  if (split) return { ...split, stage: at };
  // Past the stop, a gate can only have failed the stage: a park returned above.
  const gateFailed = gate && "failed" in gate ? gate.failed : null;
  // A review ticket's post stage publishes its review.json, which must hold the contract.
  const reviewFailed = o.failed || gate || !isReview(db, o.id) ? null : reviewStageDone(db, { dir: o.dir, id: o.id, at, now });
  const verdict = o.failed || gate ? null : stageVerdict(db, { dir: o.dir, repo: o.repo, id: o.id, stage: at, s: b.stages[at], now });
  // per: slice: a slice is built; the next one gets a fresh session in the same stage.
  if (!o.failed && !gateFailed && !verdict?.failed && b.stages[at]?.per === "slice" && finishSlice(db, { dir: o.dir, id: o.id, stage: at, now }))
    return { terminal: startStage(db, { dir: o.dir, repo: o.repo, id: o.id, run, now, blueprint: b, stage: at }), stage: at };
  const ended = o.failed || gateFailed || reviewFailed || verdict?.failed || !isReview(db, o.id) ? null : reviewEnds(db, { id: o.id, at, now });
  if (ended) return ended;
  return withNote(verdict?.undo ?? (() => {}), () => follow(db, { ...o, run, now, b, t, at, failed: o.failed ?? gateFailed ?? reviewFailed ?? verdict?.failed ?? null }));
}

function follow(db: Database, o: { dir: string; repo: string; id: number; run: Run; now: string; b: Blueprint; t: Record<string, any>; at: string; failed: string | null; opened?: boolean }) {
  const { run, now, b, t } = o;
  let at = o.at;
  let failed = o.failed;
  let why: string | undefined;   // why the ticket comes back to a stage, for `factory stage-done`
  for (let hops = 0; hops < 50; hops++) {
    const stage = b.stages[at] as BlueprintStage;
    let to: string | undefined;
    if (failed) {
      // A verdict stage counts its own failed sessions since a person last restarted the
      // ticket: the verify check between review and implement resets the shared counter.
      const retries = verdictOf(agentRepos(db, o.id, o.repo), stage) ? verdictFailures(db, o.id, at)
        : (db.query("SELECT retries FROM ticket_lead WHERE id = ?").get(o.id) as any).retries + 1;
      if (!stage.on_fail || retries > (stage.max_retries ?? 3)) {
        db.query("UPDATE tickets SET state = 'parked', needs_kind = 'parked', needs_text = ?, updated_at = ? WHERE id = ?")
          .run(`${title(at)} failed ${retries} times: ${failed}`, now, o.id);
        journal(db, { ticket: o.id, kind: "parked", text: `parked: ${title(at)} failed ${retries} times: ${failed}`, at: now, who: "daemon" });
        db.query("UPDATE stages SET ended_at = ? WHERE ticket = ? AND ended_at IS NULL").run(now, o.id);
        return { parked: true, stage: at };
      }
      db.query("UPDATE tickets SET retries = ? WHERE id = ?").run(retries, o.id);
      to = stage.on_fail;
      const ev = db.query("SELECT detail FROM evidence WHERE ticket = ? AND result = 'FAIL' ORDER BY id DESC LIMIT 1").get(o.id) as { detail: string | null } | null;
      why = `${failed}${stage.check && ev?.detail ? `: ${ev.detail}` : ""}: fix it, then run stage-done`;
      journal(db, { ticket: o.id, kind: "retry", text: `${at} failed (${failed}); back to ${to}, try ${retries}`, at: now, who: "daemon" });
    } else if (stage.requires === "ready" && stage.agent && at === o.at && !o.opened) {
      // The pr stage's agent wrote PR.md: the ready rules decide whether the PR opens now
      // (tryPr moves on once it has), or the stage waits and the daemon retries each tick.
      return tryPr(db, { dir: o.dir, repo: o.repo, id: o.id, run, now });
    } else {
      // Retries count failures of one check; only that check passing clears them.
      if (stage.check) db.query("UPDATE tickets SET retries = 0 WHERE id = ?").run(o.id);
      // More than one way on: the blueprint's orchestrator picks (orchestrate.ts); first is the default.
      const options = stage.next ?? [];
      to = options.length > 1 ? chooseNext(db, { dir: o.dir, repo: o.repo, id: o.id, b, at, options, run, now }) : options[0];
    }
    if (!to || to === "end") {
      db.query("UPDATE stages SET ended_at = ? WHERE ticket = ? AND ended_at IS NULL").run(now, o.id);
      db.query("UPDATE tickets SET state = 'ready', updated_at = ? WHERE id = ?").run(now, o.id);
      journal(db, { ticket: o.id, kind: "ready", text: `ready after ${at}`, at: now });
      return { ready: true, stage: at };
    }
    const next = b.stages[to] as BlueprintStage;
    if (next.parallel) {
      const g = startGroup(db, { dir: o.dir, repo: o.repo, id: o.id, run, now, b, group: to });
      if (g.open) return { terminal: g.terminal, stage: to };
      at = to; // every branch was a check: the group is over already
      failed = g.failed;
      continue;
    }
    if (next.check) {
      enterStage(db, o.id, title(to), `check: ${next.check}`, plannedPath(b, to).map(title), now);
      at = to;
      failed = runCheck(db, { id: o.id, repo: o.repo, worktree: t.worktree, check: next.check, run, now, dir: o.dir }) ? null : `${next.check} check failed`;
      continue;
    }
    if (next.gate === "human") {
      enterStage(db, o.id, title(to), "waiting on you", plannedPath(b, to).map(title), now);
      db.query("UPDATE tickets SET state = 'ready', updated_at = ? WHERE id = ?").run(now, o.id);
      return { ready: true, stage: to };
    }
    // gate: auto passes on its own once the work and the rules got here. The last gate (merge)
    // is the ready ticket the daemon's auto merge picks up, each tick, while its safety holds.
    if (next.gate === "auto" && !next.agent) {
      if (isLastGate(next)) {
        enterStage(db, o.id, title(to), "merges itself (gate: auto)", plannedPath(b, to).map(title), now);
        db.query("UPDATE tickets SET state = 'ready', updated_at = ? WHERE id = ?").run(now, o.id);
        return { ready: true, stage: to };
      }
      enterStage(db, o.id, title(to), null, plannedPath(b, to).map(title), now);
      at = to;
      continue;
    }
    if (!next.agent) {
      enterStage(db, o.id, title(to), null, plannedPath(b, to).map(title), now);
      if (next.requires === "ready") return tryPr(db, { dir: o.dir, repo: o.repo, id: o.id, run, now });
      return { waiting: true, stage: to, why };
    }
    // A PR.md written since the last commit still matches HEAD: the writer has nothing to redo.
    if (next.requires === "ready" && prTextCurrent(db, o, run)) {
      enterStage(db, o.id, title(to), null, plannedPath(b, to).map(title), now);
      return tryPr(db, { dir: o.dir, repo: o.repo, id: o.id, run, now });
    }
    const terminal = startStage(db, { dir: o.dir, repo: o.repo, id: o.id, run, now, blueprint: b, stage: to });
    return { terminal, stage: to, why };
  }
  throw new Error("blueprint loops without an agent or a gate");
}

// A checker or reviewer stage is over: its session must have given a verdict. A
// FAIL (or none) fails the stage, so on_fail reruns the stage that fixes it, and
// the blockers go into REVIEW.md, which that stage's brief says to act on.
function stageVerdict(db: Database, o: { dir: string; repo: string; id: number; stage: string; s: Stage | undefined; now: string }) {
  const kind = verdictOf(agentRepos(db, o.id, o.repo), o.s);
  if (!kind) return null;
  const rows = db.query(`SELECT result, detail FROM verdicts WHERE kind = ? AND session = (SELECT MAX(id) FROM sessions WHERE ticket = ? AND stage = ?)`)
    .all(kind, o.id, o.stage) as { result: string; detail: string | null }[];
  if (!rows.length) return { failed: `the ${o.s!.agent} agent ended without a verdict (factory verdict ${o.id} ${kind} pass|fail)` };
  const fails = rows.filter((r) => r.result !== "PASS");
  if (!fails.length) return null;
  const heading = kind === "holdout" ? "Hidden checks failed" : "Blocked in review";
  const undo = note(o.dir, o.id, "REVIEW.md", `${heading} · ${o.now.slice(0, 16).replace("T", " ")} · ${o.s!.agent} agent`, fails.map((f) => `- ${f.detail ?? "no detail given"}`).join("\n"));
  return { failed: `${kind}: ${fails.map((f) => f.detail ?? "failed").join("; ")}`, undo };
}

function verdictFailures(db: Database, id: number, stage: string) {
  return (db.query(`SELECT COUNT(*) AS n FROM sessions s WHERE ticket = ? AND stage = ?
      AND started_at >= COALESCE((SELECT MAX(at) FROM decisions WHERE ticket = s.ticket AND who = 'you'), '')
      AND (NOT EXISTS (SELECT 1 FROM verdicts v WHERE v.session = s.id) OR EXISTS (SELECT 1 FROM verdicts v WHERE v.session = s.id AND v.result = 'FAIL'))`)
    .get(id, stage) as { n: number }).n;
}

// The pr stage: check the ready rules; when they all pass, open the PR and move on
// to the next stage (merge, a human gate by default). Called on entry and every tick.
export function tryPr(db: Database, o: { dir: string; repo: string; id: number; run?: Run; now?: string }) {
  const run = o.run ?? sh;
  const now = o.now ?? new Date().toISOString();
  const t = db.query("SELECT * FROM ticket_lead WHERE id = ?").get(o.id) as Record<string, any>;
  const rules = checkReady(db, { dir: o.dir, repo: o.repo, id: o.id, run });
  if (!rulesPass(rules)) {
    const failing = rules.filter((r) => r.result === "fail");
    const detail = `${rules.length - failing.length} of ${rules.length} ready rules · ${failing[0].rule}: ${failing[0].detail}`;
    // Red again and again is stale evidence, as a rule: the third try runs verify afresh.
    const tries = (t.pr_tries as number) + 1;
    if (tries >= PR_TRIES) {
      // Evidence older than the last commit: with recovery on, each trip back through verify is counted and capped.
      if (failing.some((r) => r.rule === "evidence" && /older than/.test(r.detail))) {
        const slug = ticketRepos(db, o.id).find((r) => r.lead === 1)?.repo ?? "";
        if (staleEvidence(db, { repo: o.repo, slug, id: o.id, run, now, why: detail }) === "parked") return { waiting: true, stage: t.stage, failing: failing.length, why: ruleLine(failing[0]) };
      }
      const back = backToVerify(db, { ...o, run, now, t, why: detail });
      if (back) return back;
    }
    const shown = `${detail}; try ${Math.min(tries, PR_TRIES)} of ${PR_TRIES}, then back to verify`;
    db.query("UPDATE stages SET detail = ? WHERE ticket = ? AND ended_at IS NULL").run(shown, o.id);
    db.query("UPDATE tickets SET detail = ?, pr_tries = ? WHERE id = ?").run(shown, tries, o.id);
    return { waiting: true, stage: t.stage, failing: failing.length, why: ruleLine(failing[0]) };
  }
  db.query("UPDATE tickets SET pr_tries = 0 WHERE id = ?").run(o.id);
  // One PR per repo. A cross-repo change's bodies then name each other's PRs.
  const repos = ticketRepos(db, o.id);
  // .factory/ stays local (local.ts): a branch that commits to it never reaches a PR.
  const local = localChanges(run, repos, t.base ?? undefined);
  if (local.length) {
    const detail = `${LOCAL_REASON}: ${local.slice(0, 3).join(", ")}${local.length > 3 ? ` and ${local.length - 3} more` : ""}; take those commits off the branch`;
    if (t.detail !== detail) db.query("INSERT INTO decisions (ticket, who, what, why, at) VALUES (?, 'daemon', 'no PR: the branch changes .factory/', ?, ?)").run(o.id, detail, now);
    db.query("UPDATE stages SET detail = ? WHERE ticket = ? AND ended_at IS NULL").run(detail, o.id);
    db.query("UPDATE tickets SET detail = ? WHERE id = ?").run(detail, o.id);
    return { waiting: true, stage: t.stage, failing: 1, why: detail };
  }
  const prs = repos.map((r) => {
    const { number, adopted } = openPr(db, { id: o.id, dir: o.dir, worktree: r.worktree!, branch: r.branch!, rules, run, existing: r.pr_number,
      others: repos.filter((x) => x !== r).map((x) => ({ repo: x.repo, pr: x.pr_number })), closes: closesIssue(db, o.id, r, repos.length > 1), draft: readFactory(o.repo).pr?.draft !== false });
    setWork(db, o.id, { pr_number: number, pr_watched: 1, pr_checked_at: now, pr_state: "open" }, r.repo);
    return { ...r, pr_number: number, adopted };
  });
  if (prs.length > 1 && prs.some((p, i) => repos[i].pr_number == null)) linkPrs(db, o, prs, rules, run);
  // A review round's fixes are pushed: its replies and summary go on the PRs.
  closeRound(db, { ticket: o.id, run, now });
  const others = prs.slice(1).map((p) => `${p.repo}#${p.pr_number}`).join(", ");
  db.query("INSERT INTO decisions (ticket, who, what, why, at) VALUES (?, 'daemon', ?, ?, ?)")
    .run(o.id, `${prs[0].adopted ? "adopted" : t.pr_number == null ? "opened" : "updated"} PR #${prs[0].pr_number}`, `${prs[0].adopted ? "already open on the branch; " : ""}${rules.map((r) => `${r.rule} ${r.result}`).join(", ")}${others ? `; with ${others}` : ""}`, now);
  const head = repos[0].worktree ? run(["git", "-C", repos[0].worktree, "rev-parse", "HEAD"]) : null;
  journal(db, { ticket: o.id, kind: "pr", text: `${prs[0].adopted ? "adopted" : t.pr_number == null ? "opened" : "updated"} PR #${prs[0].pr_number}${others ? ` with ${others}` : ""}; ${rules.map((r) => `${r.rule} ${r.result}`).join(", ")}`,
    ref: head?.code === 0 && /^[0-9a-f]{40}$/.test(head.out.trim()) ? `commit:${head.out.trim()}` : `pr:${prs[0].pr_number}`, at: now });
  return { ...advance(db, { dir: o.dir, repo: o.repo, id: o.id, run, now, opened: true }), pr: prs[0].pr_number };
}

const PR_TRIES = 3;

function prTextCurrent(db: Database, o: { dir: string; id: number }, run: Run) {
  const file = join(o.dir, "tickets", String(o.id), "PR.md");
  if (!existsSync(file)) return false;
  const last = ticketRepos(db, o.id).map((r) => (r.worktree ? Date.parse(run(["git", "-C", r.worktree, "log", "-1", "--format=%cI"]).out.trim()) : NaN)).filter((x) => !Number.isNaN(x));
  return last.length > 0 && statSync(file).mtimeMs >= Math.max(...last);
}

// The pr stage stayed red: run the stage before it again (verify, by name), so the evidence
// is fresh, and come back to the pr stage. An agent stage gets a session instead.
function backToVerify(db: Database, o: { dir: string; repo: string; id: number; run: Run; now: string; t: Record<string, any>; why: string }) {
  const b = loadBlueprint(o.repo, o.t.blueprint);
  const path = [b.start, ...plannedPath(b, b.start)];
  const i = path.indexOf(o.t.stage);
  const to = path.includes("verify") && path.indexOf("verify") < i ? "verify" : path[i - 1];
  const s = to ? (b.stages[to] as BlueprintStage) : undefined;
  if (!s || (!s.check && !s.agent)) return null;
  db.query("UPDATE tickets SET pr_tries = 0 WHERE id = ?").run(o.id);
  db.query("INSERT INTO decisions (ticket, who, what, why, at) VALUES (?, 'daemon', ?, ?, ?)").run(o.id, `pr stage red ${PR_TRIES} times: back to ${to}`, o.why, o.now);
  journal(db, { ticket: o.id, kind: "retry", text: `pr stage red ${PR_TRIES} times (${o.why}); back to ${to}`, at: o.now, who: "daemon" });
  if (s.agent) return { stage: to, terminal: startStage(db, { dir: o.dir, repo: o.repo, id: o.id, run: o.run, now: o.now, blueprint: b, stage: to }) };
  enterStage(db, o.id, title(to), `check: ${s.check}`, plannedPath(b, to).map(title), o.now);
  const ok = runCheck(db, { id: o.id, repo: o.repo, worktree: o.t.worktree, check: s.check!, run: o.run, now: o.now, dir: o.dir });
  return follow(db, { dir: o.dir, repo: o.repo, id: o.id, run: o.run, now: o.now, b, t: o.t, at: to, failed: ok ? null : `${s.check} check failed` });
}

// New PRs of a cross-repo change didn't know each other's numbers: every body gets them.
function linkPrs(db: Database, o: { dir: string; id: number }, prs: { repo: string; lead: number; worktree: string | null; pr_number: number }[], rules: ReturnType<typeof checkReady>, run: Run) {
  const md = prText(o.dir, o.id);
  const bodyFile = join(o.dir, "tickets", String(o.id), ".pr-body.md");
  for (const p of prs) {
    writeFileSync(bodyFile, prBody(md, rules, prs.filter((x) => x !== p).map((x) => ({ repo: x.repo, pr: x.pr_number })), closesIssue(db, o.id, p, true)));
    const edit = run(["gh", "pr", "edit", String(p.pr_number), "--body-file", bodyFile], p.worktree!);
    if (edit.code !== 0) throw new Error(`gh pr edit failed in ${p.repo}: ${edit.out}`);
  }
}

// `m` on a ready ticket: the human merge gate. The PR opens as a draft (openPr), so it is
// marked ready first, as gh refuses to merge a draft, then merged on GitHub the way
// factory.yaml's merge_method says (squash unless it names merge or rebase).
// Two halves, so a caller can keep the gh calls (seconds long) out of a database transaction
// (#110): mergeOnGithub only reads the database, recordMerge writes what happened.
export type GithubMerge = { pr: number; method: string; merged: { repo: string; pr: number; slug: string }[]; failed?: string; count: number };

// `pr`: merge just that PR (factory merge <id> --pr <n>), the rest stay open.
const prRepo = (repos: { repo: string; pr_number: number | null }[], id: number, pr: number) => {
  const r = repos.find((x) => x.pr_number === pr);
  if (!r) throw new Error(`#${id} has no PR #${pr}: ${repos.filter((x) => x.pr_number != null).map((x) => `#${x.pr_number}`).join(", ") || "none"}`);
  return r;
};

export function mergeOnGithub(db: Database, o: { repo: string; id: number; run?: Run; pr?: number }): GithubMerge {
  const run = o.run ?? sh;
  const t = db.query("SELECT state, pr_number FROM ticket_lead WHERE id = ?").get(o.id) as { state: string; pr_number: number | null } | null;
  if (!t) throw new Error(`no ticket ${o.id}`);
  if (t.state !== "ready" || t.pr_number == null) throw new Error(`#${o.id} is ${t.state}${t.pr_number == null ? " with no PR" : ""}; only a ready ticket's PR merges`);
  const method = readFactory(o.repo).merge_method ?? "squash";
  // Every repo's PR, in merge order; it stops at the first that fails. The ones merged
  // stay merged (GitHub can't take them back), so `m` again goes on from the failure.
  const repos = ticketRepos(db, o.id);
  if (repos.some((r) => r.pr_number == null)) throw new Error(`#${o.id} has no PR in ${repos.filter((r) => r.pr_number == null).map((r) => r.repo).join(", ")}`);
  const merged: { repo: string; pr: number; slug: string }[] = [];
  const only = o.pr == null ? null : prRepo(repos, o.id, o.pr);
  for (const r of mergeOrder(repos).filter((x) => !x.merged_at && (!only || x === only))) {
    const pr = String(r.pr_number);
    for (const argv of [["gh", "pr", "ready", pr], ["gh", "pr", "merge", pr, `--${method}`]]) {
      const g = run(argv, r.path);
      // `gh pr ready` on a PR that is already ready says so and changes nothing.
      if (g.code !== 0 && !(argv[2] === "ready" && /already .*ready/i.test(g.out))) {
        const failed = `${argv.slice(0, 3).join(" ")} failed${repos.length > 1 ? ` in ${r.repo}` : ""}: ${g.out}`;
        if (!merged.length) throw new Error(failed);
        return { pr: t.pr_number, method, merged, failed, count: repos.length };
      }
    }
    merged.push({ repo: r.repo, pr: r.pr_number!, slug: `${r.repo}#${r.pr_number}` });
  }
  return { pr: t.pr_number, method, merged, count: repos.length };
}

export function recordMerge(db: Database, o: { repo: string; id: number; r: GithubMerge; run?: Run; now?: string; who?: string; note?: string }) {
  const run = o.run ?? sh;
  const now = o.now ?? new Date().toISOString();
  const note = o.note ? `; ${o.note}` : "";
  for (const m of o.r.merged) setWork(db, o.id, { merged_at: now }, m.repo);
  const merged = o.r.merged.map((m) => m.slug);
  if (o.r.failed) {
    db.query("UPDATE tickets SET detail = ?, updated_at = ? WHERE id = ?").run(`merged ${merged.join(", ")}; ${o.r.failed}`, now, o.id);
    return { pr: o.r.pr, merged, failed: o.r.failed };
  }
  // One PR of several merged on its own: the rest wait, and the ticket stays ready.
  const left = ticketRepos(db, o.id).filter((r) => r.pr_number != null && !r.merged_at);
  if (left.length) {
    db.query("UPDATE tickets SET detail = ?, updated_at = ? WHERE id = ?").run(`merged ${merged.join(", ")}; ${left.map((r) => `${r.repo}#${r.pr_number}`).join(", ")} still to merge`, now, o.id);
    return { pr: o.r.pr, merged, partial: true };
  }
  finishPr(db, { repo: o.repo, id: o.id, run, now, state: "merged", why: `${o.r.method}${note}`, who: o.who });
  return { pr: o.r.pr, merged };
}

export function mergeTicket(db: Database, o: { repo: string; id: number; run?: Run; now?: string; dir?: string; pr?: number }) {
  return recordMerge(db, { ...o, r: mergeOnGithub(db, o) });
}

// The last gate of a blueprint (nothing but `end` after it): merge, in the shipped ones.
export const isLastGate = (s: { next?: string[] }) => (s.next ?? []).every((n) => n === "end");

// Why a ready ticket at a gate: auto must not merge itself now, or null when it may. Cheap:
// database reads and `git log`, so the daemon asks every attempt.
export function autoBlock(db: Database, o: { dir: string; repo: string; id: number; run: Run }): string | null {
  const t = db.query("SELECT * FROM ticket_lead WHERE id = ?").get(o.id) as Record<string, any>;
  let rules: ReturnType<typeof checkReady>;
  try { rules = checkReady(db, o); } catch (e) { return (e as Error).message; }
  const failing = rules.find((r) => r.result === "fail");
  if (failing) return `ready rule ${failing.rule} fails: ${failing.detail}`;
  // A broken check proves nothing, so nothing vouches for the change: a person merges it.
  const broken = rules.find((r) => r.result === "broken");
  if (broken) return `⚠ check broken (${broken.rule}): ${broken.detail}`;
  if (db.query("SELECT 1 FROM review_rounds WHERE ticket = ? AND closed_at IS NULL").get(o.id)) return "a review round is open";
  const use = budgetUse(t as any, budgetCap(db, o.repo));
  if (use.frac >= 1) return `over budget (${use.text})`;
  const open = db.query("SELECT n, verdict FROM comments WHERE ticket = ? AND (verdict IS NULL OR verdict = 'escalate') ORDER BY n").all(o.id) as { n: number; verdict: string | null }[];
  if (open.length) return `unresolved review comments: ${open.map((c) => `C${c.n}${c.verdict ? " (escalated)" : ""}`).join(", ")}`;
  return null;
}

// Every tick: ready tickets whose last gate is `auto` merge themselves, by the code `m` uses.
// The gh calls run outside any transaction; `commit` is the short one that records the result
// (change() in the daemon). A ticket that may not merge says why in its detail and waits for you:
// `m` still works. A failing gh is tried again after a minute.
export function autoMerge(db: Database, o: { dir: string; repo: string; run?: Run; now?: string; commit: (fn: () => void) => void; log?: (s: string) => void }) {
  const run = o.run ?? sh;
  const now = o.now ?? new Date().toISOString();
  const done: number[] = [];
  const ready = db.query("SELECT id, stage, blueprint, detail FROM ticket_lead WHERE state = 'ready' AND location != 'cloud'").all() as { id: number; stage: string; blueprint: string; detail: string | null }[];
  for (const t of ready) {
    let gate: BlueprintStage | undefined;
    try { gate = Object.entries(loadBlueprint(o.repo, t.blueprint).stages).find(([k]) => k.toLowerCase() === t.stage)?.[1] as BlueprintStage | undefined; } catch { continue; }
    if (!gate || gate.gate !== "auto" || gate.agent || !isLastGate(gate)) continue;
    const key = `auto_merge_at:${t.id}`;
    const last = getMeta(db, key);
    if (last && Date.parse(now) - Date.parse(last) < 60_000) continue;
    setMeta(db, key, now);
    const say = (detail: string) => {
      if (t.detail === detail) return;
      o.commit(() => { db.query("UPDATE tickets SET detail = ?, updated_at = ? WHERE id = ?").run(detail, now, t.id); });
      o.log?.(`factory: #${t.id}: ${detail}`);
    };
    const why = autoBlock(db, { dir: o.dir, repo: o.repo, id: t.id, run });
    if (why) { say(`auto merge waits for you: ${why}`); continue; }
    let r: GithubMerge;
    try { r = mergeOnGithub(db, { repo: o.repo, id: t.id, run }); }
    catch (e) { say(`auto merge failed: ${(e as Error).message}`); continue; }
    const note = "merged automatically (gate: auto)";
    o.commit(() => {
      const row = db.query("SELECT state FROM tickets WHERE id = ?").get(t.id) as { state: string } | null;
      if (row?.state !== "ready") return; // merged on GitHub, or sent back, while gh ran
      const res = recordMerge(db, { repo: o.repo, id: t.id, r, run, now, who: "daemon", note });
      if (!res.failed) db.query("INSERT INTO decisions (ticket, who, what, why, at) VALUES (?, 'daemon', ?, ?, ?)").run(t.id, note, res.merged.join(", "), now);
    });
    const failed = r.failed;
    o.log?.(failed ? `factory: #${t.id}: merged ${r.merged.map((m) => m.slug).join(", ")}, then stopped: ${failed}` : `factory: #${t.id}: ${note}`);
    if (!failed) done.push(t.id);
  }
  return done;
}

// `factory merge-order <id> a/b c/d`: the plan's (or your) merge order, every repo once.
export function setMergeOrder(db: Database, o: { id: number; slugs: string[]; now: string }) {
  const t = db.query("SELECT state FROM tickets WHERE id = ?").get(o.id) as { state: string } | null;
  if (!t) throw new Error(`no ticket ${o.id}`);
  if (t.state === "merged" || t.state === "closed") throw new Error(`#${o.id} is ${t.state}`);
  const repos = ticketRepos(db, o.id).map((r) => r.repo);
  if (o.slugs.length !== repos.length || !repos.every((r) => o.slugs.includes(r)))
    throw new Error(`name each of #${o.id}'s repos once: ${repos.join(", ")}`);
  o.slugs.forEach((s, i) => setWork(db, o.id, { merge_pos: i }, s));
  db.query("INSERT INTO decisions (ticket, who, what, at) VALUES (?, ?, ?, ?)").run(o.id, "you", `merge order: ${o.slugs.join(", ")}`, o.now);
}

// A ticket's PR is over: merged (by `m`, or on GitHub) or closed unmerged. The gate
// ends and, as the plan says, the worktree goes; the branch and the .md files stay.
// A worktree with uncommitted work is left for a person to look at.
export function finishPr(db: Database, o: { repo: string; id: number; run: Run; now: string; state: "merged" | "closed"; why: string | null; who?: string }) {
  const pr = (db.query("SELECT pr_number FROM ticket_lead WHERE id = ?").get(o.id) as { pr_number: number }).pr_number;
  db.query("UPDATE stages SET ended_at = ? WHERE ticket = ? AND ended_at IS NULL").run(o.now, o.id);
  db.query("DELETE FROM planned WHERE ticket = ?").run(o.id);
  db.query("UPDATE tickets SET state = ?, detail = NULL, needs_kind = NULL, needs_text = NULL, updated_at = ? WHERE id = ?").run(o.state, o.now, o.id);
  // Every repo's PR stops being watched, not only the lead's. Merged: each repo is (one merged
  // earlier keeps its time). Closed: a repo whose PR did merge stays merged.
  setWork(db, o.id, { pr_watched: 0 }); // the lead's row, made if the ticket had none
  db.query(`UPDATE ticket_repos SET pr_watched = 0${o.state === "merged" ? ", merged_at = COALESCE(merged_at, ?)" : ""} WHERE ticket = ?`)
    .run(...((o.state === "merged" ? [o.now, o.id] : [o.id]) as any[]));
  db.query("INSERT INTO decisions (ticket, who, what, why, at) VALUES (?, ?, ?, ?, ?)").run(o.id, o.who ?? "you", pr == null ? `${o.state} with no PR` : `${o.state} PR #${pr}`, o.why, o.now);
  journal(db, { ticket: o.id, kind: o.state, text: `${pr == null ? `${o.state} with no PR` : `${o.state} PR #${pr}`} by ${o.who ?? "you"}${o.why ? ` (${o.why})` : ""}`, ref: pr == null ? null : `pr:${pr}`, at: o.now });
  recordOutcome(db, { repo: o.repo, id: o.id, state: o.state, now: o.now }); // the experiments' outcome, and any shift it makes
  // Every repo's worktree goes; one with uncommitted work stays (and so does the space's id).
  const repos = ticketRepos(db, o.id).filter((r) => r.worktree);
  if (repos.length) closeSpace(o.run, (db.query("SELECT space FROM tickets WHERE id = ?").get(o.id) as { space: string | null }).space);
  let left = 0;
  for (const r of repos) {
    if (o.run(["git", "-C", r.path, "worktree", "remove", r.worktree!]).code === 0) setWork(db, o.id, { worktree: null }, r.repo);
    else left++;
  }
  if (repos.length && !left) db.query("UPDATE tickets SET space = NULL WHERE id = ?").run(o.id);
}

// Where a person's note restarts work: an agent stage. A check or gate can't act on a
// note, so a check hands over to its on_fail stage, and anything else to the start.
export function restartStage(b: Blueprint, at: string | null) {
  const s = at ? (b.stages[at] as BlueprintStage | undefined) : undefined;
  if (s?.agent || s?.parallel) return at!; // a group starts all its branches again
  if (s?.check && s.on_fail && b.stages[s.on_fail]?.agent) return s.on_fail;
  return b.start;
}

// The stage that fixes what review found: the on_fail of the last stage before the pr
// stage that has one (implement in the shipped blueprints), else the start.
export function fixStage(b: Blueprint) {
  const path = [b.start, ...plannedPath(b, b.start)];
  const pr = path.findIndex((n) => (b.stages[n] as BlueprintStage).requires === "ready");
  const before = path.slice(0, pr < 0 ? path.length : pr).reverse().find((n) => (b.stages[n] as BlueprintStage).on_fail);
  return restartStage(b, before ? (b.stages[before] as BlueprintStage).on_fail! : b.start);
}

// Appends a note and returns how to take it back: the file isn't in the transaction,
// so a restart that fails must not leave its note behind to be written twice.
function note(dir: string, id: number, file: string, heading: string, text: string) {
  const folder = join(dir, "tickets", String(id));
  mkdirSync(folder, { recursive: true });
  const path = join(folder, file);
  const had = existsSync(path) ? statSync(path).size : null;
  appendFileSync(path, `${had != null ? "\n" : `# ${file.replace(".md", "")}\n\n`}## ${heading}\n\n${text.trim()}\n`);
  return () => (had == null ? unlinkSync(path) : truncateSync(path, had));
}

function withNote<T>(undo: () => void, fn: () => T): T {
  try { return fn(); } catch (e) { undo(); throw e; }
}

// `kind`: the journal's name for why it restarted (send-back, review, answer, talk).
export function restart(db: Database, o: { dir: string; repo: string; id: number; run: Run; now: string; stage: string; b: Blueprint; who: string; why: string; by?: string; opening?: string; kind: string }) {
  db.query("UPDATE tickets SET state = 'running', needs_kind = NULL, needs_text = NULL, retries = 0, updated_at = ? WHERE id = ?").run(o.now, o.id);
  const decision = db.query("INSERT INTO decisions (ticket, who, what, why, at) VALUES (?, ?, ?, ?, ?)").run(o.id, o.by ?? "you", o.who, o.why, o.now).lastInsertRowid;
  journal(db, { ticket: o.id, kind: o.kind, text: `${o.by ?? "you"}: ${o.who}, back to ${o.stage}: ${o.why}`, ref: `decision:${decision}`, at: o.now });
  return { stage: o.stage, terminal: startStage(db, { dir: o.dir, repo: o.repo, id: o.id, run: o.run, now: o.now, blueprint: o.b, stage: o.stage, opening: o.opening }) };
}

// `factory skip <id>` / `factory force <id> <Stage>`: the person overrides the blueprint. Whatever the
// ticket is doing ends (open terminals are closed); it enters the next planned stage (skip) or the named
// one (force), any stage, check or gate included. Logged in decisions, and in GATES.md so the PR says so.
export function override(db: Database, o: { dir: string; repo: string; id: number; stage?: string; why?: string; run?: Run; now?: string }) {
  const run = o.run ?? sh;
  const now = o.now ?? new Date().toISOString();
  const t = db.query("SELECT * FROM ticket_lead WHERE id = ?").get(o.id) as Record<string, any> | null;
  if (!t) throw new Error(`no ticket ${o.id}`);
  if (!t.worktree || !["running", "parked", "paused", "ready"].includes(t.state)) throw new Error(`#${o.id} is ${t.state}${t.worktree ? "" : " with no worktree"}; only a started, unfinished ticket takes an override`);
  const b = loadBlueprint(o.repo, t.blueprint);
  const names = Object.keys(b.stages);
  const named = o.stage ? names.find((n) => n.toLowerCase() === o.stage!.toLowerCase())
    : plannedPath(b, t.stage).find((n) => names.includes(n));
  // A branch runs only inside its group: forcing one starts the whole group.
  const to = names.find((n) => named && b.stages[n].parallel?.includes(named)) ?? named;
  if (!to) throw new Error(o.stage ? `${t.blueprint} has no stage "${o.stage}": ${names.join(", ")}` : `${t.stage} is the last stage; nothing to skip to`);
  const open_ = db.query("SELECT terminal FROM sessions WHERE ticket = ? AND ended_at IS NULL AND terminal IS NOT NULL").all(o.id) as { terminal: string }[];
  endSessions(db, { ticket: o.id, at: now, why: `you moved it to ${to}` });
  const what = o.stage ? `forced into ${to}` : `skipped ${t.stage ?? "its stage"} to ${to}`;
  const undo = note(o.dir, o.id, "GATES.md", `Override by you · ${now.slice(0, 16).replace("T", " ")}`, `You ${what} (it was at ${t.stage ?? "start"}).${o.why ? ` ${o.why}` : ""} Mention it in PR.md.`);
  const r = withNote(undo, () => restart(db, { ...o, run, now, b, stage: to, who: what, why: o.why ?? "", kind: "override" }));
  for (const s of open_) run(["hc", "kill", s.terminal]);
  return r;
}

// `factory answer <id> judgment`: the agent decides each open question itself.
export const JUDGMENT = /^\s*(judg(e)?ment|use your judg(e)?ment)\s*\.?\s*$/i;
export const JUDGMENT_ANSWER = "Use your judgment: take your recommended (first) option, and record the guess in HANDOFF.md under open decisions.";

const gateOf = (b: Blueprint, t: { stage: string }) => {
  const s = Object.entries(b.stages).find(([k]) => k.toLowerCase() === t.stage)?.[1] as BlueprintStage | undefined;
  return s && !s.agent && s.gate === "human" ? s : null;
};

// `factory accept`: a ready ticket at a last human gate with no PR (research's review) is done.
export function acceptGate(db: Database, o: { repo: string; id: number; run?: Run; now?: string }) {
  const t = db.query("SELECT * FROM ticket_lead WHERE id = ?").get(o.id) as Record<string, any> | null;
  if (!t) throw new Error(`no ticket ${o.id}`);
  const gate = t.state === "ready" && t.pr_number == null ? gateOf(loadBlueprint(o.repo, t.blueprint), t) : null;
  if (!gate || !isLastGate(gate)) throw new Error(`#${o.id} is ${t.state}${t.pr_number == null ? "" : " with a PR"}; accept is for a ticket waiting at its last human gate with no PR`);
  finishPr(db, { repo: o.repo, id: o.id, run: o.run ?? sh, now: o.now ?? new Date().toISOString(), state: "merged", why: `accepted at ${t.stage}` });
  return { stage: t.stage };
}

// `x`: a ready PR goes back with a note. The open PR stays; the pr stage updates it.
export function sendBack(db: Database, o: { dir: string; repo: string; id: number; note: string; run?: Run; now?: string; pr?: number }) {
  const run = o.run ?? sh;
  const now = o.now ?? new Date().toISOString();
  const t = db.query("SELECT * FROM ticket_lead WHERE id = ?").get(o.id) as Record<string, any> | null;
  if (!t) throw new Error(`no ticket ${o.id}`);
  const b = t.state === "ready" ? loadBlueprint(o.repo, t.blueprint) : null;
  // A ready ticket at a human gate with no PR (research's review): back to the gate's on_fail.
  const gate = b && t.pr_number == null ? gateOf(b, t) : null;
  if (t.state !== "ready" || (t.pr_number == null && !gate?.on_fail)) throw new Error(`#${o.id} is ${t.state}${t.pr_number == null ? " with no PR" : ""}; only a ready PR goes back`);
  if (!o.note.trim()) throw new Error("say what to change: factory send-back <id> <note…>");
  if (gate) {
    const undo = note(o.dir, o.id, "REVIEW.md", `Sent back by you · ${now.slice(0, 16).replace("T", " ")} · ${t.stage}`, o.note);
    return withNote(undo, () => restart(db, { ...o, run, now, b: b!, stage: restartStage(b!, gate.on_fail!), who: `sent ${t.stage} back`, why: o.note.trim(), kind: "send-back" }));
  }
  const number = o.pr == null ? t.pr_number : prRepo(ticketRepos(db, o.id), o.id, o.pr).pr_number;
  const undo = note(o.dir, o.id, "REVIEW.md", `Sent back by you · ${now.slice(0, 16).replace("T", " ")} · PR #${number}`, o.note);
  return withNote(undo, () => restart(db, { ...o, run, now, b: b!, stage: fixStage(b!), who: `sent PR #${number} back`, why: o.note.trim(), kind: "send-back" }));
}

// The PR watcher: reviewers' comments on a ready PR send it back like `x` does, by the daemon.
export function reviewBack(db: Database, o: { dir: string; repo: string; id: number; heading: string; text: string; run: Run; now: string; park?: string }) {
  const t = db.query("SELECT * FROM ticket_lead WHERE id = ?").get(o.id) as Record<string, any>;
  const b = loadBlueprint(o.repo, t.blueprint);
  const undo = note(o.dir, o.id, "REVIEW.md", o.heading, o.text);
  // Out of unattended review rounds: the comments wait in REVIEW.md, and `u` runs the fix stage.
  if (o.park) {
    db.query("UPDATE stages SET ended_at = ? WHERE ticket = ? AND ended_at IS NULL").run(o.now, o.id);
    db.query("UPDATE tickets SET state = 'parked', stage = ?, needs_kind = 'parked', needs_text = ?, updated_at = ? WHERE id = ?").run(fixStage(b), o.park, o.now, o.id);
    journal(db, { ticket: o.id, kind: "review", text: `${o.heading}; parked: ${o.park}`, at: o.now });
    return { parked: true };
  }
  return withNote(undo, () => restart(db, { ...o, b, stage: fixStage(b), who: `review comments on PR #${t.pr_number}`, why: o.heading, by: "daemon", kind: "review" }));
}

// `u`: answer a parked ticket and run the stage it stopped at again.
export function answer(db: Database, o: { dir: string; repo: string; id: number; text: string; run?: Run; now?: string }): Record<string, any> {
  const run = o.run ?? sh;
  const now = o.now ?? new Date().toISOString();
  const t = db.query("SELECT * FROM ticket_lead WHERE id = ?").get(o.id) as Record<string, any> | null;
  if (!t) throw new Error(`no ticket ${o.id}`);
  // A proposed split: yes makes the parts, no goes on as one ticket.
  if (t.needs_kind === "question" && pendingParts(db, o.id).length) {
    const yes = /^\s*(y|yes|approve|ok|split)\b/i.test(o.text), no = /^\s*(n|no|reject|keep)\b/i.test(o.text);
    if (yes === no) throw new Error(`#${o.id} has a split proposed: answer approve (make the parts) or reject (one ticket)`);
    return { stage: t.stage, ...decideSplit(db, { dir: o.dir, repo: o.repo, id: o.id, approve: yes, run, now }) };
  }
  if (JUDGMENT.test(o.text)) o = { ...o, text: JUDGMENT_ANSWER };
  if (t.state === "grooming" && t.needs_kind === "question")
    return { stage: "groom", ...answerQuestions(db, { dir: o.dir, repo: o.repo, id: o.id, text: o.text, by: "you", where: "herdr", run, now }) };
  if (t.state !== "parked") throw new Error(`#${o.id} is ${t.state}; only a parked ticket waits for an answer`);
  if (!o.text.trim()) throw new Error("type an answer: factory answer <id> <text…>");
  if (!t.worktree) throw new Error(`#${o.id} has no worktree; factory start ${o.id}`);
  const b = loadBlueprint(o.repo, t.blueprint);
  const undo = note(o.dir, o.id, "GATES.md", `Parked · ${now.slice(0, 16).replace("T", " ")}`, `${t.needs_text ?? "Stopped."}\n\n**Your answer:** ${o.text.trim()}`);
  for (const q of db.query("SELECT n FROM questions WHERE ticket = ? AND answer IS NULL ORDER BY n").all(o.id) as { n: number }[])
    journal(db, { ticket: o.id, kind: "answer", text: `A${q.n} from you: ${o.text.trim()}`, ref: `question:${q.n}`, at: now });
  db.query("UPDATE questions SET answer = ?, answered_by = 'you', answered_at = ? WHERE ticket = ? AND answer IS NULL").run(o.text.trim(), now, o.id);
  return withNote(undo, () => restart(db, { ...o, run, now, b, stage: restartStage(b, t.stage), who: "answered and restarted", why: o.text.trim(), kind: "answer" }));
}

// What a talk-it-through session does first: ask the person, in its terminal, what stopped the ticket.
export function talkOpening(o: { stage: string; why: string | null; questions: { n: number; kind: string; text: string }[]; folder: string }) {
  return [
    "## First: talk it through with the person",
    `This ticket stopped at its ${o.stage} stage to wait for the person: ${o.why ?? "it parked."}`,
    ...(o.questions.length ? [["The open questions:", ...o.questions.map((q) => `- Q${q.n} (${q.kind}): ${q.text}`)].join("\n")] : []),
    "The person opened this session to answer. Before anything else, ask them about it here, in this terminal, with your question tool (AskUserQuestion; give the options you see, your pick first). Wait for the answer: don't guess it, and don't end the session while you wait.",
    `Then write each question and its answer in ${o.folder}/GATES.md under "## Q<n> · answered by the person in the terminal", so later sessions follow it, and carry on with the stage.`,
  ].join("\n\n");
}

// `u` on a parked ticket that waits on a question (or `factory talk <id>`): no answer box. A fresh
// session of the stage it stopped at starts in a visible terminal, asks the person first, and goes on.
// Its open questions are closed here; the answers are the ones given in the terminal (GATES.md).
export function talk(db: Database, o: { dir: string; repo: string; id: number; run?: Run; now?: string }) {
  const run = o.run ?? sh;
  const now = o.now ?? new Date().toISOString();
  const t = db.query("SELECT * FROM ticket_lead WHERE id = ?").get(o.id) as Record<string, any> | null;
  if (!t) throw new Error(`no ticket ${o.id}`);
  if (t.state !== "parked") throw new Error(`#${o.id} is ${t.state}; only a parked ticket is talked through (a live agent asks in its terminal: e opens it)`);
  if (!t.worktree) throw new Error(`#${o.id} has no worktree; factory start ${o.id}`);
  const b = loadBlueprint(o.repo, t.blueprint);
  const stage = restartStage(b, t.stage);
  const questions = db.query("SELECT n, kind, text FROM questions WHERE ticket = ? AND answer IS NULL ORDER BY n").all(o.id) as { n: number; kind: string; text: string }[];
  const opening = talkOpening({ stage: t.stage ?? stage, why: t.needs_text, questions, folder: join(o.dir, "tickets", String(o.id)) });
  db.query("UPDATE questions SET answer = 'asked in the terminal (GATES.md)', answered_by = 'terminal', answered_at = ? WHERE ticket = ? AND answer IS NULL").run(now, o.id);
  return restart(db, { ...o, run, now, b, stage, opening, who: `talking it through in the ${stage} terminal`, why: t.needs_text ?? "parked", kind: "talk" });
}

// `p` on a running ticket: its agent stops now; the stage it was in is remembered.
export function pause(db: Database, o: { id: number; run?: Run; now?: string; who?: string }) {
  const run = o.run ?? sh;
  const now = o.now ?? new Date().toISOString();
  const t = db.query("SELECT state, stage FROM ticket_lead WHERE id = ?").get(o.id) as { state: string; stage: string | null } | null;
  if (!t) throw new Error(`no ticket ${o.id}`);
  if (t.state !== "running") throw new Error(`#${o.id} is ${t.state}; only a running ticket pauses`);
  if ((db.query("SELECT location FROM ticket_lead WHERE id = ?").get(o.id) as any).location === "cloud") throw new Error(`#${o.id} is in the cloud; bring it back first (⇧L)`);
  const open_ = db.query("SELECT terminal FROM sessions WHERE ticket = ? AND ended_at IS NULL AND terminal IS NOT NULL").all(o.id) as { terminal: string }[];
  endSessions(db, { ticket: o.id, at: now, why: "paused" });
  db.query("UPDATE stages SET ended_at = ?, detail = 'paused' WHERE ticket = ? AND ended_at IS NULL").run(now, o.id);
  db.query("UPDATE tickets SET state = 'paused', detail = NULL, resume_at = NULL, updated_at = ? WHERE id = ?").run(now, o.id);
  db.query("INSERT INTO decisions (ticket, who, what, at) VALUES (?, ?, ?, ?)").run(o.id, o.who ?? "you", `paused at ${t.stage ?? "start"}`, now);
  journal(db, { ticket: o.id, kind: "pause", text: `${o.who ?? "you"}: paused at ${t.stage ?? "start"}`, at: now });
  // Last, so a failed kill (the terminal already gone) leaves the pause recorded.
  for (const s of open_) run(["hc", "kill", s.terminal]);
  return { stage: t.stage, killed: open_.map((s) => s.terminal) };
}

// `p` again: a fresh session for the stage it paused in. The pr stage has no agent;
// it goes back to waiting on the ready rules, which the daemon checks every tick.
export function resume(db: Database, o: { dir: string; repo: string; id: number; run?: Run; now?: string }) {
  const run = o.run ?? sh;
  const now = o.now ?? new Date().toISOString();
  const t = db.query("SELECT * FROM ticket_lead WHERE id = ?").get(o.id) as Record<string, any> | null;
  if (!t) throw new Error(`no ticket ${o.id}`);
  if (t.state !== "paused") throw new Error(`#${o.id} is ${t.state}; only a paused ticket resumes`);
  closeChat(db, { id: o.id, run, now, resume: false, why: "the ticket resumed" }); // your chat session, if open: never two agents on the worktree
  if (pendingParts(db, o.id).length) throw new Error(`#${o.id} has a split proposed: factory split ${o.id} approve|reject`);
  if (childrenOf(db, o.id).length) throw new Error(`#${o.id} is split into ${childrenOf(db, o.id).map((c) => `#${c.id}`).join(", ")}; it closes when they're done`);
  // Paused before it ever started (pulled back while queued): "keep" puts it back in the queue.
  if (!t.worktree) {
    db.query("UPDATE tickets SET state = 'queued', needs_kind = NULL, needs_text = NULL, updated_at = ? WHERE id = ?").run(now, o.id);
    db.query("INSERT INTO decisions (ticket, who, what, at) VALUES (?, 'you', 'kept it; back in the queue', ?)").run(o.id, now);
    journal(db, { ticket: o.id, kind: "resume", text: "you: kept it; back in the queue", at: now });
    return { stage: null, terminal: null };
  }
  const b = loadBlueprint(o.repo, t.blueprint);
  db.query("UPDATE tickets SET state = 'running', needs_kind = NULL, needs_text = NULL, updated_at = ? WHERE id = ?").run(now, o.id);
  db.query("INSERT INTO decisions (ticket, who, what, at) VALUES (?, 'you', 'resumed', ?)").run(o.id, now);
  journal(db, { ticket: o.id, kind: "resume", text: `you: resumed at ${t.stage}`, at: now });
  // A pr stage with no agent only waits for its rules; one with an agent (it writes PR.md) reruns.
  if ((b.stages[t.stage] as BlueprintStage | undefined)?.requires === "ready" && !b.stages[t.stage]?.agent) {
    enterStage(db, o.id, title(t.stage), null, plannedPath(b, t.stage).map(title), now);
    return { stage: t.stage, terminal: null };
  }
  const stage = restartStage(b, t.stage);
  return { stage, terminal: startStage(db, { dir: o.dir, repo: o.repo, id: o.id, run, now, blueprint: b, stage }) };
}

// `d`: what the ticket changed, as `git diff` text: its worktree (uncommitted work
// too) against where its branch left the repo's current branch. A cross-repo ticket's
// repos come one after another, each path under its repo's name (web/src/app.ts).
export function ticketDiff(db: Database, o: { repo: string; id: number; run?: Run; pr?: number }) {
  const run = o.run ?? sh;
  if (!db.query("SELECT 1 FROM tickets WHERE id = ?").get(o.id)) throw new Error(`no ticket ${o.id}`);
  const repos = ticketRepos(db, o.id);
  if (!repos[0].worktree) throw new Error(`#${o.id} has no worktree: it hasn't started, or it merged and its worktree was removed`);
  const only = o.pr == null ? null : prRepo(repos, o.id, o.pr);
  return repos.filter((r) => r.worktree && (!only || r === only)).map((r) => {
    const base = run(["git", "-C", r.path, "symbolic-ref", "--short", "HEAD"]);
    if (base.code !== 0) throw new Error(`can't tell ${r.repo}'s branch: ${base.out}`);
    const from = run(["git", "-C", r.worktree!, "merge-base", base.out, "HEAD"]);
    if (from.code !== 0) throw new Error(`git merge-base failed: ${from.out}`);
    const prefix = repos.length > 1 ? ["--src-prefix", `a/${r.repo.slice(r.repo.indexOf("/") + 1)}/`, "--dst-prefix", `b/${r.repo.slice(r.repo.indexOf("/") + 1)}/`] : [];
    const diff = run(["git", "-C", r.worktree!, "--no-optional-locks", "diff", "--no-color", "--no-ext-diff", ...prefix, from.out]);
    if (diff.code !== 0) throw new Error(`git diff failed: ${diff.out}`);
    return diff.out;
  }).filter(Boolean).join("\n");
}
