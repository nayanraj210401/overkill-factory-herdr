// The factory's system of record. One SQLite file per factory, WAL so the
// window and the CLI can read while the daemon writes.
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { backfillJournal } from "./journal.ts";
import { backfillPrTimes } from "./prtimes.ts";

// A column a migration adds unless it is there already: an abandoned branch's migration added
// some (tickets.resume_at) to live databases without the repo knowing.
// Each carries the column it adds (tickets.resume_at), so a test can find its migration.
const addColumn = (table: string, column: string, type: string) => Object.assign((db: Database) => {
  const cols = db.query(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}, { column: `${table}.${column}` });

// Each migration is SQL, or a function for one that must look before it changes anything.
export const MIGRATIONS: (string | ((db: Database) => void))[] = [
  `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE tickets (
     id INTEGER PRIMARY KEY,
     title TEXT NOT NULL,
     state TEXT NOT NULL DEFAULT 'queued',
     blueprint TEXT NOT NULL DEFAULT 'feature',
     stage TEXT, detail TEXT,
     location TEXT NOT NULL DEFAULT 'local',
     tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0,
     budget_in INTEGER NOT NULL DEFAULT 3000000, budget_out INTEGER NOT NULL DEFAULT 150000,
     usd REAL NOT NULL DEFAULT 0,
     pr_number INTEGER, pr_watched INTEGER NOT NULL DEFAULT 0, pr_checked_at TEXT,
     needs_kind TEXT, needs_text TEXT, blocked_by INTEGER,
     updated_at TEXT NOT NULL
   );
   CREATE TABLE decisions (
     id INTEGER PRIMARY KEY, ticket INTEGER, who TEXT NOT NULL, what TEXT NOT NULL, why TEXT, at TEXT NOT NULL
   );`,
  // D2: each ticket's stage history and check results, the source of STATUS.md and EVIDENCE.md.
  `CREATE TABLE stages (
     id INTEGER PRIMARY KEY, ticket INTEGER NOT NULL REFERENCES tickets(id),
     name TEXT NOT NULL, detail TEXT, started_at TEXT NOT NULL, ended_at TEXT
   );
   CREATE TABLE planned (ticket INTEGER NOT NULL REFERENCES tickets(id), pos INTEGER NOT NULL, name TEXT NOT NULL);
   CREATE TABLE evidence (
     id INTEGER PRIMARY KEY, ticket INTEGER NOT NULL REFERENCES tickets(id),
     check_name TEXT NOT NULL, result TEXT NOT NULL CHECK (result IN ('PASS', 'FAIL')), detail TEXT, at TEXT NOT NULL
   );`,
  // D4: where each ticket works, and every agent session started for it.
  `ALTER TABLE tickets ADD COLUMN worktree TEXT;
   ALTER TABLE tickets ADD COLUMN branch TEXT;
   CREATE TABLE sessions (
     id INTEGER PRIMARY KEY, ticket INTEGER NOT NULL REFERENCES tickets(id), stage TEXT NOT NULL,
     agent TEXT, terminal TEXT, argv TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT,
     tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0
   );`,
  // D4b: retries per stage, for on_fail / max_retries.
  `ALTER TABLE tickets ADD COLUMN retries INTEGER NOT NULL DEFAULT 0;`,
  // Herdr worktrees: the ticket's space, and whether a session's agent runs in a tab's
  // shell (done when the shell is back in front, after the agent was seen there).
  `ALTER TABLE tickets ADD COLUMN space TEXT;
   ALTER TABLE sessions ADD COLUMN in_space INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE sessions ADD COLUMN agent_seen INTEGER NOT NULL DEFAULT 0;`,
  // Token recording: one row per Claude message an agent sent, from its transcript.
  `CREATE TABLE usage (
     message_id TEXT PRIMARY KEY, ticket INTEGER NOT NULL REFERENCES tickets(id), session INTEGER REFERENCES sessions(id),
     at TEXT NOT NULL, model TEXT NOT NULL,
     input INTEGER NOT NULL, cache_write_5m INTEGER NOT NULL, cache_write_1h INTEGER NOT NULL,
     cache_read INTEGER NOT NULL, output INTEGER NOT NULL, usd REAL NOT NULL
   );
   CREATE INDEX usage_ticket ON usage(ticket);
   CREATE INDEX usage_at ON usage(at);`,
  // Holdout and review ready rules: what the checker and reviewer agents decided.
  // `voter` is the agent (or --by name); its latest verdict is its vote.
  `CREATE TABLE verdicts (
     id INTEGER PRIMARY KEY, ticket INTEGER NOT NULL REFERENCES tickets(id), session INTEGER REFERENCES sessions(id),
     kind TEXT NOT NULL CHECK (kind IN ('holdout', 'review')), voter TEXT NOT NULL,
     result TEXT NOT NULL CHECK (result IN ('PASS', 'FAIL')), detail TEXT, at TEXT NOT NULL
   );`,
  // D6 grooming: the triage agent's questions and their answers, when a ticket was
  // groomed (only groomed tickets start on their own), and each session's folder
  // (triage runs in the ticket's folder, not a worktree; its transcripts live there).
  `CREATE TABLE questions (
     id INTEGER PRIMARY KEY, ticket INTEGER NOT NULL REFERENCES tickets(id), n INTEGER NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('product', 'engineering')), text TEXT NOT NULL, asked_at TEXT NOT NULL,
     answer TEXT, answered_by TEXT, answered_at TEXT, UNIQUE (ticket, n)
   );
   ALTER TABLE tickets ADD COLUMN groomed_at TEXT;
   ALTER TABLE sessions ADD COLUMN cwd TEXT;`,
  // Revert rate: the merged PR that reverted a ticket's PR, found on GitHub.
  `ALTER TABLE tickets ADD COLUMN reverted_by INTEGER;`,
  // M3 review loop: each reviewer comment on a factory PR, numbered per ticket (C1…),
  // with the fix agent's verdict. Inline replies share their root comment's thread,
  // which is how a reviewer insisting after pushbacks is told apart.
  `CREATE TABLE comments (
     id INTEGER PRIMARY KEY, ticket INTEGER NOT NULL REFERENCES tickets(id), n INTEGER NOT NULL, pr INTEGER NOT NULL,
     gh_id TEXT NOT NULL, thread TEXT NOT NULL, author TEXT NOT NULL, place TEXT, body TEXT NOT NULL, at TEXT NOT NULL, url TEXT,
     insisted INTEGER NOT NULL DEFAULT 0,
     verdict TEXT CHECK (verdict IN ('fix', 'pushback', 'escalate')), reason TEXT, judged_at TEXT, escalated_at TEXT,
     UNIQUE (ticket, gh_id), UNIQUE (ticket, n)
   );`,
  // Multi-repo: the factory's repos (the lead, from init, plus the ones `repo add`
  // records from factory.yaml's repos:), and per ticket, its work in each repo. Every
  // ticket so far worked in the lead repo, so its worktree, branch and PR move to a
  // lead row; the one-repo columns and meta keys go.
  `CREATE TABLE repos (slug TEXT PRIMARY KEY, path TEXT NOT NULL, lead INTEGER NOT NULL DEFAULT 0);
   CREATE UNIQUE INDEX repos_lead ON repos(lead) WHERE lead = 1;
   INSERT INTO repos (slug, path, lead)
     SELECT COALESCE((SELECT value FROM meta WHERE key = 'repo'), 'unknown'), COALESCE((SELECT value FROM meta WHERE key = 'repo_path'), '.'), 1
     WHERE EXISTS (SELECT 1 FROM meta WHERE key IN ('repo', 'repo_path'));
   CREATE TABLE ticket_repos (
     ticket INTEGER NOT NULL REFERENCES tickets(id), repo TEXT NOT NULL REFERENCES repos(slug), lead INTEGER NOT NULL DEFAULT 0,
     worktree TEXT, branch TEXT, pr_number INTEGER, pr_watched INTEGER NOT NULL DEFAULT 0, pr_checked_at TEXT, merged_at TEXT,
     PRIMARY KEY (ticket, repo)
   );
   CREATE UNIQUE INDEX ticket_repos_lead ON ticket_repos(ticket) WHERE lead = 1;
   INSERT INTO ticket_repos (ticket, repo, lead, worktree, branch, pr_number, pr_watched, pr_checked_at, merged_at)
     SELECT t.id, r.slug, 1, t.worktree, t.branch, t.pr_number, t.pr_watched, t.pr_checked_at, CASE WHEN t.state = 'merged' THEN t.updated_at END
     FROM tickets t JOIN repos r ON r.lead = 1
     WHERE t.worktree IS NOT NULL OR t.branch IS NOT NULL OR t.pr_number IS NOT NULL;
   DELETE FROM meta WHERE key IN ('repo', 'repo_path');
   ALTER TABLE tickets DROP COLUMN worktree;
   ALTER TABLE tickets DROP COLUMN branch;
   ALTER TABLE tickets DROP COLUMN pr_number;
   ALTER TABLE tickets DROP COLUMN pr_watched;
   ALTER TABLE tickets DROP COLUMN pr_checked_at;
   -- A ticket with its lead repo's work: what every one-repo reader wants.
   CREATE VIEW ticket_lead AS
     SELECT t.*, r.repo, r.worktree, r.branch, r.pr_number, COALESCE(r.pr_watched, 0) AS pr_watched, r.pr_checked_at, r.merged_at
     FROM tickets t LEFT JOIN ticket_repos r ON r.ticket = t.id AND r.lead = 1;`,
  // Cross-repo merge order: each repo's place, when the plan (or you) set one.
  `ALTER TABLE ticket_repos ADD COLUMN merge_pos INTEGER;`,
  // Triggers: the trigger a ticket came from, so its concurrency can count its running tickets.
  `ALTER TABLE tickets ADD COLUMN trigger_name TEXT;`,
  // Ticket lifecycle: a hash of the issue body seen at pickup, to notice a scope change.
  `ALTER TABLE tickets ADD COLUMN issue_hash TEXT;`,
  // Learning: tuned settings kept outside .factory/ (the active one per key has no undone_at), the
  // copy of them a ticket takes when it starts, and the lesson store with full-text search.
  `CREATE TABLE overrides (id INTEGER PRIMARY KEY, key TEXT NOT NULL, value TEXT NOT NULL, reason TEXT, created_at TEXT NOT NULL, undone_at TEXT);
   ALTER TABLE tickets ADD COLUMN settings TEXT;
   CREATE TABLE lessons (
     id INTEGER PRIMARY KEY, area TEXT NOT NULL, text TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'you',
     hits INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, retired_at TEXT, dup_of INTEGER REFERENCES lessons(id)
   );
   CREATE VIRTUAL TABLE lessons_fts USING fts5(text, area, content = 'lessons', content_rowid = 'id');
   CREATE TRIGGER lessons_ai AFTER INSERT ON lessons BEGIN INSERT INTO lessons_fts (rowid, text, area) VALUES (new.id, new.text, new.area); END;
   CREATE TRIGGER lessons_ad AFTER DELETE ON lessons BEGIN INSERT INTO lessons_fts (lessons_fts, rowid, text, area) VALUES ('delete', old.id, old.text, old.area); END;
   CREATE TRIGGER lessons_au AFTER UPDATE OF text, area ON lessons BEGIN
     INSERT INTO lessons_fts (lessons_fts, rowid, text, area) VALUES ('delete', old.id, old.text, old.area);
     INSERT INTO lessons_fts (rowid, text, area) VALUES (new.id, new.text, new.area);
   END;`,
  // Benchmarks (monitoring): one batch per suite run, and one row per task under a variant.
  // They aren't tickets, so they keep their own tables; runs.json lists them as kind benchmark.
  `CREATE TABLE bench_batches (
     id INTEGER PRIMARY KEY, suite TEXT NOT NULL, target TEXT NOT NULL, size TEXT NOT NULL, repo TEXT NOT NULL,
     variants TEXT NOT NULL, tasks INTEGER NOT NULL, max_usd REAL, max_tokens INTEGER,
     started_at TEXT NOT NULL, ended_at TEXT, stopped TEXT
   );
   CREATE TABLE bench_runs (
     id INTEGER PRIMARY KEY, batch INTEGER NOT NULL REFERENCES bench_batches(id), task INTEGER NOT NULL, title TEXT NOT NULL,
     variant TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('done', 'failed', 'skipped')), detail TEXT,
     harness TEXT, model TEXT, started_at TEXT NOT NULL, ended_at TEXT,
     tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0, usd REAL NOT NULL DEFAULT 0,
     holdout_pass INTEGER, diff_lines INTEGER, pr_lines INTEGER, cwd TEXT, transcript TEXT
   );
   CREATE INDEX bench_runs_batch ON bench_runs(batch);`,
  // Review rounds: a comment's repo, round, diff hunk, the cheap model's suggested verdict,
  // when its pushback reply was posted and the commit that fixed it; each round's token
  // start (for review.round_budget) and which PRs got its one summary comment.
  `ALTER TABLE comments ADD COLUMN repo TEXT;
   ALTER TABLE comments ADD COLUMN round INTEGER NOT NULL DEFAULT 1;
   ALTER TABLE comments ADD COLUMN hunk TEXT;
   ALTER TABLE comments ADD COLUMN suggested TEXT;
   ALTER TABLE comments ADD COLUMN suggested_why TEXT;
   ALTER TABLE comments ADD COLUMN replied_at TEXT;
   ALTER TABLE comments ADD COLUMN fix_commit TEXT;
   CREATE TABLE review_rounds (
     ticket INTEGER NOT NULL REFERENCES tickets(id), round INTEGER NOT NULL, started_at TEXT NOT NULL,
     tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0, closed_at TEXT,
     PRIMARY KEY (ticket, round)
   );
   CREATE TABLE review_posts (ticket INTEGER NOT NULL, round INTEGER NOT NULL, repo TEXT NOT NULL, posted_at TEXT NOT NULL, PRIMARY KEY (ticket, round, repo));`,
  // Split: the parts an agent proposed for a ticket, in order, and what became of them; a
  // part's ticket names its parent, and the one that keeps the work starts from its branch (base).
  `CREATE TABLE splits (
     id INTEGER PRIMARY KEY, ticket INTEGER NOT NULL REFERENCES tickets(id), n INTEGER NOT NULL,
     title TEXT NOT NULL, scope TEXT, keeps_work INTEGER NOT NULL DEFAULT 0, proposed_by TEXT NOT NULL, proposed_at TEXT NOT NULL,
     decided TEXT CHECK (decided IN ('created', 'rejected')), child INTEGER, UNIQUE (ticket, n)
   );
   ALTER TABLE tickets ADD COLUMN parent INTEGER;
   ALTER TABLE tickets ADD COLUMN base TEXT;`,
  // per: slice: the slice of SLICES.md each session built (by its S<n>, or its place), and
  // the slices a stage finished.
  `ALTER TABLE sessions ADD COLUMN slice TEXT;
   CREATE TABLE slices (
     ticket INTEGER NOT NULL REFERENCES tickets(id), stage TEXT NOT NULL, key TEXT NOT NULL, title TEXT NOT NULL,
     session INTEGER REFERENCES sessions(id), done_at TEXT, PRIMARY KEY (ticket, stage, key)
   );`,
  // Agreement benchmark: your own verdict on a comment (`factory label`), and each run that
  // re-judged the labelled comments, with what the judge said for each.
  `ALTER TABLE comments ADD COLUMN label TEXT CHECK (label IN ('fix', 'pushback', 'escalate'));
   ALTER TABLE comments ADD COLUMN labelled_at TEXT;
   CREATE TABLE agreement_runs (
     id INTEGER PRIMARY KEY, model TEXT NOT NULL, examples INTEGER NOT NULL, agreed INTEGER NOT NULL, failed INTEGER NOT NULL,
     rate REAL NOT NULL, started_at TEXT NOT NULL, ended_at TEXT NOT NULL
   );
   CREATE TABLE agreement_items (
     run INTEGER NOT NULL REFERENCES agreement_runs(id), ticket INTEGER NOT NULL, n INTEGER NOT NULL,
     yours TEXT NOT NULL, source TEXT NOT NULL CHECK (source IN ('you', 'kept')), got TEXT, why TEXT,
     PRIMARY KEY (run, ticket, n)
   );`,
  // Shared plans: each ticket file an agent published to claude.ai, one stable link per file (artifacts.ts).
  `CREATE TABLE ticket_artifacts (
     ticket INTEGER NOT NULL REFERENCES tickets(id), file TEXT NOT NULL, url TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('artifact', 'doc')), published_at TEXT NOT NULL, PRIMARY KEY (ticket, file)
   );`,
  // Factory agents (M7): an agreement run names the judge's words too (a hash of its prompt
  // from babysitter.md), and each learner run is kept with what it spent from budget.learning.
  `ALTER TABLE agreement_runs ADD COLUMN prompt TEXT;
   CREATE TABLE learner_runs (
     id INTEGER PRIMARY KEY, started_at TEXT NOT NULL, ended_at TEXT, model TEXT NOT NULL,
     status TEXT NOT NULL CHECK (status IN ('done', 'failed', 'unreadable')), why TEXT,
     merged INTEGER NOT NULL, tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0, usd REAL,
     proposals INTEGER NOT NULL DEFAULT 0, filed TEXT
   );`,
  // The maintainer's request kinds (maintainer.ts), and the factory app's own checkout: a
  // repo the maintainer works in for a look request, never one tickets or watchers list.
  `ALTER TABLE tickets ADD COLUMN request_kind TEXT;
   ALTER TABLE repos ADD COLUMN app INTEGER NOT NULL DEFAULT 0;`,
  // What GitHub last said of each PR (open, draft, merged, closed), for the window's PR links; null before the first look.
  `ALTER TABLE ticket_repos ADD COLUMN pr_state TEXT CHECK (pr_state IN ('open', 'draft', 'merged', 'closed'));`,
  // Agents ask each other (factory ask): who asked whom, what and why, the ticket it is about,
  // and for the maintainer the request it filed. A note is delivered (typed into Overwatch's
  // terminal, or given to the learner's or babysitter's next run) and later marked done.
  `CREATE TABLE asks (
     id INTEGER PRIMARY KEY, from_agent TEXT NOT NULL, to_agent TEXT NOT NULL, text TEXT NOT NULL, why TEXT,
     about INTEGER, request INTEGER REFERENCES tickets(id), at TEXT NOT NULL, delivered_at TEXT, done_at TEXT
   );
   CREATE INDEX asks_open ON asks(to_agent) WHERE done_at IS NULL;`,
  // What a babysitter note has been used for: the fix round that carried a ticket's note, or how many judgements a general note has been in.
  addColumn("asks", "used", "INTEGER NOT NULL DEFAULT 0"),
  // The plan limit (planlimit.ts): when a ticket the limit stopped starts its next session.
  addColumn("tickets", "resume_at", "TEXT"),
  // Bandit tuning (experiments.ts): the value each ticket ran with for each tunable setting it
  // was experimented on, chosen at its start, and its outcome once it finished; and each time a
  // winner became an override.
  `CREATE TABLE experiment_pulls (
     id INTEGER PRIMARY KEY, ticket INTEGER NOT NULL REFERENCES tickets(id), key TEXT NOT NULL, context TEXT NOT NULL,
     value TEXT NOT NULL, explored INTEGER NOT NULL, chosen_at TEXT NOT NULL,
     outcome TEXT CHECK (outcome IN ('merged', 'closed')), target TEXT, metric REAL, first_try INTEGER, outcome_at TEXT,
     UNIQUE (ticket, key)
   );
   CREATE INDEX experiment_pulls_arm ON experiment_pulls(key, context);
   CREATE TABLE experiment_shifts (
     id INTEGER PRIMARY KEY, key TEXT NOT NULL, context TEXT NOT NULL, from_value TEXT, to_value TEXT NOT NULL,
     override INTEGER, why TEXT NOT NULL, at TEXT NOT NULL
   );
   -- A ticket on a value other than the one in force spends from budget.learning (budget.ts LEARNING_TABLES).
   CREATE VIEW experiment_spend AS
     SELECT u.at AS started_at, u.input + u.cache_write_5m + u.cache_write_1h AS tokens_in, u.output AS tokens_out FROM usage u
     WHERE u.ticket IN (SELECT ticket FROM experiment_pulls WHERE explored = 1);`,
  // Broken checks (broken.ts): a check that couldn't run is BROKEN, not FAIL. SQLite can't
  // change a CHECK, so the table is rebuilt with its rows; nothing references it.
  `CREATE TABLE evidence_new (
     id INTEGER PRIMARY KEY, ticket INTEGER NOT NULL REFERENCES tickets(id),
     check_name TEXT NOT NULL, result TEXT NOT NULL CHECK (result IN ('PASS', 'FAIL', 'BROKEN')), detail TEXT, at TEXT NOT NULL
   );
   INSERT INTO evidence_new (id, ticket, check_name, result, detail, at) SELECT id, ticket, check_name, result, detail, at FROM evidence;
   DROP TABLE evidence;
   ALTER TABLE evidence_new RENAME TO evidence;`,
  // Lesson upkeep (learn.ts upkeepLessons): when a lesson last went into a brief, the hits a
  // merge moved from it to the lesson it repeats (so a restore takes them back), and when
  // `factory learn restore` brought it back (upkeep never merges it again).
  addColumn("lessons", "hit_at", "TEXT"),
  addColumn("lessons", "moved_hits", "INTEGER NOT NULL DEFAULT 0"),
  addColumn("lessons", "restored_at", "TEXT"),
  // A note to a repo agent (ask.ts): the repo whose agent it is; null for a global agent.
  addColumn("asks", "to_repo", "TEXT"),
  // Agent memory (memory.ts): one row per thing an agent did, with its outcome once known, and
  // full-text search over what it saw and what it wrote. `ref` ties a row to what it was about
  // (a review comment's C<n>), so an outcome can find it later.
  `CREATE TABLE memories (
     id INTEGER PRIMARY KEY, agent TEXT NOT NULL, repo TEXT NOT NULL, kind TEXT NOT NULL,
     ticket INTEGER, pr INTEGER, ref TEXT, input TEXT NOT NULL DEFAULT '', output TEXT NOT NULL DEFAULT '',
     outcome TEXT, outcome_at TEXT, outcome_source TEXT, tokens INTEGER, at TEXT NOT NULL
   );
   CREATE INDEX memories_owner ON memories(agent, repo, at);
   CREATE INDEX memories_kind ON memories(kind, ticket);
   CREATE VIRTUAL TABLE memories_fts USING fts5(input, output, content = 'memories', content_rowid = 'id');
   CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN INSERT INTO memories_fts (rowid, input, output) VALUES (new.id, new.input, new.output); END;
   CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN INSERT INTO memories_fts (memories_fts, rowid, input, output) VALUES ('delete', old.id, old.input, old.output); END;
   CREATE TRIGGER memories_au AFTER UPDATE OF input, output ON memories BEGIN
     INSERT INTO memories_fts (memories_fts, rowid, input, output) VALUES ('delete', old.id, old.input, old.output);
     INSERT INTO memories_fts (rowid, input, output) VALUES (new.id, new.input, new.output);
   END;`,
  // Ticket memory, layer 1 (journal.ts): each session's Claude Code id and transcript file, and each
  // ticket's journal, append-only, with full-text search over its text.
  `ALTER TABLE sessions ADD COLUMN claude_session TEXT;
   ALTER TABLE sessions ADD COLUMN transcript TEXT;
   CREATE TABLE ticket_events (
     id INTEGER PRIMARY KEY, ticket INTEGER NOT NULL, session INTEGER, kind TEXT NOT NULL, text TEXT NOT NULL, ref TEXT, at TEXT NOT NULL
   );
   CREATE INDEX ticket_events_ticket ON ticket_events(ticket, at);
   CREATE VIRTUAL TABLE ticket_events_fts USING fts5(text, content = 'ticket_events', content_rowid = 'id');
   CREATE TRIGGER ticket_events_ai AFTER INSERT ON ticket_events BEGIN INSERT INTO ticket_events_fts (rowid, text) VALUES (new.id, new.text); END;
   CREATE TRIGGER ticket_events_ad AFTER DELETE ON ticket_events BEGIN INSERT INTO ticket_events_fts (ticket_events_fts, rowid, text) VALUES ('delete', old.id, old.text); END;
   CREATE TRIGGER ticket_events_au AFTER UPDATE OF text ON ticket_events BEGIN
     INSERT INTO ticket_events_fts (ticket_events_fts, rowid, text) VALUES ('delete', old.id, old.text);
     INSERT INTO ticket_events_fts (rowid, text) VALUES (new.id, new.text);
   END;`,
  // The journal of every ticket from before it, out of the rows the database kept (journal.ts).
  (db: Database) => { backfillJournal(db); },
  // Ticket memory, layer 2 (recall.ts): each linked transcript's chunks, redacted, with full-text
  // search, and how many bytes of each session's transcript are indexed (-1: it wasn't there).
  // Reading the transcripts is the daemon's tick, not this migration.
  `CREATE TABLE transcript_chunks (
     id INTEGER PRIMARY KEY, session INTEGER NOT NULL, ticket INTEGER NOT NULL, line INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, at TEXT
   );
   CREATE INDEX transcript_chunks_session ON transcript_chunks(session, line);
   CREATE INDEX transcript_chunks_ticket ON transcript_chunks(ticket);
   CREATE VIRTUAL TABLE transcript_chunks_fts USING fts5(text, content = 'transcript_chunks', content_rowid = 'id');
   CREATE TRIGGER transcript_chunks_ai AFTER INSERT ON transcript_chunks BEGIN INSERT INTO transcript_chunks_fts (rowid, text) VALUES (new.id, new.text); END;
   CREATE TRIGGER transcript_chunks_ad AFTER DELETE ON transcript_chunks BEGIN INSERT INTO transcript_chunks_fts (transcript_chunks_fts, rowid, text) VALUES ('delete', old.id, old.text); END;
   CREATE TRIGGER transcript_chunks_au AFTER UPDATE OF text ON transcript_chunks BEGIN
     INSERT INTO transcript_chunks_fts (transcript_chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
     INSERT INTO transcript_chunks_fts (rowid, text) VALUES (new.id, new.text);
   END;
   ALTER TABLE sessions ADD COLUMN chunked_size INTEGER;`,
  // Ticket memory, layer 3 (digest.ts): each ticket's digest, written by Haiku, when, and the last
  // journal event and transcript chunk it covers. The link a re-request starts from is
  // tickets.parent, which splits added earlier: a part and a re-request both start from its digest.
  `ALTER TABLE tickets ADD COLUMN digest TEXT;
   ALTER TABLE tickets ADD COLUMN digest_at TEXT;
   ALTER TABLE tickets ADD COLUMN digest_event INTEGER;
   ALTER TABLE tickets ADD COLUMN digest_chunk INTEGER;`,
  // Ticket memory, layer 4 (digest.ts setDigest): the digest as the person last saved it by hand,
  // and when. Every later rewrite is told to keep their corrections; null until they edit it.
  `ALTER TABLE tickets ADD COLUMN digest_user TEXT;
   ALTER TABLE tickets ADD COLUMN digest_edited_at TEXT;`,
  // A ticket's own chat session (chat.ts): 1 when opening it paused the ticket, so closing it resumes.
  addColumn("sessions", "paused_ticket", "INTEGER NOT NULL DEFAULT 0"),
  // The owner's note (factory new --note, the New ticket dialog's second box): their own words,
  // which outweigh the factory's prompts in every brief ({{ticket.notes}}).
  addColumn("tickets", "notes", "TEXT"),
  // The PR's CI checks (watch.ts's rollup): pass | fail | running | none, and the failing checks' names.
  addColumn("ticket_repos", "pr_ci", "TEXT"),
  addColumn("ticket_repos", "pr_ci_fail", "TEXT"),
  // Reviews (reviews.ts): teammates' PRs waiting on you, one row each, with the risk the
  // intake poll scored, its reasons, and when it first saw the PR (requested_at). checks and
  // reasons are JSON. Approved rows stay (approved_at set) but drop out of reviews.json.
  `CREATE TABLE review_queue (
     repo TEXT, number INTEGER, requested_at TEXT, low_risk INTEGER, risk INTEGER, reasons TEXT,
     title TEXT, author TEXT, url TEXT, additions INTEGER, deletions INTEGER,
     pending_review INTEGER, checks TEXT, approved_at TEXT, updated_at TEXT,
     PRIMARY KEY (repo, number));
   CREATE INDEX review_queue_open ON review_queue(approved_at);`,
  // ticket_lead grows the CI columns: a view can't be altered, so it's rebuilt.
  `DROP VIEW ticket_lead;
   CREATE VIEW ticket_lead AS
     SELECT t.*, r.repo, r.worktree, r.branch, r.pr_number, COALESCE(r.pr_watched, 0) AS pr_watched, r.pr_checked_at, r.merged_at, r.pr_ci, r.pr_ci_fail
     FROM tickets t LEFT JOIN ticket_repos r ON r.ticket = t.id AND r.lead = 1;`,
  // CI history (watch.ts storeChecks): one row per check per poll of a PR, so a check failing
  // three polls running is three rows. ticket_repos.pr_ci stays the latest, for the sidebar.
  `CREATE TABLE ci_checks (
     id INTEGER PRIMARY KEY, ticket INTEGER NOT NULL REFERENCES tickets(id), repo TEXT NOT NULL, pr INTEGER NOT NULL,
     name TEXT NOT NULL, conclusion TEXT NOT NULL CHECK (conclusion IN ('pass', 'fail', 'running', 'none')), at TEXT NOT NULL,
     UNIQUE (ticket, repo, pr, name, at));
   CREATE INDEX ci_checks_ticket ON ci_checks(ticket, at);`,
  // Your teams' members (reviews.ts refreshTeams): `gh api user/teams`, then each team's members,
  // replaced whole once a day (meta review_teams_at). team is "org/slug". review.queue's
  // requested matches a request for one of these teams; teammates matches their members' PRs.
  `CREATE TABLE review_team_members (team TEXT NOT NULL, login TEXT NOT NULL, PRIMARY KEY (team, login));`,

  // Review tickets (review-run.ts): the ticket that reviews a queued PR, and whether it stops after the story.
  addColumn("review_queue", "ticket", "INTEGER"),
  addColumn("review_queue", "story_only", "INTEGER"),
  // Reviews posted to GitHub (review-post.ts): one row per post, pending or submitted, with the
  // hash of the outcome file it came from (so the same outcome never posts twice) and, once the
  // outcome tracker sees a submitted review undone, reverted_at.
  `CREATE TABLE review_posts_out (
     id INTEGER PRIMARY KEY, repo TEXT NOT NULL, number INTEGER NOT NULL, level TEXT NOT NULL,
     output TEXT NOT NULL CHECK (output IN ('pending', 'submit')), event TEXT, verdict TEXT NOT NULL,
     outcome_sha TEXT NOT NULL, posted_at TEXT NOT NULL, reverted_at TEXT);
   CREATE INDEX review_posts_out_pr ON review_posts_out(repo, number);`,
  // Tool calls (toolcalls.ts): one row per tool call an agent made, from its transcript, with the
  // sizes of its input and of the output that came back, and a short preview of the input.
  `CREATE TABLE tool_calls (
     id TEXT PRIMARY KEY, ticket INTEGER NOT NULL REFERENCES tickets(id), session INTEGER REFERENCES sessions(id),
     at TEXT NOT NULL, tool TEXT NOT NULL, input TEXT NOT NULL, input_bytes INTEGER NOT NULL,
     output_bytes INTEGER NOT NULL, error INTEGER NOT NULL DEFAULT 0);
   CREATE INDEX tool_calls_ticket ON tool_calls(ticket, at);`,
  // A ticket spawned mid-stage (factory new --from): the parent, the stage it was at and why.
  // Apart from `parent`, which means a re-request or a split part.
  addColumn("tickets", "origin_ticket", "INTEGER"),
  addColumn("tickets", "origin_stage", "TEXT"),
  addColumn("tickets", "origin_reason", "TEXT"),
  // The pr stage's red tries in a row; the third sends the ticket back to verify.
  `ALTER TABLE tickets ADD COLUMN pr_tries INTEGER NOT NULL DEFAULT 0;`,
  // Parallel groups (runner.ts startGroup): the branches of the group a ticket is in, each
  // with how it ended. A group passes once every row is done with no failure.
  // IF NOT EXISTS: before its rebase this migration ran at index 51 on live databases, so the
  // table may already be there (with the same columns).
  `CREATE TABLE IF NOT EXISTS branches (
     ticket INTEGER NOT NULL REFERENCES tickets(id), grp TEXT NOT NULL, stage TEXT NOT NULL,
     failed TEXT, done_at TEXT, PRIMARY KEY (ticket, stage));`,
  // Those same databases took the pre-rebase branches migration in origin_ticket's slot and
  // skipped it: added again here, a no-op wherever it ran.
  addColumn("tickets", "origin_ticket", "INTEGER"),
  // Factory problems (problems.ts): one row per distinct agent problem, with a count.
  `CREATE TABLE factory_problems (
     key TEXT PRIMARY KEY, kind TEXT NOT NULL, agent TEXT NOT NULL, item TEXT NOT NULL, detail TEXT NOT NULL,
     first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, count INTEGER NOT NULL, tickets TEXT NOT NULL,
     routed_to TEXT NOT NULL, needs_person INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE factory_problem_calls (id TEXT PRIMARY KEY);`,
  // Runs as records (journal.ts endSessions): how a session ended (done, failed, killed, ...) and
  // what it produced (the stage's output file), for `factory runs` and runs.json.
  addColumn("sessions", "outcome", "TEXT"),
  addColumn("sessions", "output", "TEXT"),
  // PR links (links.ts): the PRs a ticket has, found by the daemon (its worktree branch, a run's
  // `gh pr create`) or given by you. tool_calls.pr is the PR URL a `gh pr create` printed.
  `CREATE TABLE IF NOT EXISTS ticket_links (
     ticket INTEGER NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL, by TEXT NOT NULL, at TEXT NOT NULL,
     PRIMARY KEY (ticket, kind, target));`,
  addColumn("tool_calls", "pr", "TEXT"),
  // PR times (prtimes.ts): GitHub's createdAt/mergedAt/closedAt per PR, which the Metrics page counts
  // from; history is filled from the decision strings (no gh call here).
  `CREATE TABLE IF NOT EXISTS pr_times (
     repo TEXT NOT NULL, number INTEGER NOT NULL, ticket INTEGER, created_at TEXT, merged_at TEXT, closed_at TEXT,
     PRIMARY KEY (repo, number));
   CREATE INDEX IF NOT EXISTS pr_times_ticket ON pr_times(ticket);`,
  (db: Database) => { backfillPrTimes(db); },
  // Factory scripts (scripts.ts, docs/scripts-plan.md): every run, each script's lifecycle state, and the learner's verdicts.
  `CREATE TABLE IF NOT EXISTS script_runs (
     id INTEGER PRIMARY KEY, script TEXT NOT NULL, scope TEXT NOT NULL, ticket INTEGER, session INTEGER, agent TEXT,
     at TEXT NOT NULL, ms INTEGER NOT NULL, exit INTEGER NOT NULL, output_bytes INTEGER NOT NULL, args TEXT NOT NULL);
   CREATE INDEX IF NOT EXISTS script_runs_script ON script_runs(script, at);
   CREATE TABLE IF NOT EXISTS script_state (
     script TEXT NOT NULL, scope TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('trial', 'live', 'archived')),
     trial_at TEXT, request TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (script, scope));
   CREATE TABLE IF NOT EXISTS script_decisions (
     id INTEGER PRIMARY KEY, script TEXT NOT NULL, verdict TEXT NOT NULL, why TEXT, run INTEGER, at TEXT NOT NULL, ask TEXT);`,
  // The scripts a session's brief listed (scriptstats.ts): a miss counts only in a session that was told about the script.
  `CREATE TABLE IF NOT EXISTS script_listings (session INTEGER NOT NULL, script TEXT NOT NULL, scope TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (session, script, scope));`,
  // The scripter's queue (scriptjobs.ts, scripter.ts): one job per script to write or fix, with the exact tokens of the runs that did it.
  `CREATE TABLE IF NOT EXISTS script_jobs (
     id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('build', 'fix')), name TEXT NOT NULL, scope TEXT NOT NULL CHECK (scope IN ('repo', 'global')),
     spec TEXT NOT NULL, why TEXT, status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed', 'held')), approval TEXT, ask INTEGER,
     tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0, usd REAL, runs INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL, started_at TEXT, done_at TEXT, result TEXT);
   CREATE INDEX IF NOT EXISTS script_jobs_open ON script_jobs(name) WHERE status IN ('queued', 'running', 'held');
   CREATE TABLE IF NOT EXISTS script_job_runs (
     id INTEGER PRIMARY KEY, job INTEGER NOT NULL REFERENCES script_jobs(id), at TEXT NOT NULL, model TEXT NOT NULL,
     tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0, usd REAL, outcome TEXT NOT NULL, note TEXT);
   CREATE INDEX IF NOT EXISTS script_job_runs_at ON script_job_runs(at);`,
  // Who did what the journal row says (journal.ts `who`): you, triage, daemon, agent, learner, lead. Null on older rows.
  addColumn("ticket_events", "who", "TEXT"),
  // The candidate pool (candidates/pool.ts): functions a script could be, refreshed from the recorded tool calls.
  `CREATE TABLE IF NOT EXISTS script_candidates (
     id INTEGER PRIMARY KEY, intent TEXT NOT NULL, params TEXT NOT NULL, output TEXT NOT NULL,
     span TEXT NOT NULL CHECK (span IN ('calls', 'stage', 'turn')), evidence TEXT NOT NULL, estimate TEXT NOT NULL, found_by TEXT NOT NULL,
     state TEXT NOT NULL DEFAULT 'new' CHECK (state IN ('new', 'asked', 'building', 'dismissed', 'replaced')), request INTEGER,
     first_seen_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (intent, span));`,
];

export function open(path: string): Database {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true, strict: true });
  // busy_timeout: the daemon and the CLI an agent runs share this file; a writer waits
  // for the other's transaction (a PR push can take seconds) instead of failing.
  db.exec("PRAGMA busy_timeout = 30000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  // A deferred transaction that starts as a reader and then writes fails at once with SQLITE_BUSY
  // ("database is locked"): busy_timeout never applies to the upgrade. Take the write lock up front.
  const deferred = db.transaction.bind(db);
  db.transaction = ((fn: any) => { const t = deferred(fn); return Object.assign((...a: any[]) => t.immediate(...a), t); }) as any;
  const { user_version } = db.query("PRAGMA user_version").get() as { user_version: number };
  for (let v = user_version; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      const m = MIGRATIONS[v];
      if (typeof m === "string") db.exec(m);
      else m(db);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    })();
  }
  return db;
}

export const getMeta = (db: Database, key: string) =>
  (db.query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | null)?.value ?? null;
export const setMeta = (db: Database, key: string, value: string) =>
  db.query("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);

// The factory's repos. The lead is the repo the factory was made for (its factory.yaml
// is the factory's config); the others join cross-repo tickets.
// The factory app's checkout (app) is a repo row too, so a ticket can work in it, but it
// is no repo of the factory: listRepos leaves it out.
export type Repo = { slug: string; path: string; lead: boolean; app?: boolean };
const repoRow = (r: { slug: string; path: string; lead: number; app?: number } | null): Repo | null => r && { slug: r.slug, path: r.path, lead: r.lead === 1, ...(r.app ? { app: true } : {}) };

export const leadRepo = (db: Database) => repoRow(db.query("SELECT * FROM repos WHERE lead = 1").get() as any);
export const listRepos = (db: Database) => (db.query("SELECT * FROM repos WHERE app = 0 ORDER BY lead DESC, slug").all() as any[]).map((r) => repoRow(r)!);

// The lead repo, or why there's none: every command that touches a checkout needs it.
export function needLead(db: Database): Repo {
  const r = leadRepo(db);
  if (!r) throw new Error("this factory has no repo; run factory init --repo owner/name --path <repo>");
  return r;
}

// A repo the factory may work in: the lead, or one `repo add` recorded that factory.yaml's
// repos: still lists (`listed`, read by the caller from the lead's factory.yaml).
export function repoOf(db: Database, slug: string, listed: string[] | undefined): Repo {
  const r = repoRow(db.query("SELECT * FROM repos WHERE slug = ?").get(slug) as any);
  if (r?.lead || r?.app) return r;
  if (!(listed ?? []).includes(slug)) throw new Error(`${slug} isn't in factory.yaml's repos:`);
  if (!r) throw new Error(`${slug} has no checkout here; run factory repo add ${slug} --path <dir>`);
  return r;
}

// init sets the lead (again: a second init moves it); `repo add` records the others.
export function setRepo(db: Database, r: Repo) {
  if (r.lead) {
    const old = leadRepo(db);
    if (old && old.slug !== r.slug && db.query("SELECT 1 FROM ticket_repos WHERE repo = ?").get(old.slug))
      throw new Error(`tickets already worked in ${old.slug}; the lead repo can't change`);
    db.query("UPDATE repos SET lead = 0 WHERE lead = 1 AND slug != ?").run(r.slug);
    if (old && old.slug !== r.slug) db.query("DELETE FROM repos WHERE slug = ?").run(old.slug);
  }
  db.query("INSERT INTO repos (slug, path, lead) VALUES (?, ?, ?) ON CONFLICT(slug) DO UPDATE SET path = excluded.path, lead = excluded.lead")
    .run(r.slug, r.path, r.lead ? 1 : 0);
}

// A ticket's work in one repo: its worktree, branch and PR. Without `repo`, the lead
// repo's, whose row is made on the first write, in the factory's lead repo.
export type Work = { worktree: string | null; branch: string | null; pr_number: number | null; pr_watched: number; pr_checked_at: string | null; merged_at: string | null; merge_pos: number | null; pr_state: "open" | "draft" | "merged" | "closed" | null; pr_ci: "pass" | "fail" | "running" | "none" | null; pr_ci_fail: string | null };
export function setWork(db: Database, ticket: number, w: Partial<Work>, repo?: string) {
  const keys = Object.keys(w) as (keyof Work)[];
  if (!keys.length) return;
  const has = db.query("SELECT 1 FROM ticket_repos WHERE ticket = ? AND lead = 1").get(ticket);
  if (!has) db.query("INSERT INTO ticket_repos (ticket, repo, lead) VALUES (?, ?, 1)").run(ticket, needLead(db).slug);
  const where = repo ? "repo = ?" : "lead = 1";
  const r = db.query(`UPDATE ticket_repos SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE ticket = ? AND ${where}`)
    .run(...(keys.map((k) => w[k]) as any[]), ticket, ...(repo ? [repo] : []));
  if (r.changes === 0) throw new Error(`#${ticket} doesn't work in ${repo}`);
}

// Every repo a ticket works in, lead first, with its checkout. One with no rows yet
// works in the factory's lead repo.
export type TicketRepo = Work & { repo: string; lead: number; path: string };
export function ticketRepos(db: Database, ticket: number): TicketRepo[] {
  const rows = db.query("SELECT tr.*, r.path FROM ticket_repos tr JOIN repos r ON r.slug = tr.repo WHERE tr.ticket = ? ORDER BY tr.lead DESC, tr.repo").all(ticket) as TicketRepo[];
  if (rows.length) return rows;
  const lead = needLead(db);
  return [{ repo: lead.slug, lead: 1, path: lead.path, worktree: null, branch: null, pr_number: null, pr_watched: 0, pr_checked_at: null, merged_at: null, merge_pos: null, pr_state: null }];
}

// The order a cross-repo ticket's PRs merge in: the places set (`factory merge-order`),
// else the other repos by name and the lead last, so its PR lands on what it needs.
export const mergeOrder = (repos: TicketRepo[]) =>
  [...repos].sort((a, b) => (a.merge_pos ?? Infinity) - (b.merge_pos ?? Infinity) || a.lead - b.lead || a.repo.localeCompare(b.repo));
