// Ticket lead, part 2: the daemon's eyes, with no model calls. factory.yaml ticket_lead turns it
// on; each tick it notices an agent gone silent and the moments a lead would care about, writes
// them to the ticket's journal (ticket_events) and keeps a LEAD.md skeleton per ticket.
// Off (the default): nothing is read, written or journaled.
import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getMeta, listRepos, setMeta, ticketRepos } from "./db.ts";
import { journal } from "./journal.ts";
import { liveTerminals } from "./live.ts";
import { readFactory, type Run } from "./runner.ts";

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

const KINDS: Record<string, string> = { "session-end": "lead-stage-ended", pr: "lead-pr-event", review: "lead-pr-event", answer: "lead-person-message", ask: "lead-person-message" };

export function leadTick(db: Database, o: { dir: string; now: string; run: Run }) {
  const repo = listRepos(db).find((r) => r.lead);
  if (!repo) return;
  const cfg = leadConfig(repo.path);
  if (!cfg.enabled) return;
  const live = liveTerminals(o.run);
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
    journal(db, { ticket: s.ticket, session: s.id, kind: "lead-idle", text: `${s.stage} agent silent for ${cfg.idle_minutes}+ minutes (last tokens ${last})`, ref: `session:${s.id}`, at: o.now });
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
