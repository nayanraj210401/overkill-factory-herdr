// A ticket never idles or parks without a path forward. Each tick: a silent agent is restarted, a
// running ticket with no session is started again, a "failed N times" park is retried after a
// backoff. All of them are capped (RECOVER_CAP per stage); past the cap the ticket parks with the
// command that unblocks it. Deliberate parks (budget, hard stop, away.never, review rounds) are left alone.
import type { Database } from "bun:sqlite";
import { listRepos } from "./db.ts";
import { endSessions, journal } from "./journal.ts";
import { leadConfig, leadDrives, isIdle } from "./lead.ts";
import { recoveryConfig } from "./recover.ts";
import { liveTerminals } from "./live.ts";
import { advance, loadBlueprint, restartStage, type Run } from "./runner.ts";

export const RECOVER_CAP = 2;
const FAILED = "% failed % times:%";

type O = { dir: string; repo: string; now: string; run: Run; log: (s: string) => void; start: (id: number, stage: string) => void };

export function recoverTick(db: Database, o: O) {
  const lead = listRepos(db).find((r) => r.lead);
  if (!lead) return;
  if (leadDrives(o.repo)) return; // the lead drives: a silent or stopped run is an event it hears (run-ended, run-idle), and the restart is its call
  const idle = leadConfig(lead.path).idle_minutes;
  const tries = (id: number, stage: string, kind: string) =>
    (db.query("SELECT COUNT(*) AS n FROM ticket_events WHERE ticket = ? AND kind = ? AND ref = ?").get(id, kind, `stage:${stage}`) as { n: number }).n;
  const act = (id: number, kind: string, stage: string, text: string) => {
    db.query("INSERT INTO decisions (ticket, who, what, why, at) VALUES (?, 'factory', ?, ?, ?)").run(id, kind, text, o.now);
    journal(db, { ticket: id, kind, text, ref: `stage:${stage}`, at: o.now, who: "daemon" });
    o.log(`factory: #${id}: ${text}`);
  };
  const giveUp = (id: number, text: string) => {
    db.query("UPDATE tickets SET state = 'parked', needs_kind = 'parked', needs_text = ?, updated_at = ? WHERE id = ?").run(`${text}. Next: factory talk ${id}`, o.now, id);
    db.query("UPDATE stages SET ended_at = ? WHERE ticket = ? AND ended_at IS NULL").run(o.now, id);
    journal(db, { ticket: id, kind: "parked", text, at: o.now, who: "daemon" });
  };
  const restart = (id: number, stage: string, why: string) => {
    if (tries(id, stage, "recover-restart") >= RECOVER_CAP) return giveUp(id, `${stage} stalled and ${RECOVER_CAP} automatic restarts didn't help (${why})`);
    act(id, "recover-restart", stage, `restarted ${stage} (${tries(id, stage, "recover-restart") + 1} of ${RECOVER_CAP}): ${why}`);
    db.query("UPDATE tickets SET updated_at = ? WHERE id = ?").run(o.now, id);
    o.start(id, stage);
  };
  const stageOf = (t: { blueprint: string; stage: string }) => restartStage(loadBlueprint(o.repo, t.blueprint), t.stage);

  // 1. A silent agent: not working, no tokens for twice idle_minutes (the first is the lead's).
  const live = liveTerminals(o.run);
  const open = db.query(`SELECT s.id, s.ticket, s.terminal, s.started_at, t.stage, t.blueprint,
      (SELECT MAX(u.at) FROM usage u WHERE u.ticket = s.ticket) AS last_usage
    FROM sessions s JOIN tickets t ON t.id = s.ticket
    WHERE s.ended_at IS NULL AND s.terminal IS NOT NULL AND s.stage != 'chat' AND COALESCE(s.agent, '') != 'lead'
      AND t.state = 'running' AND t.needs_kind IS NULL AND t.location != 'cloud'`).all() as any[];
  for (const s of open) {
    const term = live?.get(s.terminal);
    if (!term || term.status === "blocked") continue; // gone: watchSessions ends it; blocked: it asks the person
    const last = [s.started_at, s.last_usage].filter(Boolean).sort().pop()!;
    if (!isIdle({ status: term.status, lastTokenAt: last, now: o.now, idleMinutes: idle * 2 })) continue;
    o.run(["hc", "kill", s.terminal]);
    endSessions(db, { ticket: s.ticket, at: o.now, why: `silent for ${idle * 2}+ minutes`, outcome: "stalled" });
    restart(s.ticket, stageOf(s), `silent for ${idle * 2}+ minutes`);
  }

  // 2. Running with no session for idle_minutes: an agent stage starts again, the daemon's own stage runs again.
  const stalled = db.query(`SELECT id, blueprint, stage FROM ticket_lead t WHERE state = 'running' AND stage IS NOT NULL AND worktree IS NOT NULL
      AND location != 'cloud' AND resume_at IS NULL AND needs_kind IS NULL AND updated_at <= ?
      AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.ticket = t.id AND s.ended_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM tickets c WHERE c.parent = t.id)`).all(new Date(Date.parse(o.now) - idle * 60_000).toISOString()) as any[];
  for (const t of stalled) {
    const st = loadBlueprint(o.repo, t.blueprint).stages[t.stage];
    if (!st || st.requires === "ready") continue; // the pr stage has its own retry each tick
    if (st.agent) restart(t.id, t.stage, `no session for ${idle}+ minutes`);
    else {
      if (tries(t.id, t.stage, "recover-restart") >= RECOVER_CAP) { giveUp(t.id, `${t.stage} waited and ${RECOVER_CAP} automatic retries didn't help`); continue; }
      act(t.id, "recover-restart", t.stage, `ran ${t.stage} again: it waited ${idle}+ minutes`);
      db.query("UPDATE tickets SET updated_at = ? WHERE id = ?").run(o.now, t.id);
      advance(db, { dir: o.dir, repo: o.repo, id: t.id, run: o.run, now: o.now });
    }
  }

  // 3. A "failed N times" park retries after idle_minutes, doubling each time.
  const parked = db.query(`SELECT id, blueprint, stage, updated_at FROM ticket_lead WHERE state = 'parked' AND needs_text LIKE ? AND stage IS NOT NULL AND worktree IS NOT NULL AND location != 'cloud'`).all(FAILED) as any[];
  for (const t of parked) {
    const n = tries(t.id, t.stage, "recover-retry");
    if (n >= RECOVER_CAP || Date.parse(o.now) - Date.parse(t.updated_at) < idle * 60_000 * 2 ** n) continue;
    act(t.id, "recover-retry", t.stage, `retried ${t.stage} after it failed (try ${n + 1} of ${RECOVER_CAP})`);
    db.query("UPDATE tickets SET state = 'running', needs_kind = NULL, needs_text = NULL, retries = 0, updated_at = ? WHERE id = ?").run(o.now, t.id);
    o.start(t.id, stageOf(t));
  }
}

// The pr stage's agent is done and the daemon opens the PR each tick. A failure there (gh refused, no
// push) used to be logged and retried forever, with the ticket reading "working". Now each failure is
// recorded; a branch with no commits parks at once, and any other failure parks after
// recovery.max_attempts tries, spaced ticket_lead.idle_minutes apart. The reason carries gh's own text.
export const NO_COMMITS = /No commits between/i;

export function prRetryWait(db: Database, o: { id: number; repo: string; now: string }) {
  const last = db.query("SELECT at FROM ticket_events WHERE ticket = ? AND kind = 'pr-failed' ORDER BY id DESC LIMIT 1").get(o.id) as { at: string } | null;
  return !!last && Date.parse(o.now) - Date.parse(last.at) < leadConfig(o.repo).idle_minutes * 60_000;
}

export function prFailed(db: Database, o: { id: number; repo: string; error: string; now: string }) {
  const t = db.query("SELECT state, stage FROM tickets WHERE id = ?").get(o.id) as { state: string; stage: string } | null;
  if (!t || t.state !== "running") return;
  const text = o.error.replace(/^gh pr create failed:\s*/, "").trim().split("\n").filter(Boolean).slice(0, 2).join(" ").slice(0, 300);
  const max = recoveryConfig(o.repo).max_attempts;
  const n = (db.query("SELECT COUNT(*) AS n FROM ticket_events WHERE ticket = ? AND kind = 'pr-failed' AND at >= COALESCE((SELECT MAX(at) FROM decisions WHERE ticket = ? AND who = 'you'), '')").get(o.id, o.id) as { n: number }).n + 1;
  const empty = NO_COMMITS.test(o.error);
  const why = empty ? `No changes to open a PR for (${text})` : n >= max ? `Gave up opening the PR after ${n} tries (${text})` : null;
  journal(db, { ticket: o.id, kind: "pr-failed", text: `PR creation failed (try ${n} of ${max}): ${text}`, ref: "stage:pr", at: o.now, who: "daemon" });
  if (!why) { db.query("UPDATE tickets SET detail = ?, updated_at = ? WHERE id = ?").run(`PR creation failed (try ${n} of ${max}): ${text}`, o.now, o.id); return; }
  db.query("UPDATE tickets SET state = 'parked', needs_kind = 'parked', needs_text = ?, updated_at = ? WHERE id = ?").run(`${why}. Next: factory talk ${o.id}`, o.now, o.id);
  db.query("UPDATE stages SET ended_at = ? WHERE ticket = ? AND ended_at IS NULL").run(o.now, o.id);
  journal(db, { ticket: o.id, kind: "parked", text: `parked at ${t.stage}: ${why}`, at: o.now, who: "daemon" });
}
