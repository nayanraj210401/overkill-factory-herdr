// Ticket lead, part 2: the daemon's eyes, with no model calls. factory.yaml ticket_lead turns it
// on; each tick it notices an agent gone silent and the moments a lead would care about, writes
// them to the ticket's journal (ticket_events) and keeps a LEAD.md skeleton per ticket.
// Off (the default): nothing is read, written or journaled.
import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getMeta, listRepos, setMeta, ticketRepos } from "./db.ts";
import { agentRepos, loadAgent } from "./agents.ts";
import { deliverToRepoAgents } from "./ask.ts";
import { digestBlock } from "./digest.ts";
import { emit, emitOnce } from "./events.ts";
import { withFactory } from "./herdr.ts";
import { claudeSession, endSessions, journal, journalSessionStart } from "./journal.ts";
import { liveTerminals } from "./live.ts";
import { DEFAULT_MODEL, pinModel } from "./models.ts";
import { agentSettings, readFactory, settleOutput, sh, type Run } from "./runner.ts";
import { RULE_MARK, ruleLine, type Rule } from "./ready.ts";

export const RISKS = ["low-risk", "medium-risk", "high-risk"];
export const LEAD_EVENTS = ["lead-idle", "lead-stage-ended", "lead-pr-event", "lead-person-message"];

export type LeadConfig = { enabled: boolean; idle_minutes: number; escalate: string[]; lead_cap: number };

// enabled reads on/off and, since YAML turns bare on/off into booleans, true/false.
export function leadConfig(repo: string): LeadConfig {
  const c = ((readFactory(repo) as any).ticket_lead ?? {}) as Record<string, any>;
  const cap = parseFloat(String(c.lead_cap ?? "10"));
  return {
    enabled: c.enabled === true || c.enabled === "on",
    idle_minutes: Number(c.idle_minutes) > 0 ? Number(c.idle_minutes) : 10,
    escalate: Array.isArray(c.escalate) ? c.escalate : ["medium-risk", "high-risk"],
    lead_cap: (cap > 1 ? cap : cap * 100) / 100 || 0.1,
  };
}

export const LEAD_MODES = ["always", "sleep"] as const;
export type LeadSleep = { mode: "always" | "sleep"; keep: number; sleep_minutes: number };

// ticket_lead.mode: always (default: one lead session kept until merge or close) or sleep (no standing
// session: the lead wakes on an event, acts and ends). keep: how many recent journal events a wake loads.
// sleep_minutes: how long a woken lead sits idle, with nothing waiting for it, before it is put to sleep.
// Read apart from leadConfig so the default config reads exactly as before.
export function leadSleepConfig(repo: string): LeadSleep {
  const c = ((readFactory(repo) as any).ticket_lead ?? {}) as Record<string, any>;
  return {
    mode: c.mode === "sleep" ? "sleep" : "always",
    keep: Number.isInteger(c.keep) && c.keep > 0 ? c.keep : 12,
    sleep_minutes: Number(c.sleep_minutes) > 0 ? Number(c.sleep_minutes) : 2,
  };
}

// Where the ticket lead is on, the lead drives: it starts each step, reads each result and decides
// what follows. The daemon records a run's end and tells the lead; it never advances the ticket.
// Where it is off, the engine advances tickets itself, as before. Every branch of that split asks this.
export const leadDrives = (repo: string) => leadConfig(repo).enabled;

// For factory validate: the ticket_lead errors the shape rules can't say.
export function leadErrors(doc: any): string[] {
  const c = doc?.ticket_lead;
  if (!c || typeof c !== "object") return [];
  const errors: string[] = [];
  const en = c.enabled;
  if (en !== undefined && ![true, false, "on", "off"].includes(en)) errors.push("ticket_lead.enabled: on or off");
  if (c.idle_minutes !== undefined && !(typeof c.idle_minutes === "number" && c.idle_minutes > 0)) errors.push("ticket_lead.idle_minutes: minutes, more than 0");
  if (c.escalate !== undefined && !(Array.isArray(c.escalate) && c.escalate.every((r: unknown) => RISKS.includes(r as string))))
    errors.push(`ticket_lead.escalate: a list of ${RISKS.join(", ")}`);
  if (c.mode !== undefined && !(LEAD_MODES as readonly unknown[]).includes(c.mode)) errors.push(`ticket_lead.mode: ${LEAD_MODES.join(" or ")}`);
  if (c.keep !== undefined && !(Number.isInteger(c.keep) && c.keep > 0)) errors.push("ticket_lead.keep: how many recent events a wake loads, a whole number above 0");
  if (c.sleep_minutes !== undefined && !(typeof c.sleep_minutes === "number" && c.sleep_minutes > 0)) errors.push("ticket_lead.sleep_minutes: minutes, more than 0");
  if (c.lead_cap !== undefined && !(parseFloat(String(c.lead_cap)) > 0 && parseFloat(String(c.lead_cap)) <= 100)) errors.push("ticket_lead.lead_cap: a share of budget.per_ticket, like 10%");
  return errors;
}

// factory.yaml's text with ticket_lead.enabled set, edited in place (other lines and comments stay).
// Handles a block (`ticket_lead:` then indented keys), a flow map (`ticket_lead: { ... }`) and no
// ticket_lead at all.
export function withLeadEnabled(yaml: string, on: boolean) {
  const v = on ? "on" : "off";
  const lines = yaml.split("\n");
  const i = lines.findIndex((l) => /^ticket_lead:/.test(l));
  if (i < 0) return `${yaml}${yaml && !yaml.endsWith("\n") ? "\n" : ""}ticket_lead:\n  enabled: ${v}\n`;
  const flow = lines[i].match(/^ticket_lead:\s*\{(.*)\}\s*(#.*)?$/);
  if (flow) {
    const body = /\benabled:/.test(flow[1]) ? flow[1].replace(/\benabled:\s*[^,}]*?(\s*)(?=,|$)/, `enabled: ${v}$1`) : ` enabled: ${v},${flow[1]}`;
    lines[i] = `ticket_lead: {${body}}${flow[2] ? ` ${flow[2]}` : ""}`;
    return lines.join("\n");
  }
  let end = i + 1;
  while (end < lines.length && (lines[end] === "" || /^\s/.test(lines[end]))) end++;
  const at = lines.slice(i + 1, end).findIndex((l) => /^\s+enabled:/.test(l));
  if (at >= 0) lines[i + 1 + at] = lines[i + 1 + at].replace(/^(\s+enabled:)\s*[^#\n]*?(\s*#.*)?$/, (_m, k, note = "") => `${k} ${v}${note}`);
  else lines.splice(i + 1, 0, `  enabled: ${v}`);
  return lines.join("\n");
}

// `factory config set ticket_lead.enabled on|off`: writes the lead repo's factory.yaml; refuses a result that doesn't validate.
export function setLeadEnabled(repo: string, raw: string) {
  if (!["on", "off", "true", "false"].includes(raw)) throw new Error(`factory config set ticket_lead.enabled: expected on or off, got ${JSON.stringify(raw ?? "")}`);
  const file = join(repo, ".factory", "factory.yaml");
  const before = existsSync(file) ? readFileSync(file, "utf8") : "";
  const on = raw === "on" || raw === "true";
  const after = withLeadEnabled(before, on);
  const errors = leadErrors(Bun.YAML.parse(after));
  if (errors.length) throw new Error(`${file}: ${errors[0]}; fix it first (factory validate)`);
  if (after !== before) writeFileSync(file, after);
  return { file, value: on, changed: after !== before };
}

// Tokens the ticket's lead sessions spent (they are in the ticket's own total too) against the
// lead's share of the ticket's budget.
export function leadUse(db: Database, id: number, cap: number) {
  const u = db.query("SELECT COALESCE(SUM(tokens_in), 0) AS i, COALESCE(SUM(tokens_out), 0) AS o FROM sessions WHERE ticket = ? AND agent = 'lead'").get(id) as { i: number; o: number };
  const t = db.query("SELECT budget_in, budget_out FROM tickets WHERE id = ?").get(id) as { budget_in: number; budget_out: number } | null;
  const cin = (t?.budget_in ?? 0) * cap, cout = (t?.budget_out ?? 0) * cap;
  return { input: u.i, output: u.o, cap: { input: cin, output: cout }, over: (cin > 0 && u.i >= cin) || (cout > 0 && u.o >= cout) };
}

// Silent: Herdr says not working, and no token delta for idle_minutes (or since it started).
export function isIdle(o: { status?: string; lastTokenAt: string; now: string; idleMinutes: number }) {
  return o.status !== "working" && Date.parse(o.now) - Date.parse(o.lastTokenAt) >= o.idleMinutes * 60_000;
}

const skeleton = (db: Database, t: { id: number; title: string; stage: string | null }) => [
  `# Lead notes for #${t.id}`, "", "## Goal", t.title, "", "## PRs",
  ...ticketRepos(db, t.id).map((r) => `- ${r.repo}: ${r.pr_number != null ? `#${r.pr_number}` : "no PR yet"}`),
  "", "## Stage", t.stage ?? "unknown", "", "## Findings", "", "## Open decisions", "", ""].join("\n");

function leadFile(db: Database, dir: string, t: { id: number; title: string; stage: string | null }) {
  const folder = join(dir, "tickets", String(t.id));
  const file = join(folder, "LEAD.md");
  if (existsSync(file)) return; // written once; the lead owns it after
  mkdirSync(folder, { recursive: true });
  writeFileSync(file, skeleton(db, t));
}

export const LEAD = "lead";

// `factory stage-done` where the lead drives: the agent's result is recorded, its session ends, the
// lead hears it as a run-ended event. The ticket stays where it is. A second call finds nothing open.
export function recordStageDone(db: Database, o: { id: number; failed?: string | null; branch?: string; now: string }) {
  const open = db.query(`SELECT id, stage FROM sessions WHERE ticket = ? AND ended_at IS NULL AND COALESCE(agent, '') NOT IN ('lead', 'chat')${o.branch ? " AND stage = ?" : ""}`)
    .all(...(o.branch ? [o.id, o.branch] : [o.id])) as { id: number; stage: string }[];
  const verdict = o.failed ? `failed: ${o.failed}` : "done";
  for (const s of open) {
    endSessions(db, { ticket: o.id, id: s.id, at: o.now, why: o.failed ? `failed: ${o.failed}` : "stage done" });
    emitOnce(db, { ticket: o.id, session: s.id, kind: "run-ended", text: `${s.stage} session ${s.id} ended: ${verdict}`, ref: `session:${s.id}`, at: o.now });
  }
  return open.length;
}

// What the lead session knows: it owns the ticket's thread, and the person talks only to it.
export function leadPrimer(o: { id: number; title: string; folder: string; worktrees: string[]; digest: string; role: string; escalate: string[]; wake?: { why: string; events: string[] } }) {
  return [
    `## You are the lead of factory ticket #${o.id}: ${o.title}`,
    o.wake
      ? "You have no standing session: the factory woke you for one event and you end when you have acted. Every other agent works under you. The person talks only to you; blueprint agents never prompt them."
      : "One long-lived session for this ticket, kept until it merges or closes. Every other agent works under you. The person talks only to you; blueprint agents never prompt them.",
    ...(o.wake ? [
      `Why you were woken: ${o.wake.why}. The digest below and the recent events are all you remember; ${o.folder}/LEAD.md has your earlier decisions.`,
      o.wake.events.length ? `The last ${o.wake.events.length} events:\n${o.wake.events.join("\n")}` : "",
      `Act on what woke you (start a run, answer, park), then update ${o.folder}/LEAD.md with what you decided and why, and run \`factory digest ${o.id} --rebuild\` so the next wake reads it. After that, exit with /exit: the factory wakes you again on the next event.`,
    ] : []),
    "Your duties: (1) answer the questions and blockers of the ticket's agents, and anything a park leaves waiting: from the blueprint, digest, plan and memory. Answer a parked ticket with `factory answer " + o.id + " <text>`; answer a live agent with `factory ask <repo>:<agent> \"<answer>\" --ticket " + o.id + "`. (2) Log each decision in " + o.folder + "/LEAD.md and say why. (3) Unstick an agent that went idle. (4) Groom: decide what the goal already settles.",
    `Escalate to the person only for ${o.escalate.join(" or ")} decisions, once, with a recommendation, or when the ticket's direction leaves its boundaries: \`factory ask overwatch "<what they should decide>" --why "<evidence>"\`. Never run \`factory question\`. Low-risk calls are yours.`,
    `You drive the ticket: the daemon never moves it on its own. Run its blueprint as a checklist. Read the blueprint's steps, then for each one start its worker with \`factory run start ${o.id} <agent> --step <name>\`. ${o.wake ? "Do not wait for a run: you are woken when it ends. Read what" : `Wait with \`factory wait ${o.id} --for run-ended\`, never a sleep loop. Read what`} the run left and rerun the checks with \`factory check ${o.id}\`. Nudge a live worker with \`factory msg run:<id> "<text>"\`, restart a stuck one with \`factory run restart run:<id>\`, and list the ticket's runs with \`factory runs ${o.id}\`. Then move on to the next step, or loop back to an earlier one yourself, and log the call in LEAD.md.`,
    `Agents push their branch and open the PR themselves with \`gh pr create\` (no factory text in the PR body); the daemon opens none. \`factory ready ${o.id}\` is the checklist: run it before you ask for a merge, and it changes nothing. You never merge: the person does, with \`factory merge ${o.id}\` or on GitHub.`,
    `PRs are linked to the ticket and observed, never gated: nothing parks or moves the ticket for a PR, and you hear of each change as a pr-* event. \`pr-comments\`: read the brief file the event names, then start \`factory run start ${o.id} babysitter --step babysit --brief "work from <brief>"\`; the babysitter fixes what is right and answers the rest with \`factory comment ${o.id} C<n> fix|pushback|escalate <reason>\`. \`pr-ci-red\`: fetch the log with \`gh run view --log-failed\` and start the same babysit run with the failing log in its brief. \`pr-conflict\`: start a builder run to merge the base branch in (\`factory run start ${o.id} builder --step merge-base\`). \`pr-merged\`: when every linked PR has merged the daemon settles the ticket itself.`,
    `The ticket's code is in ${o.worktrees.join(", ")}; its files are in ${o.folder}. You never edit code: that is the builder's. When notes arrive, handle each and run the \`factory asks done <id>\` line it gives.`,
    o.role, o.digest,
  ].filter(Boolean).join("\n\n");
}

// The last `keep` journal lines of a ticket, oldest first, one line each, for a woken lead's primer.
function recentEvents(db: Database, id: number, keep: number) {
  const rows = db.query("SELECT kind, text, at FROM ticket_events WHERE ticket = ? ORDER BY id DESC LIMIT ?").all(id, keep) as { kind: string; text: string; at: string }[];
  return rows.reverse().map((r) => `- ${r.at} [${r.kind}] ${r.text.replace(/\s+/g, " ").slice(0, 240)}`);
}

// Sleep mode: what would wake this ticket's lead. A note waiting for it (every run-ended, question,
// failure, pr-* event and person message is queued as one by routeToLead and routeEvents), or a
// started ticket the lead has never had a session on. Null: nothing, stay asleep.
export function wakeReason(db: Database, id: number): string | null {
  const notes = db.query("SELECT text FROM asks WHERE to_agent = ? AND about = ? AND request IS NULL AND delivered_at IS NULL AND done_at IS NULL ORDER BY id").all(LEAD, id) as { text: string }[];
  if (notes.length) return `${notes.length} event${notes.length > 1 ? "s" : ""} waiting, first: ${notes[0].text.replace(/\s+/g, " ").slice(0, 160)}`;
  if (!db.query("SELECT 1 FROM sessions WHERE ticket = ? AND agent = ?").get(id, LEAD)) return "the ticket started and has no lead yet";
  return null;
}

// Sleep mode, one ticket: end a lead session that is gone, or settled (not working, nothing waiting
// for it, sleep_minutes since its last tokens); then start one if something is waiting. Starting
// only when no session is open is what makes two events at once wake it once.
function sleepStep(db: Database, o: { dir: string; repo: string; id: number; run: Run; now: string; live: Map<string, { status?: string }> | null; escalate: string[]; sleep: LeadSleep }) {
  if (!o.live) return; // Herdr can't be read: never end or start on a guess
  const reason = wakeReason(db, o.id);
  const open = db.query(`SELECT s.id, s.terminal, s.started_at, s.tokens_in AS i, s.tokens_out AS o,
      (SELECT MAX(u.at) FROM usage u WHERE u.ticket = s.ticket AND u.at >= s.started_at) AS last_usage
    FROM sessions s WHERE s.ticket = ? AND s.agent = ? AND s.ended_at IS NULL`).all(o.id, LEAD) as { id: number; terminal: string; started_at: string; i: number; o: number; last_usage: string | null }[];
  for (const s of open) {
    const here = s.terminal ? o.live.get(s.terminal) : undefined;
    if (here) {
      const last = [s.started_at, s.last_usage].filter(Boolean).sort().pop()!;
      if (reason || !isIdle({ status: here.status, lastTokenAt: last, now: o.now, idleMinutes: o.sleep.sleep_minutes })) continue;
      o.run(["hc", "kill", s.terminal]);
    }
    endSessions(db, { ticket: o.id, id: s.id, at: o.now, why: here ? "lead slept: nothing left to act on" : "lead slept: it finished and exited", outcome: "done" });
    const u = db.query("SELECT tokens_in AS i, tokens_out AS o FROM sessions WHERE id = ?").get(s.id) as { i: number; o: number } | null;
    journal(db, { ticket: o.id, session: s.id, kind: "lead-sleep", text: `lead slept after ${Math.max(0, Math.round((Date.parse(o.now) - Date.parse(s.started_at)) / 60000))} min${u ? `, ${u.i} tokens in, ${u.o} out` : ""}`, ref: `sleep:${s.id}`, at: o.now, who: "lead" });
  }
  if (open.some((s) => o.live.has(s.terminal) && !isGone(db, s.id)) || !reason) return;
  ensureLead(db, { dir: o.dir, repo: o.repo, id: o.id, run: o.run, now: o.now, live: o.live, escalate: o.escalate, sleep: { keep: o.sleep.keep, why: reason } });
}
const isGone = (db: Database, session: number) => !!(db.query("SELECT ended_at FROM sessions WHERE id = ?").get(session) as { ended_at: string | null } | null)?.ended_at;

// The ticket's lead session: the live one, or a new one. Idempotent; the runner never waits on it.
export function ensureLead(db: Database, o: { dir: string; repo: string; id: number; run: Run; now: string; live?: Map<string, unknown> | null; escalate: string[]; sleep?: { keep: number; why: string } }) {
  const t = db.query("SELECT * FROM ticket_lead WHERE id = ?").get(o.id) as Record<string, any> | null;
  if (!t?.worktree || ["merged", "closed"].includes(t.state)) return null;
  const open = db.query("SELECT id, terminal FROM sessions WHERE ticket = ? AND agent = ? AND ended_at IS NULL ORDER BY id DESC").all(o.id, LEAD) as { id: number; terminal: string }[];
  const alive = open.find((s) => o.live?.has(s.terminal));
  if (alive) return alive.terminal;
  if (!o.live) return open[0]?.terminal ?? null; // Herdr can't be read: never start a second one on a guess
  for (const s of open) endSessions(db, { ticket: o.id, id: s.id, at: o.now, why: "lead terminal gone" });
  const repos = ticketRepos(db, o.id);
  const folder = join(o.dir, "tickets", String(o.id));
  let agent = null as ReturnType<typeof loadAgent>;
  try { agent = loadAgent(agentRepos(db, o.id, o.repo), LEAD); } catch {} // a broken lead.md never stops the tick
  const use = agentSettings(t, LEAD, agent, { harness: "claude", model: DEFAULT_MODEL });
  if (use.harness !== "claude") return null;
  const primer = leadPrimer({ id: o.id, title: t.title, folder, worktrees: repos.flatMap((r) => r.worktree ?? []), digest: digestBlock(db, o.id), role: agent?.prompt ?? "", escalate: o.escalate,
    ...(o.sleep ? { wake: { why: o.sleep.why, events: recentEvents(db, o.id, o.sleep.keep) } } : {}) });
  const dirs = [...repos.flatMap((r) => r.worktree ?? []).slice(1), folder].map((d) => `--add-dir=${d}`);
  const cs = claudeSession(["claude", "--model", pinModel(use.model ?? DEFAULT_MODEL)!, ...dirs, `--append-system-prompt=${primer}`, o.sleep ? `You are the lead of ticket #${o.id}, woken for: ${o.sleep.why}. Read ${folder}/LEAD.md, act, and exit.` : `You are the lead of ticket #${o.id}. Read ${folder}/LEAD.md and wait for notes.`], t.worktree);
  const cmd = withFactory(cs.argv, o.dir, { agent: LEAD, ticket: o.id, repo: repos[0]?.repo });
  const hc = o.run(["hc", "run", "--bg", "--json", "--no-parent", "--outlive-parent", "--name", `f${o.id}-lead`, "--cwd", t.worktree, "--label", `factory.ticket=${o.id}`, "--label", "factory.stage=lead", ...cmd]);
  if (hc.code !== 0) return null;
  let terminal: string;
  try { terminal = JSON.parse(hc.out).address; } catch { return null; }
  const session = Number(db.query("INSERT INTO sessions (ticket, stage, agent, terminal, argv, started_at, cwd, claude_session, transcript) VALUES (?, 'lead', ?, ?, ?, ?, ?, ?, ?)")
    .run(o.id, LEAD, terminal, JSON.stringify(cs.argv), o.now, t.worktree, cs.id, cs.transcript).lastInsertRowid);
  journalSessionStart(db, { ticket: o.id, session, stage: LEAD, agent: LEAD, transcript: cs.transcript, at: o.now, why: o.sleep ? "the ticket's lead, woken for one event" : "the ticket's lead, kept until merge or close" });
  if (o.sleep) journal(db, { ticket: o.id, session, kind: "lead-wake", text: `lead woke: ${o.sleep.why}`, ref: `wake:${session}`, at: o.now, who: "lead" });
  return terminal;
}

// A note to the ticket's lead (a park, a person's message, an idle agent): the lead is asked first.
export function routeToLead(db: Database, o: { id: number; repo: string; text: string; run: Run; now: string }) {
  db.query("INSERT INTO asks (from_agent, to_agent, to_repo, text, about, at) VALUES ('daemon', ?, ?, ?, ?, ?)").run(LEAD, o.repo, o.text, o.id, o.now);
  deliverToRepoAgents(db, { run: o.run, now: o.now });
}

const KINDS: Record<string, string> = { "session-end": "lead-stage-ended", pr: "lead-pr-event", review: "lead-pr-event", answer: "lead-person-message", ask: "lead-person-message" };

export function leadTick(db: Database, o: { dir: string; now: string; run: Run }) {
  const repo = listRepos(db).find((r) => r.lead);
  if (!repo) return;
  const cfg = leadConfig(repo.path);
  if (!cfg.enabled) return;
  const live = liveTerminals(o.run);
  const sleep = leadSleepConfig(repo.path);
  // One lead per started ticket: started once, kept until it merges or closes, then ended.
  for (const t of db.query("SELECT id, state, repo FROM ticket_lead WHERE worktree IS NOT NULL").all() as { id: number; state: string; repo: string | null }[]) {
    if (t.state === "merged" || t.state === "closed") {
      for (const s of db.query("SELECT id, terminal FROM sessions WHERE ticket = ? AND agent = 'lead' AND ended_at IS NULL").all(t.id) as { id: number; terminal: string }[]) {
        if (s.terminal) o.run(["hc", "kill", s.terminal]);
        endSessions(db, { ticket: t.id, id: s.id, at: o.now, why: `ticket ${t.state}` });
      }
      continue;
    }
    if (sleep.mode === "sleep") sleepStep(db, { dir: o.dir, repo: repo.path, id: t.id, run: o.run, now: o.now, live: live as any, escalate: cfg.escalate, sleep });
    else ensureLead(db, { dir: o.dir, repo: repo.path, id: t.id, run: o.run, now: o.now, live, escalate: cfg.escalate });
    // A park waiting on the person goes to the lead first, once per park.
    const w = db.query("SELECT state, needs_kind, needs_text, updated_at FROM tickets WHERE id = ?").get(t.id) as any;
    if (w.state === "parked" && w.needs_text && t.repo && !db.query("SELECT 1 FROM ticket_events WHERE ticket = ? AND kind = 'lead-park' AND ref = ?").get(t.id, `park:${w.updated_at}`)) {
      journal(db, { ticket: t.id, kind: "lead-park", text: `parked: ${w.needs_text}`, ref: `park:${w.updated_at}`, at: o.now, who: "daemon" });
      routeToLead(db, { id: t.id, repo: t.repo, run: o.run, now: o.now, text: `Ticket #${t.id} is parked waiting on the person: ${w.needs_text}. Decide it yourself if it is low risk (factory answer ${t.id} "<answer>"); otherwise ask overwatch once, with a recommendation.` });
    }
  }
  const open = db.query(`SELECT s.id, s.ticket, s.terminal, s.started_at, t.title, t.stage,
      (SELECT MAX(u.at) FROM usage u WHERE u.ticket = s.ticket) AS last_usage
    FROM sessions s JOIN tickets t ON t.id = s.ticket
    WHERE s.ended_at IS NULL AND COALESCE(s.agent, '') != 'lead' AND t.state = 'running'`).all() as any[];
  for (const s of open) {
    leadFile(db, o.dir, s);
    if (!live || !s.terminal || !live.has(s.terminal)) continue;
    const last = [s.started_at, s.last_usage].filter(Boolean).sort().pop()!;
    if (!isIdle({ status: live.get(s.terminal)!.status, lastTokenAt: last, now: o.now, idleMinutes: cfg.idle_minutes })) continue;
    if (db.query("SELECT 1 FROM ticket_events WHERE kind = 'lead-idle' AND session = ? AND at >= ?").get(s.id, last)) continue;
    // Idle with no output file counts as the stage failing: retry once, then a DEGRADED placeholder (runner.ts).
    if (!leadDrives(repo.path)) try { settleOutput(db, { dir: o.dir, repo: repo.path, id: s.ticket, run: o.run, now: o.now }); } catch {}
    journal(db, { ticket: s.ticket, session: s.id, kind: "lead-idle", text: `${s.stage} agent silent for ${cfg.idle_minutes}+ minutes (last tokens ${last})`, ref: `session:${s.id}`, at: o.now });
    emit(db, { ticket: s.ticket, session: s.id, kind: "run-idle", text: `${s.stage} agent silent for ${cfg.idle_minutes}+ minutes`, ref: `session:${s.id}`, at: o.now });
    const tr = ticketRepos(db, s.ticket)[0];
    if (tr) routeToLead(db, { id: s.ticket, repo: tr.repo, run: o.run, now: o.now, text: `The ${s.stage} agent of #${s.ticket} has been silent for ${cfg.idle_minutes}+ minutes. Look at its terminal and unstick it.` });
  }
  // The journal's own moments, once each: a stage's session ended, a PR opened or reviewed, the person wrote.
  const max = () => (db.query("SELECT COALESCE(MAX(id), 0) AS m FROM ticket_events").get() as { m: number }).m;
  const start = getMeta(db, "lead_cursor");
  if (start == null) return setMeta(db, "lead_cursor", String(max())); // history isn't replayed
  const from = Number(start);
  const evs = db.query(`SELECT id, ticket, session, kind, text, ref FROM ticket_events WHERE id > ? AND kind IN ('session-end', 'pr', 'review', 'answer', 'ask') ORDER BY id`).all(from) as any[];
  for (const e of evs) {
    if (e.kind === "ask" && !e.text.startsWith("you asked")) continue;
    journal(db, { ticket: e.ticket, session: e.session, kind: KINDS[e.kind], text: e.text, ref: e.ref, at: o.now });
  }
  setMeta(db, "lead_cursor", String(max()));
}

// `factory ready` where the lead drives: each rule on its own line, with its verdict and the reason.
export const readyLine = (r: Rule) => `${RULE_MARK[r.result]} ${r.result.toUpperCase().padEnd(7)} ${ruleLine(r)}`;

// `factory merge` where the lead drives: gh pr merge of each of the ticket's PRs (ticket_repos, and
// ticket_links where that table exists), nothing else. Merged ones are returned for recordMerge;
// a PR merged on GitHub counts the same, so nothing here is a condition of being merged.
export function leadMerge(db: Database, o: { repo: string; id: number; run?: Run }) {
  const run = o.run ?? sh;
  const method = readFactory(o.repo).merge_method ?? "squash";
  const rows = ticketRepos(db, o.id).filter((r) => r.pr_number != null && !r.merged_at);
  const merged: { repo: string; pr: number; slug: string }[] = [];
  const links: string[] = [];
  const out = { pr: (rows[0]?.pr_number ?? null) as number, method, merged, links, count: rows.length } as { pr: number; method: string; merged: typeof merged; links: string[]; count: number; failed?: string };
  const fail = (what: string, text: string) => { out.failed = `${what} failed: ${text}`; return out; };
  if (!rows.length && !hasLinks(db, o.id)) throw new Error(`#${o.id} has no PR to merge`);
  for (const r of rows) {
    const g = run(["gh", "pr", "merge", String(r.pr_number), `--${method}`], r.path);
    if (g.code !== 0 && !/already.*merged/i.test(g.out)) return fail(`gh pr merge ${r.pr_number}${rows.length > 1 ? ` in ${r.repo}` : ""}`, g.out);
    merged.push({ repo: r.repo, pr: r.pr_number!, slug: `${r.repo}#${r.pr_number}` });
  }
  if (hasLinks(db, o.id))
    for (const l of db.query("SELECT target FROM ticket_links WHERE ticket = ? AND kind = 'pr'").all(o.id) as { target: string }[]) {
      const m = l.target.match(/^([^#\s]+\/[^#\s]+)#(\d+)$/);
      const g = run(["gh", "pr", "merge", ...(m ? [m[2], "--repo", m[1]] : [l.target]), `--${method}`], o.repo);
      if (g.code !== 0 && !/already.*merged/i.test(g.out)) return fail(`gh pr merge ${l.target}`, g.out);
      links.push(l.target);
    }
  return out;
}
const hasLinks = (db: Database, id: number) => !!db.query("SELECT 1 FROM sqlite_master WHERE name = 'ticket_links'").get() && !!db.query("SELECT 1 FROM ticket_links WHERE ticket = ? AND kind = 'pr'").get(id);
