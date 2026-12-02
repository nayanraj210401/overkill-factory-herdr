// Recovery, part 1: a daemon pass that unsticks a running ticket with no model call. Off by default
// (factory.yaml recovery.enabled). Two recoveries here: (1) the stage's agent sits idle with its output
// written: run the stage-done step for it; (6) its terminal is gone: restart the stage with its last
// context. Each is capped at max_attempts per ticket per cause; past the cap the ticket parks and
// Overwatch gets ONE note. Every action is a journal event ("recovery") and a decision.
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { journal, endSessions } from "./journal.ts";
import { isIdle } from "./lead.ts";
import { liveTerminals } from "./live.ts";
import { ask } from "./ask.ts";
import { advance, loadBlueprint, readFactory, restart, type Run } from "./runner.ts";

export type RecoveryConfig = { enabled: boolean; idle_minutes: number; max_attempts: number; actions: string[] };

export function recoveryConfig(repo: string): RecoveryConfig {
  const c = ((readFactory(repo) as any).recovery ?? {}) as Record<string, any>;
  return {
    enabled: c.enabled === true || c.enabled === "on",
    idle_minutes: Number(c.idle_minutes) > 0 ? Number(c.idle_minutes) : 10,
    max_attempts: Number.isInteger(c.max_attempts) && c.max_attempts > 0 ? c.max_attempts : 2,
    actions: Array.isArray(c.actions) ? c.actions : ["git stash drop", "publish own branch"],
  };
}

export const CAUSES = ["idle-stage-done", "dead-terminal"] as const;
type Cause = (typeof CAUSES)[number];

const attempts = (db: Database, id: number, cause: Cause) =>
  (db.query("SELECT COUNT(*) AS n FROM ticket_events WHERE ticket = ? AND kind = 'recovery' AND ref = ?").get(id, cause) as { n: number }).n;

// What the pass did to a ticket, newest last, for STATUS.md and the ticket page.
export const recoveryLog = (db: Database, id: number) =>
  (db.query("SELECT text, at FROM ticket_events WHERE ticket = ? AND kind IN ('recovery', 'recovery-parked') ORDER BY id").all(id) as { text: string; at: string }[]);

// Past the cap: park, and tell Overwatch once what was tried.
function parkAfterCap(db: Database, o: { id: number; cause: Cause; max: number; slug: string; run: Run; now: string }) {
  const tried = recoveryLog(db, o.id).filter((e) => e.text.includes(`[${o.cause}]`)).map((e) => e.text).join("; ");
  const why = `Recovery gave up on ${o.cause} after ${o.max} attempt${o.max > 1 ? "s" : ""}`;
  db.query("UPDATE tickets SET state = 'parked', needs_kind = 'parked', needs_text = ?, updated_at = ? WHERE id = ?").run(why, o.now, o.id);
  db.query("UPDATE stages SET ended_at = ? WHERE ticket = ? AND ended_at IS NULL").run(o.now, o.id);
  journal(db, { ticket: o.id, kind: "recovery-parked", text: `parked: ${why}`, ref: o.cause, at: o.now });
  ask(db, { to: "overwatch", from: "lead", about: o.id, slug: o.slug, run: o.run, now: o.now, text: `#${o.id} is parked: ${why}. Tried: ${tried}`, why: "recovery pass" });
}

// One pass over the running tickets (or one). Returns a line per action taken.
export function recover(db: Database, o: { dir: string; repo: string; slug: string; run: Run; now: string; id?: number }): string[] {
  const cfg = recoveryConfig(o.repo);
  const live = liveTerminals(o.run);
  if (!live) return []; // can't see Herdr: guess nothing
  const done: string[] = [];
  const tickets = db.query(`SELECT id, stage, blueprint FROM ticket_lead WHERE state = 'running' AND location != 'cloud'${o.id != null ? " AND id = ?" : ""}`)
    .all(...(o.id != null ? [o.id] : [])) as { id: number; stage: string | null; blueprint: string }[];
  for (const t of tickets) {
    const b = loadBlueprint(o.repo, t.blueprint);
    const key = Object.keys(b.stages).find((k) => k.toLowerCase() === t.stage);
    const stage = key ? b.stages[key] : undefined;
    if (!key || !stage?.agent) continue;
    const s = db.query(`SELECT s.id, s.terminal, s.started_at, (SELECT MAX(u.at) FROM usage u WHERE u.ticket = s.ticket) AS last_usage
      FROM sessions s WHERE s.ticket = ? AND s.stage = ? AND s.ended_at IS NULL AND s.terminal IS NOT NULL AND COALESCE(s.agent, '') NOT IN ('lead', 'chat') ORDER BY s.id DESC LIMIT 1`)
      .get(t.id, key) as { id: number; terminal: string; started_at: string; last_usage: string | null } | null;
    if (!s) continue;
    const term = live.get(s.terminal);
    const last = [s.started_at, s.last_usage].filter(Boolean).sort().pop()!;
    const idle = !!term && isIdle({ status: term.status, lastTokenAt: last, now: o.now, idleMinutes: cfg.idle_minutes });
    const outputPresent = !!stage.output && existsSync(join(o.dir, "tickets", String(t.id), stage.output));
    const cause: Cause | null = !term ? "dead-terminal" : idle && outputPresent ? "idle-stage-done" : null;
    if (!cause) continue;
    if (attempts(db, t.id, cause) >= cfg.max_attempts) {
      parkAfterCap(db, { id: t.id, cause, max: cfg.max_attempts, slug: o.slug, run: o.run, now: o.now });
      done.push(`#${t.id}: parked after ${cfg.max_attempts} ${cause} attempts`);
      continue;
    }
    const text = cause === "idle-stage-done"
      ? `[${cause}] ${key} agent idle with ${stage.output} written; ran stage-done for it`
      : `[${cause}] terminal ${s.terminal} is gone; restarted ${key} with its last context`;
    journal(db, { ticket: t.id, kind: "recovery", text, ref: cause, at: o.now });
    db.query("INSERT INTO decisions (ticket, who, what, at) VALUES (?, 'recovery', ?, ?)").run(t.id, text, o.now);
    if (cause === "idle-stage-done") {
      advance(db, { dir: o.dir, repo: o.repo, id: t.id, run: o.run, now: o.now });
      o.run(["hc", "kill", s.terminal]);
    } else {
      endSessions(db, { ticket: t.id, at: o.now, why: "terminal gone", id: s.id });
      restart(db, { dir: o.dir, repo: o.repo, id: t.id, run: o.run, now: o.now, b, stage: key, who: "restarted the stage: its terminal died", why: text, by: "recovery", kind: "recovery-restart",
        opening: "Your terminal died and this is a restart. Read HANDOFF.md, SLICES.md and `git log` in the worktree to see what is done, and carry on from there; do not redo finished work." });
    }
    done.push(`#${t.id}: ${text}`);
  }
  return done;
}
