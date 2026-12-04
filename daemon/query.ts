// Read-only queries for observers (plan: Observer, Query and wait): `factory find`, `factory events`,
// `factory wait`. Pure over a db and a clock so they test without the CLI; cli.ts parses and prints.
import type { Database } from "bun:sqlite";
import { EVENT_KINDS, eventNote, listEvents, type EventKind, type FactoryEvent } from "./events.ts";

export const STUCK_MINUTES = 20;
const INACTIVE = ["merged", "closed", "queued"];

// 90s, 30m, 2h, 1d -> milliseconds.
export function parseDuration(s: string): number {
  const m = /^(\d+)(s|m|h|d)$/.exec(s.trim());
  if (!m) throw new Error(`"${s}" is not a duration (90s, 30m, 2h, 1d)`);
  return Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s"];
}

// --since: an event id (digits), a duration back from now (30m), or an ISO time.
export function parseSince(s: string, now: string): { sinceId?: number; sinceAt?: string } {
  if (/^\d+$/.test(s)) return { sinceId: Number(s) };
  if (/^\d+[smhd]$/.test(s)) return { sinceAt: new Date(Date.parse(now) - parseDuration(s)).toISOString() };
  if (Number.isNaN(Date.parse(s))) throw new Error(`--since "${s}": an event id, a duration (30m) or an ISO time`);
  return { sinceAt: s };
}

export function parseKinds(s: string): EventKind[] {
  const kinds = s.split(",").map((k) => k.trim()).filter(Boolean);
  const bad = kinds.filter((k) => !(EVENT_KINDS as readonly string[]).includes(k));
  if (bad.length || !kinds.length) throw new Error(`unknown event kind ${bad.join(", ") || `"${s}"`}; kinds: ${EVENT_KINDS.join(", ")}`);
  return kinds as EventKind[];
}

export type Found = {
  factory: string; id: number; title: string; state: string; stage: string | null;
  needs_kind: string | null; needs_text: string | null;
  live_runs: number; live_known: boolean; last_event_at: string | null; last_outcome: string | null;
};

// This factory's tickets. A run is live when its open session's terminal is in `terms` (liveTerminals);
// with terms null (Herdr unreadable) the open session rows count instead, and live_known is false.
export function findTickets(db: Database, o: {
  factory: string; now: string; terms: Map<string, unknown> | null;
  state?: string; stuck?: boolean; needs?: boolean; stuckMinutes?: number;
}): Found[] {
  const sessions = db.query("SELECT ticket, terminal FROM sessions WHERE ended_at IS NULL").all() as { ticket: number; terminal: string | null }[];
  const lastAt = new Map((db.query("SELECT ticket, MAX(at) AS at FROM ticket_events GROUP BY ticket").all() as { ticket: number; at: string }[]).map((r) => [r.ticket, r.at]));
  // The outcome of each ticket's newest ended run.
  const outcomes = new Map((db.query("SELECT ticket, outcome FROM sessions WHERE id IN (SELECT MAX(id) FROM sessions WHERE ended_at IS NOT NULL GROUP BY ticket)").all() as { ticket: number; outcome: string | null }[]).map((r) => [r.ticket, r.outcome]));
  const rows = (db.query("SELECT id, title, state, stage, needs_kind, needs_text FROM tickets ORDER BY id").all() as any[]).map((t): Found => ({
    factory: o.factory, id: t.id, title: t.title, state: t.state, stage: t.stage, needs_kind: t.needs_kind, needs_text: t.needs_text,
    live_runs: sessions.filter((s) => s.ticket === t.id && (o.terms ? !!(s.terminal && o.terms.has(s.terminal)) : true)).length,
    live_known: o.terms != null, last_event_at: lastAt.get(t.id) ?? null, last_outcome: outcomes.get(t.id) ?? null,
  }));
  const quiet = Date.parse(o.now) - (o.stuckMinutes ?? STUCK_MINUTES) * 60_000;
  return rows.filter((t) =>
    (!o.state || t.state === o.state) &&
    (!o.needs || t.needs_kind) &&
    (!o.stuck || (!INACTIVE.includes(t.state) && t.live_runs === 0 && (!t.last_event_at || Date.parse(t.last_event_at) < quiet))));
}

export const findLine = (f: Found) =>
  `${f.factory} #${f.id} ${f.state}${f.stage ? `/${f.stage}` : ""} runs=${f.live_runs}${f.live_known ? "" : "?"} last=${f.last_event_at ?? "-"}${f.needs_kind ? ` needs=${f.needs_kind}${f.needs_text ? `: ${f.needs_text}` : ""}` : ""}  ${f.title}`.replace(/\s+/g, " ");


export type RunRecord = { id: number; ticket: number; agent: string | null; step: string; started_at: string; ended_at: string | null; outcome: string | null; output: string | null; live: boolean; live_known: boolean };

// A ticket's runs (sessions), oldest first. As in findTickets: live needs its terminal in `terms`;
// with terms null the open rows count, and live_known is false.
export function ticketRuns(db: Database, o: { ticket: number; terms: Map<string, unknown> | null }): RunRecord[] {
  const rows = db.query("SELECT id, ticket, agent, stage, terminal, started_at, ended_at, outcome, output FROM sessions WHERE ticket = ? ORDER BY id").all(o.ticket) as any[];
  return rows.map((r): RunRecord => ({
    id: r.id, ticket: r.ticket, agent: r.agent, step: r.stage, started_at: r.started_at, ended_at: r.ended_at, outcome: r.outcome, output: r.output,
    live: !r.ended_at && (o.terms ? !!(r.terminal && o.terms.has(r.terminal)) : true), live_known: o.terms != null,
  }));
}

export const runLine = (r: RunRecord) =>
  `run:${r.id} ${r.agent ?? "-"} ${r.step} started=${r.started_at} ended=${r.ended_at ?? "-"} outcome=${r.outcome ?? "-"} output=${r.output ?? "-"}${r.live ? " live" : ""}`;

export const eventLine = (e: FactoryEvent) => `${e.at} ${eventNote(e)}`;

type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const maxId = (db: Database) => (db.query("SELECT COALESCE(MAX(id), 0) AS m FROM ticket_events").get() as { m: number }).m;

// Blocks until an event of one of `kinds` for `ticket` appears after the call began; null on timeout.
export async function waitForEvent(db: Database, o: {
  ticket: number; kinds: EventKind[]; timeoutMs: number; pollMs?: number; sleep?: Sleep; now?: () => number;
}): Promise<FactoryEvent | null> {
  const sleep = o.sleep ?? realSleep, now = o.now ?? Date.now, poll = o.pollMs ?? 2000;
  const from = maxId(db), end = now() + o.timeoutMs;
  for (;;) {
    const [e] = listEvents(db, { ticket: o.ticket, kinds: o.kinds, sinceId: from, limit: 1 });
    if (e) return e;
    const left = end - now();
    if (left <= 0) return null;
    await sleep(Math.min(poll, left));
  }
}

// `factory events --follow`: print what is there, then new ones, until `stop()` is true.
export async function followEvents(db: Database, o: {
  ticket?: number; kinds?: EventKind[]; sinceId?: number; sinceAt?: string; print: (e: FactoryEvent) => void;
  stop: () => boolean; pollMs?: number; sleep?: Sleep;
}) {
  const sleep = o.sleep ?? realSleep;
  let after = o.sinceId ?? 0, sinceAt = o.sinceAt;
  while (!o.stop()) {
    for (const e of listEvents(db, { ticket: o.ticket, kinds: o.kinds, sinceId: after, sinceAt })) { o.print(e); after = e.id; }
    sinceAt = undefined;
    await sleep(o.pollMs ?? 2000);
  }
}
