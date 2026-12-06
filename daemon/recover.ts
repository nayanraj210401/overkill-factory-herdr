// Recovery: a daemon pass that unsticks a ticket with no model call. Off by default (factory.yaml
// recovery.enabled). (1) the stage's agent sits idle with its output written: run the stage-done step
// for it; (6) its terminal is gone: restart the stage with its last context. Parked tickets: (3) budget
// used up with few slices done: raise it once, up to a ceiling; (5) a blueprint the repo lacks: take its
// only or default one; (7) a hard stop on a command in recovery.actions: restart with a don't-repeat
// note (the stop is never lifted; the guard stays on). Each is capped at max_attempts per ticket per cause; past the cap the ticket parks and
// Overwatch gets ONE note. Every action is a journal event ("recovery") and a decision.
import type { Database } from "bun:sqlite";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { journal, endSessions } from "./journal.ts";
import { isIdle, leadDrives } from "./lead.ts";
import { liveTerminals } from "./live.ts";
import { ask } from "./ask.ts";
import { advance, loadBlueprint, readFactory, restart, restartStage, type Run } from "./runner.ts";
import { readSlices } from "./slices.ts";
import { parseTokens } from "../lib/model.js";

export type RecoveryConfig = { enabled: boolean; idle_minutes: number; max_attempts: number; actions: string[]; budget: { done_percent: number; factor: number; ceiling: number[] | null } };

export function recoveryConfig(repo: string): RecoveryConfig {
  const c = ((readFactory(repo) as any).recovery ?? {}) as Record<string, any>;
  return {
    enabled: c.enabled === true || c.enabled === "on",
    idle_minutes: Number(c.idle_minutes) > 0 ? Number(c.idle_minutes) : 10,
    max_attempts: Number.isInteger(c.max_attempts) && c.max_attempts > 0 ? c.max_attempts : 2,
    actions: Array.isArray(c.actions) ? c.actions : ["git stash drop", "publish own branch"],
    budget: {
      done_percent: Number(c.budget?.done_percent) >= 0 && c.budget?.done_percent != null ? Number(c.budget.done_percent) : 50,
      factor: Number(c.budget?.factor) > 1 ? Number(c.budget.factor) : 1.5,
      ceiling: c.budget?.ceiling ? String(c.budget.ceiling).split("/").map((x) => parseTokens(x.trim())) : null,
    },
  };
}

export const CAUSES = ["idle-stage-done", "dead-terminal", "budget", "missing-blueprint", "hard-stop", "pr-conflict", "stale-evidence"] as const;
type Cause = (typeof CAUSES)[number];

const attempts = (db: Database, id: number, cause: Cause) =>
  (db.query("SELECT COUNT(*) AS n FROM ticket_events WHERE ticket = ? AND kind = 'recovery' AND ref = ?").get(id, cause) as { n: number }).n;

// What the pass did to a ticket, newest last, for STATUS.md and the ticket page.
export const recoveryLog = (db: Database, id: number) =>
  (db.query("SELECT text, at FROM ticket_events WHERE ticket = ? AND kind IN ('recovery', 'recovery-parked') ORDER BY id").all(id) as { text: string; at: string }[]);

// Past the cap: park, and tell Overwatch once what was tried.
function parkAfterCap(db: Database, o: { id: number; cause: Cause; max: number; slug: string; run: Run; now: string; parked?: boolean }) {
  if (o.parked && db.query("SELECT 1 FROM ticket_events WHERE ticket = ? AND kind = 'recovery-parked' AND ref = ?").get(o.id, o.cause)) return false; // the one note went already
  const tried = recoveryLog(db, o.id).filter((e) => e.text.includes(`[${o.cause}]`)).map((e) => e.text).join("; ");
  const why = `Recovery gave up on ${o.cause} after ${o.max} attempt${o.max > 1 ? "s" : ""}`;
  if (!o.parked) {
    db.query("UPDATE tickets SET state = 'parked', needs_kind = 'parked', needs_text = ?, updated_at = ? WHERE id = ?").run(why, o.now, o.id);
    db.query("UPDATE stages SET ended_at = ? WHERE ticket = ? AND ended_at IS NULL").run(o.now, o.id);
  }
  journal(db, { ticket: o.id, kind: "recovery-parked", text: `parked: ${why}`, ref: o.cause, at: o.now, who: "daemon" });
  ask(db, { to: "overwatch", from: "lead", about: o.id, slug: o.slug, run: o.run, now: o.now, text: `#${o.id} is parked: ${why}. Tried: ${tried}`, why: "recovery pass" });
  return true;
}

// The recoverable hard stops: a configured action against the stop's own text.
const ACTION_TEXT: Record<string, RegExp> = { "publish own branch": /agents don't push/, "git stash drop": /git stash (drop|clear)/ };
const isRecoverable = (stop: string, actions: string[]) => actions.some((a) => (ACTION_TEXT[a] ?? new RegExp(a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).test(stop));

const record = (db: Database, id: number, cause: Cause, text: string, now: string) => {
  journal(db, { ticket: id, kind: "recovery", text: `[${cause}] ${text}`, ref: cause, at: now, who: "daemon" });
  db.query("INSERT INTO decisions (ticket, who, what, at) VALUES (?, 'recovery', ?, ?)").run(id, `[${cause}] ${text}`, now);
  return `#${id}: [${cause}] ${text}`;
};

const isParked = (db: Database, id: number) => (db.query("SELECT state FROM tickets WHERE id = ?").get(id) as { state: string }).state === "parked";

// (4) A PR that conflicts with its base: the files git merge-tree says clash, and the note that sends the
// builder back to merge the base in. null when recovery is off (the watcher's own rebase note stands);
// parked once the cause has been tried max_attempts times (one Overwatch note).
export function conflictFiles(run: Run, worktree: string, base: string): string[] {
  const r = run(["git", "-C", worktree, "merge-tree", "--write-tree", "--name-only", "--no-messages", "HEAD", base]);
  if (r.code !== 1) return []; // 1 = conflicts; their names follow the tree id, up to the blank line
  const lines = r.out.split("\n").slice(1), end = lines.findIndex((l) => !l.trim());
  return (end < 0 ? lines : lines.slice(0, end)).map((l) => l.trim());
}
export function prConflict(db: Database, o: { repo: string; slug: string; id: number; run: Run; now: string; on: string; worktrees: { worktree: string; base: string }[] }): { parked: true } | { note: string } | null {
  const cfg = recoveryConfig(o.repo);
  if (!cfg.enabled) return null;
  if (attempts(db, o.id, "pr-conflict") >= cfg.max_attempts) {
    parkAfterCap(db, { id: o.id, cause: "pr-conflict", max: cfg.max_attempts, slug: o.slug, run: o.run, now: o.now, parked: isParked(db, o.id) });
    return { parked: true };
  }
  const files = [...new Set(o.worktrees.flatMap((w) => conflictFiles(o.run, w.worktree, w.base)))];
  const base = o.worktrees[0]?.base ?? "the base branch";
  record(db, o.id, "pr-conflict", `${o.on} conflicts with ${base}${files.length ? ` in ${files.join(", ")}` : ""}; sent the builder back to merge it in`, o.now);
  return { note: `${o.on} has merge conflicts with ${base}${files.length ? `, in: ${files.join(", ")}` : ""}. Run \`git fetch\` then \`git merge ${base}\`, resolve every conflict keeping both sides' intent, run the affected tests, and commit. Never push: the factory does. Change nothing else.` };
}

// The stale-evidence routing (the pr stage red on "older than the last commit" sends the ticket back to
// verify): each trip counts as an attempt; past max_attempts it parks instead, with one note. null: recovery off.
export function staleEvidence(db: Database, o: { repo: string; slug: string; id: number; run: Run; now: string; why: string }): "route" | "parked" | null {
  const cfg = recoveryConfig(o.repo);
  if (!cfg.enabled) return null;
  if (attempts(db, o.id, "stale-evidence") >= cfg.max_attempts) {
    parkAfterCap(db, { id: o.id, cause: "stale-evidence", max: cfg.max_attempts, slug: o.slug, run: o.run, now: o.now, parked: isParked(db, o.id) });
    return "parked";
  }
  record(db, o.id, "stale-evidence", `${o.why}; sent back through verify`, o.now);
  return "route";
}

// Parked tickets and blueprints the repo lacks: (3), (5), (7). No Herdr needed to decide.
function recoverParked(db: Database, o: { dir: string; repo: string; slug: string; run: Run; now: string; id?: number }, cfg: RecoveryConfig): string[] {
  const done: string[] = [];
  const rows = db.query(`SELECT * FROM ticket_lead WHERE state IN ('queued', 'parked', 'running') AND location != 'cloud'${o.id != null ? " AND id = ?" : ""}`)
    .all(...(o.id != null ? [o.id] : [])) as Record<string, any>[];
  for (const t of rows) {
    let b: ReturnType<typeof loadBlueprint> | null = null;
    try { b = loadBlueprint(o.repo, t.blueprint); } catch { /* handled below */ }
    const names = existsSync(join(o.repo, ".factory/blueprints")) ? readdirSync(join(o.repo, ".factory/blueprints")).filter((f) => f.endsWith(".yaml")).map((f) => f.slice(0, -5)).sort() : [];
    let cause: Cause | null = null, text = "";
    let apply: (() => void) | null = null;
    if (!b) {
      const pick = names.length === 1 ? names[0] : names.includes("default") ? "default" : null;
      if (!pick) continue; // nothing to choose from: a person's call
      cause = "missing-blueprint";
      text = `blueprint "${t.blueprint}" isn't in the repo; switched to "${pick}"`;
      apply = () => {
        db.query("UPDATE tickets SET blueprint = ?, updated_at = ? WHERE id = ?").run(pick, o.now, t.id);
        if (t.state !== "parked") return;
        const nb = loadBlueprint(o.repo, pick);
        if (!t.worktree) return void db.query("UPDATE tickets SET state = 'queued', needs_kind = NULL, needs_text = NULL WHERE id = ?").run(t.id);
        restart(db, { dir: o.dir, repo: o.repo, id: t.id, run: o.run, now: o.now, b: nb, stage: restartStage(nb, t.stage), who: "restarted the stage on another blueprint", why: text, by: "recovery", kind: "recovery-restart" });
      };
    } else if (t.state === "parked" && t.worktree && /^Budget used up/.test(t.needs_text ?? "")) {
      const slices = readSlices(o.dir, t.id);
      const pct = slices.length ? (100 * slices.filter((s) => s.marked || db.query("SELECT 1 FROM slices WHERE ticket = ? AND key = ? AND done_at IS NOT NULL").get(t.id, s.key)).length) / slices.length : 100; // no slices: can't tell how far it is
      const c = cfg.budget.ceiling;
      const bin = Math.min(Math.round(t.budget_in * cfg.budget.factor), c?.[0] || Infinity), bout = Math.min(Math.round(t.budget_out * cfg.budget.factor), c?.[1] || c?.[0] || Infinity);
      if (pct > cfg.budget.done_percent || bin <= t.budget_in) continue;
      cause = "budget";
      text = `budget used up with ${Math.round(pct)}% of the slices done; raised ${t.budget_in}/${t.budget_out} to ${bin}/${bout} tokens and resumed`;
      apply = () => {
        db.query("UPDATE tickets SET budget_in = ?, budget_out = ? WHERE id = ?").run(bin, Math.max(bout, t.budget_out), t.id);
        restart(db, { dir: o.dir, repo: o.repo, id: t.id, run: o.run, now: o.now, b: b!, stage: restartStage(b!, t.stage), who: "raised the budget and resumed", why: text, by: "recovery", kind: "recovery-restart" });
      };
    } else if (t.state === "parked" && t.worktree && /^Hard stop hit: /.test(t.needs_text ?? "") && isRecoverable(t.needs_text, cfg.actions)) {
      cause = "hard-stop";
      text = `${t.needs_text.replace(/^Hard stop hit: /, "")} stopped it; restarted with a note not to repeat it (the stop stays)`;
      const stop = t.needs_text as string;
      apply = () => restart(db, { dir: o.dir, repo: o.repo, id: t.id, run: o.run, now: o.now, b: b!, stage: restartStage(b!, t.stage), who: "restarted the stage after a recoverable hard stop", why: text, by: "recovery", kind: "recovery-restart",
        opening: `The last session was stopped by a hard stop (${stop.replace(/^Hard stop hit: /, "")}). Don't repeat that command; the guard stays on and will stop it again. Read HANDOFF.md, SLICES.md and \`git log\` to see what is done, and carry on without it.` });
    }
    if (!cause || !apply) continue;
    const cap = cause === "budget" ? 1 : cfg.max_attempts; // a budget is raised once
    if (attempts(db, t.id, cause) >= cap) {
      if (parkAfterCap(db, { id: t.id, cause, max: cap, slug: o.slug, run: o.run, now: o.now, parked: t.state === "parked" })) done.push(`#${t.id}: gave up on ${cause} after ${cap} attempt${cap > 1 ? "s" : ""}`);
      continue;
    }
    done.push(record(db, t.id, cause, text, o.now));
    apply();
  }
  return done;
}

// One pass over the running tickets (or one). Returns a line per action taken.
export function recover(db: Database, o: { dir: string; repo: string; slug: string; run: Run; now: string; id?: number }): string[] {
  if (leadDrives(o.repo)) return []; // the lead drives: it restarts, retries and unparks; the daemon only reports
  const cfg = recoveryConfig(o.repo);
  const done: string[] = recoverParked(db, o, cfg);
  const live = liveTerminals(o.run);
  if (!live) return done; // can't see Herdr: guess nothing
  const tickets = db.query(`SELECT id, stage, blueprint FROM ticket_lead WHERE state = 'running' AND location != 'cloud'${o.id != null ? " AND id = ?" : ""}`)
    .all(...(o.id != null ? [o.id] : [])) as { id: number; stage: string | null; blueprint: string }[];
  for (const t of tickets) {
    let b: ReturnType<typeof loadBlueprint>;
    try { b = loadBlueprint(o.repo, t.blueprint); } catch { continue; }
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
    journal(db, { ticket: t.id, kind: "recovery", text, ref: cause, at: o.now, who: "daemon" });
    db.query("INSERT INTO decisions (ticket, who, what, at) VALUES (?, 'recovery', ?, ?)").run(t.id, text, o.now);
    if (cause === "idle-stage-done") {
      advance(db, { dir: o.dir, repo: o.repo, id: t.id, run: o.run, now: o.now });
      o.run(["hc", "kill", s.terminal]);
    } else {
      endSessions(db, { ticket: t.id, at: o.now, why: "terminal gone", id: s.id, outcome: "gone" });
      restart(db, { dir: o.dir, repo: o.repo, id: t.id, run: o.run, now: o.now, b, stage: key, who: "restarted the stage: its terminal died", why: text, by: "recovery", kind: "recovery-restart",
        opening: "Your terminal died and this is a restart. Read HANDOFF.md, SLICES.md and `git log` in the worktree to see what is done, and carry on from there; do not redo finished work." });
    }
    done.push(`#${t.id}: ${text}`);
  }
  return done;
}
