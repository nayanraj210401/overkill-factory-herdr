// Unstick tools: the person's hands on a ticket in ANY state (parked, grooming, running). A note
// to its live agent, a session killed or restarted, its checks run again. None of them moves a
// stage or changes tickets.state; they only touch sessions, notes and evidence.
import type { Database } from "bun:sqlite";
import { leadRepo } from "./db.ts";
import { deliverToRepoAgents } from "./ask.ts";
import { startGrooming } from "./groom.ts";
import { endSessions, journal } from "./journal.ts";
import { ensureLead, leadConfig, LEAD } from "./lead.ts";
import { loadBlueprint, runCheck, startStage, type Run } from "./runner.ts";

type Session = { id: number; ticket: number; stage: string; agent: string | null; terminal: string | null; ended_at: string | null };

const session = (db: Database, id: number) => db.query("SELECT id, ticket, stage, agent, terminal, ended_at FROM sessions WHERE id = ?").get(id) as Session | null;

function ticketRow(db: Database, id: number) {
  const t = db.query("SELECT * FROM ticket_lead WHERE id = ?").get(id) as Record<string, any> | null;
  if (!t) throw new Error(`no ticket ${id}`);
  return t;
}

// `run:<id>` names a run (a session row); a bare number or #number names a ticket.
export function parseTarget(raw: string): { run: number } | { ticket: number } {
  const r = raw.match(/^run:(\d+)$/i);
  if (r) return { run: Number(r[1]) };
  const t = raw.match(/^#?(\d+)$/);
  if (t) return { ticket: Number(t[1]) };
  throw new Error(`say a ticket (12) or a run (run:7), not "${raw}"`);
}

// A note from the person to a ticket's agent: its lead when one is live, else its newest live
// agent session, else (queued) the agent of its newest session. A run is a session's own agent.
// It goes through the notes path, so a session that is waiting or not live gets it on a later tick.
export function message(db: Database, o: { target: string; text: string; run: Run; now: string; name?: string }) {
  const text = o.text.trim().replace(/\s+/g, " ");
  if (!text) throw new Error('say what to tell it: factory msg <ticket|run:id> "<text>"');
  const at = parseTarget(o.target);
  let s: Session | null = null;
  let ticket: number;
  if ("run" in at) {
    s = session(db, at.run);
    if (!s) throw new Error(`no run ${at.run}`);
    ticket = s.ticket;
  } else {
    ticket = at.ticket;
    const live = db.query("SELECT id, ticket, stage, agent, terminal, ended_at FROM sessions WHERE ticket = ? AND ended_at IS NULL AND terminal IS NOT NULL AND agent IS NOT NULL AND stage != 'chat' ORDER BY id DESC").all(ticket) as Session[];
    s = live.find((x) => x.agent === LEAD) ?? live[0] ?? null;
  }
  const t = ticketRow(db, ticket);
  const repo = t.repo ?? leadRepo(db)?.slug;
  if (!repo) throw new Error("no lead repo");
  const agent = s?.agent ?? (db.query("SELECT agent FROM sessions WHERE ticket = ? AND agent IS NOT NULL ORDER BY id DESC LIMIT 1").get(ticket) as { agent: string } | null)?.agent ?? LEAD;
  const id = Number(db.query("INSERT INTO asks (from_agent, to_agent, to_repo, text, about, at) VALUES ('you', ?, ?, ?, ?, ?)").run(agent, repo, text, ticket, o.now).lastInsertRowid);
  journal(db, { ticket, kind: "person-message", text: `the person told ${agent}: ${text}`, ref: `ask:${id}`, at: o.now });
  deliverToRepoAgents(db, { run: o.run, now: o.now, name: o.name });
  const delivered = !!(db.query("SELECT delivered_at FROM asks WHERE id = ?").get(id) as { delivered_at: string | null }).delivered_at;
  return { id, agent, ticket, delivered };
}

// Closes a run's terminal and ends its row. The ticket's state and stage stay as they are.
export function killRun(db: Database, o: { id: number; run: Run; now: string }) {
  const s = session(db, o.id);
  if (!s) throw new Error(`no run ${o.id}`);
  if (s.ended_at) throw new Error(`run ${o.id} has ended already`);
  if (s.terminal) o.run(["hc", "kill", s.terminal]);
  endSessions(db, { ticket: s.ticket, id: s.id, at: o.now, why: "killed by the person", outcome: "killed" });
  return s;
}

// Kills a run, then starts a fresh session of the same agent in the same stage and worktree.
// It never calls advance and never changes tickets.state or tickets.stage.
export function restartRun(db: Database, o: { dir: string; repo: string; id: number; run: Run; now: string; who?: "you" | "lead" }) {
  const s = session(db, o.id);
  if (!s) throw new Error(`no run ${o.id}`);
  const t = ticketRow(db, s.ticket);
  if (s.stage === "chat") throw new Error(`run ${o.id} is your chat session: factory chat ${s.ticket}`);
  if (!t.worktree && s.stage !== "groom") throw new Error(`#${s.ticket} has no worktree yet`);
  killRun(db, o);
  let terminal: string | null;
  if (s.stage === "groom") terminal = startGrooming(db, { dir: o.dir, repo: o.repo, id: s.ticket, run: o.run, now: o.now });
  else if (s.stage === LEAD) terminal = ensureLead(db, { dir: o.dir, repo: o.repo, id: s.ticket, run: o.run, now: o.now, live: new Map(), escalate: leadConfig(o.repo).escalate });
  else {
    const b = loadBlueprint(o.repo, t.blueprint);
    const branch = t.stage !== s.stage && !!(b.stages[t.stage] as any)?.parallel;
    terminal = startStage(db, { dir: o.dir, repo: o.repo, id: s.ticket, run: o.run, now: o.now, blueprint: b, stage: s.stage, keep: true, branch });
  }
  journal(db, { ticket: s.ticket, kind: "restart", text: `restarted ${s.stage} (run ${s.id})`, ref: `session:${s.id}`, at: o.now, who: o.who ?? "you" });
  return { ticket: s.ticket, stage: s.stage, agent: s.agent, terminal };
}

// Runs the ticket's checks again in its worktree (all the blueprint's, or the one named) and
// records evidence. It never advances or parks the ticket.
export function recheck(db: Database, o: { dir: string; repo: string; id: number; name?: string; run: Run; now: string }) {
  const t = ticketRow(db, o.id);
  if (!t.worktree) throw new Error(`#${o.id} has no worktree yet`);
  const named = Object.values(loadBlueprint(o.repo, t.blueprint).stages).map((s: any) => s.check as string | undefined).filter((c): c is string => !!c);
  const names = o.name ? [o.name] : [...new Set(named)];
  if (!names.length) throw new Error(`the ${t.blueprint} blueprint has no checks; name one: factory check ${o.id} tests`);
  return names.map((check) => ({ check, pass: runCheck(db, { id: o.id, repo: o.repo, worktree: t.worktree, check, run: o.run, now: o.now, dir: o.dir }) }));
}

// `factory run start <ticket> <agent> --step <name> [--brief "<text>"]`: a session of `agent` on the ticket,
// in its worktree. The step is a blueprint stage of that name when there is one for this agent, else a
// stage made up of just the agent. The ticket's visible stage becomes the step (enterStage); advance is
// never called and tickets.state never changes. A live run of the same agent and step is returned, not doubled.
export function startRun(db: Database, o: { dir: string; repo: string; id: number; agent: string; step: string; brief?: string; run: Run; now: string }) {
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(o.step)) throw new Error(`a step is a short name (review-1, polish), not "${o.step}"`);
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(o.agent)) throw new Error(`"${o.agent}" is not an agent name`);
  const t = ticketRow(db, o.id);
  if (!t.worktree) throw new Error(`#${o.id} has no worktree yet`);
  const live = db.query("SELECT id, terminal FROM sessions WHERE ticket = ? AND agent = ? AND stage = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1").get(o.id, o.agent, o.step) as { id: number; terminal: string | null } | null;
  if (live) return { id: live.id, terminal: live.terminal, started: false as const };
  const b = loadBlueprint(o.repo, t.blueprint);
  const named = b.stages[o.step];
  const here = Object.entries(b.stages).find(([k]) => k.toLowerCase() === t.stage)?.[1];
  const stage = named?.agent === o.agent && !named.parallel ? named : { agent: o.agent, next: here?.next };
  const terminal = startStage(db, { dir: o.dir, repo: o.repo, id: o.id, run: o.run, now: o.now, blueprint: { ...b, stages: { ...b.stages, [o.step]: stage } }, stage: o.step, opening: o.brief });
  const row = db.query("SELECT id FROM sessions WHERE ticket = ? AND agent = ? AND stage = ? ORDER BY id DESC LIMIT 1").get(o.id, o.agent, o.step) as { id: number } | null;
  if (!row) throw new Error(`#${o.id}: no session started for ${o.agent} at ${o.step}`);
  return { id: row.id, terminal, started: true as const };
}
