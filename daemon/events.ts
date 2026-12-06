// Observer events (plan: Observer, Events and wake): the moments an observer (a ticket's lead,
// overwatch, `factory events/wait`) wants to hear about, written to the ticket journal (journal.ts)
// with one of these kinds. Each reader keeps its own cursor in `meta`, so none steals another's.
// An event about no ticket (a plan-window warning) is a journal row with ticket 0, read back as null.
import type { Database } from "bun:sqlite";
import { getMeta, setMeta, ticketRepos } from "./db.ts";
import { journal } from "./journal.ts";
import { leadConfig, routeToLead } from "./lead.ts";
import type { Run } from "./runner.ts";

export const EVENT_KINDS = ["run-ended", "run-idle", "run-waiting", "pr-linked", "pr-ci-red", "pr-conflict", "pr-comments", "pr-merged", "budget-80", "plan-window-80", "hard-stop"] as const;
export type EventKind = typeof EVENT_KINDS[number];

export type FactoryEvent = { who?: string; id: number; ticket: number | null; session: number | null; kind: EventKind; text: string; ref: string | null; at: string };
export type NewFactoryEvent = { ticket: number | null; kind: EventKind; text: string; session?: number | null; ref?: string | null; at: string };

const NO_TICKET = 0; // the journal's ticket for an event about none
const kindList = (kinds?: readonly EventKind[]) => (kinds?.length ? kinds : EVENT_KINDS).map((k) => `'${k}'`).join(", ");
const asEvent = (r: any): FactoryEvent => { const { who, ...e } = r; return { ...e, ...(who ? { who } : {}), ticket: r.ticket === NO_TICKET ? null : r.ticket }; };

// One event, through the journal. Returns its id (null if its text was empty: nothing is written).
export function emit(db: Database, e: NewFactoryEvent): number | null {
  return journal(db, { ...e, ticket: e.ticket ?? NO_TICKET });
}

// An event once per session: a session that already has one of this kind has no second.
export function emitOnce(db: Database, e: NewFactoryEvent & { session: number }) {
  if (db.query("SELECT 1 FROM ticket_events WHERE kind = ? AND session = ?").get(e.kind, e.session)) return null;
  return emit(db, e);
}

// Events in order, for `factory events`: of one ticket, after an id or a time, of some kinds.
export function listEvents(db: Database, o: { ticket?: number; sinceId?: number; sinceAt?: string; kinds?: EventKind[]; limit?: number } = {}): FactoryEvent[] {
  const rows = db.query(`SELECT * FROM ticket_events WHERE kind IN (${kindList(o.kinds)}) ${o.ticket != null ? "AND ticket = ?" : ""} AND id > ? AND at > ? ORDER BY id LIMIT ?`)
    .all(...(o.ticket != null ? [o.ticket] : []), o.sinceId ?? 0, o.sinceAt ?? "", o.limit ?? -1);
  return rows.map(asEvent);
}

const cursorKey = (reader: string) => `events_cursor:${reader}`;

// The events a reader hasn't acked: after its cursor (the start, for a reader never seen).
export function eventsSince(db: Database, o: { reader: string; ticket?: number; kinds?: EventKind[] }): FactoryEvent[] {
  return listEvents(db, { ticket: o.ticket, kinds: o.kinds, sinceId: Number(getMeta(db, cursorKey(o.reader)) ?? 0) });
}

// Moves a reader's cursor to event `id`; never back.
export function ack(db: Database, reader: string, id: number) {
  if (id > Number(getMeta(db, cursorKey(reader)) ?? 0)) setMeta(db, cursorKey(reader), String(id));
}

// The one line an event is passed on as: `[run-ended] #123 builder session 4 ended: shell returned`.
export const eventNote = (e: Pick<FactoryEvent, "kind" | "ticket" | "text">) => `[${e.kind}] ${e.ticket != null ? `#${e.ticket} ` : ""}${e.text}`.replace(/\s+/g, " ");

const ticketRepo = (db: Database, id: number) => { try { return ticketRepos(db, id)[0]; } catch { return null; } };

// A note to overwatch, queued like any other (ask.ts): the tick types it into its terminal.
const noteOverwatch = (db: Database, e: FactoryEvent, now: string) =>
  db.query("INSERT INTO asks (from_agent, to_agent, to_repo, text, about, at) VALUES ('daemon', 'overwatch', NULL, ?, ?, ?)").run(eventNote(e), e.ticket, now);

// Every tick: each new event goes to its ticket's lead when that repo runs one, else to overwatch
// (an event about no ticket too). The reader "route" advances only past events handled. A run-idle
// is the lead's already: leadTick tells it in its own words, so the event isn't sent twice.
export function routeEvents(db: Database, o: { run: Run; now: string }) {
  const leadOn = new Map<string, boolean>();
  const lead = (path: string) => (leadOn.has(path) ? leadOn.get(path)! : (leadOn.set(path, leadConfig(path).enabled), leadOn.get(path)!));
  for (const e of eventsSince(db, { reader: "route" })) {
    const r = e.ticket != null ? ticketRepo(db, e.ticket) : null;
    if (r && lead(r.path)) { if (e.kind !== "run-idle") routeToLead(db, { id: e.ticket!, repo: r.repo, text: eventNote(e), run: o.run, now: o.now }); }
    else noteOverwatch(db, e, o.now);
    ack(db, "route", e.id);
  }
}
