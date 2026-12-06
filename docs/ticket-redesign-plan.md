# Ticket page redesign: plan

## TL;DR

The ticket page is where you spend most of your time, and today it is a status board (Overview) with a chat bolted on. This plan turns it into a chat first, with the run beside it.

1. **Chat is the main view.** A new ticket starts blank. You and the planner interview each other, then you push the brief into the factory.
2. **The page always says whose turn it is.** A "Your move" card replaces the dead-end "no agent running".
3. **The blueprint drives the page.** Its steps, parallel branches and human gates are what the page draws, including a blueprint you wrote.
4. **The ticket lead stops being a session that lives for days.** It wakes on an event, reads the digest, acts and ends. Today it is kept until merge or close, and that is a standing cost.
5. **The factory handles the routine.** Triage picks the blueprint, the daemon restarts, rebases and resumes, the learner saves lessons. All of it shows in the chat and Activity, and none of it asks you.

The design is `docs/prototypes/ticket-v3` (to be added) and is published privately at https://claude.ai/artifact/Qf21mobd6Mxbh5oVVgBoHK. Sample data is ticket #10071, in Herdr's theme tokens and fonts only.

Settled: no new colours or fonts, everything is `t.<token>` and `mono()`. Cloud is "coming soon" and the design doesn't depend on where agents run.

## What exists today

| Piece | Where | State |
|---|---|---|
| The V2 ticket page: Overview, Chat, Diff switch, right dock, Memory tab | `mods/factory-ticket/v2.js`, `lib/ticketv2.js`, `lib/ticketchat.js` | Built, gated by `v2UI` |
| Chat view of the ticket's agent, own session, composer routes | `lib/ticketchat.js` (`chatSessions`, `ownChat`, `composerRoute`), `mods/factory-chat` | Built |
| A ticket lead session that drives the blueprint as a checklist, logs to `LEAD.md` | `daemon/lead.ts` (`leadPrimer`, `ensureLead`, `leadTick`), gated on `leadDrives` | Built |
| The lead's lifetime | `ensureLead` restarts it if gone; `leadTick` ends it only on `merged` or `closed` | Built. This is the cost problem |
| Stage done ends the worker session and the lead hears `run-ended` | `recordStageDone` in `daemon/lead.ts` | Built |
| The ticket digest, `factory digest --json`, rewritten by a cheap model | `daemon/status.ts`, Memory tab in `v2.js` | Built |
| Parallel branches: a `parallel:` group stage runs its branches at once | `daemon/validate.ts` (`parallelRefs`), `daemon/blueprints.ts` | Built in the schema. The page draws it as one row |
| Stage `gate: human \| auto`, `on_fail`, `requires`, `output` | `daemon/blueprints.ts`, `daemon/validate.ts` | Built |
| The diff as a window overlay, confirm dialogs as `dialog` overlays | `openOverlay` in `lib/store.js:319`, `mods/factory-diff`, `mods/factory-ask` | Built |
| Daemon recovery: restart a run, unstick, stall recovery | `daemon/unstick.ts` (`restartRun`), lead-on branch in `daemon/drives.test.ts` | Built |
| PR linking and observation (`pr-ci-red`, `pr-conflict`, `pr-merged`) | `daemon/watch.ts`, lead primer | Built (Observer 3) |
| Learner and lessons filled into the brief's `{{lessons}}` slot | `daemon/learner.ts`, `daemon/runner.ts` | Built |

What is missing:
- the blank-start flow and the interview-to-push handoff (a "brief" and a push action)
- a page state that says whose turn it is, from data the daemon already has
- the blueprint's parallel branches and end step drawn on the page
- a lead that sleeps
- triage picking the blueprint after a push, with its reason shown
- the file popup, and a Sessions tab.

## Decisions

### 1. Chat first, Overview gone

The default view is Chat. The Overview's pieces move: the stage strip stays under the title, the plan, checks and questions go into the run panel, files changed open in a popup. Overview, Chat and Diff stop being three equal tabs. Diff stays a popup, as it is now.

*Why:* you ask, answer and steer in the chat. The overview was a place you read and then went elsewhere to act.

### 2. One banner says whose turn it is

Above the chat, one line: `Nothing is running · your merge`, `S2 is waiting for you`, `2 agents working`, `Parked on a hard stop · waiting on you`. A "Your move" card at the end of the chat carries the options and the buttons. It comes from `ticketKind` (`asks`, `parked`, and so on) and the blueprint's gate, not from new daemon state.

*Why:* "no agent running" with a red dot says nothing about what you should do.

### 3. The blueprint is the page

The page draws whatever the blueprint defines: stage names, `parallel` groups as a bracket with a lane per branch, a `gate: human` stage as a "Your move" card. A step's name and meta line come from the blueprint. Triage reads every blueprint in the repo, yours included, and picks one.

**The end step is the last stage with `gate: human`.** The prototype invented `end.label` and `end.autopilot`. Don't add those. Reuse `gate`, add one optional `label` for the button text ("Publish v1.8.0"), and add one rule: an end stage whose action can't be undone (a deploy, a publish) never runs on Autopilot, whatever the level. The daemon needs to know which stages are irreversible, and that is one `irreversible: true` flag on the stage, default `false` for merge and `true` only where the author sets it.

### 4. The lead sleeps

Today `ensureLead` keeps one session per ticket until merge or close (`daemon/lead.ts`). A ticket parked for three days keeps a paid, growing context the whole time.

New behaviour, behind a config switch so the old path stays (see "Deprecate, not delete"):

- The lead wakes on an event: `run-ended`, a worker's question, a failure, a `pr-*` event, or a message from you.
- It reads the digest and the last N events, acts (starts a run, answers, parks), rewrites the digest and `LEAD.md`, and ends its session.
- Between wakes there is no session. The page says "Ticket lead asleep" and the composer says "wakes when you send".
- Each wake is journalled with its token cost, so the Memory tab can show wakes, average load and total.

Memory lives in three files, none in a running session: `brief.md` (what you and the planner agreed), the digest (what the lead reads on wake), `LEAD.md` (decisions and why). Your answers and the learner's lessons feed the digest and repo memory.

Policy goes in repo config, not daemon code: `lead.mode: always | sleep` (default `always` until proven), `lead.keep` (how many events a wake loads), `lead.digestModel`. The names are proposals.

*Risks:* the lead loses in-context reasoning between wakes (the digest and `LEAD.md` must carry it); a cold start costs tokens each time (measure before making `sleep` the default); two events arriving together must wake it once (the existing `emitOnce` is idempotent, so use it).

### 5. The daemon's actions show, and don't ask

Rate-limit waits, one restart before parking, a rebase after a merge conflict, a CI rerun: each appears as a quiet row in the chat and a yellow row in Activity, marked "Nothing for you to do". A retry budget caps them; when it runs out the ticket parks and the "Your move" card appears. Most of this exists in `unstick.ts` and the lead's `pr-conflict` path. The work is journalling them in a shape the page can read, and tagging each event with who did it (you, triage, daemon, agent, learner, lead).

### 6. Triage picks the blueprint

After a push, triage picks a blueprint and says why ("quick, 92% sure, like #10042 and #10049"). You override with a chip if you disagree. The brief panel says how many blueprints it read and how many are yours. Today grooming does this and the Overview shows the result afterwards (`groomed: runs the quick blueprint`); the change is to move it before the first stage and show the reason.

### 7. Three ways to start

A new ticket is a blank chat with three paths: **Talk it through** (the interview), **Already groomed** (paste the ticket, optionally pick a blueprint, skip the interview), **Hand it to the factory** (Autopilot, asks only on hard stops). The hands-on level (Guided, Light, Autopilot) is chosen at push, defaults to Light, and lives in config like any policy.

### 8. Your own session

The Sessions tab lists the factory's sessions (lead asleep, builders, pr-writer) and yours. `+ Session` starts one with an agent and a place: **own branch** (default, doesn't touch the builders) or **ticket worktree** (builders pause on files you touch). The factory never restarts or answers your session. It reads its commits, adds its cost to the ticket, and tells the lead at the next wake. Most of the plumbing exists as `ownChat` and `OWN_STAGE`. Own-branch is new (see open questions).

### 9. Files open in a popup

Any file name (chat, tool row, Changes, Memory) opens a centered `window` overlay, like the diff does now: a file list on the left, and Rendered, Changes and Source views. Markdown renders, code shows a diff, factory-written files like the digest are read-only. A new mod, `factory-file`, following `mods/factory-diff/main.js`.

## Phases

Each phase ends in something you can use, and the next one doesn't need the last to be perfect. All of the page work stays behind `v2UI` until phase 7. One feature per sub-agent.

| # | Phase | What ships | Touches | Tests |
|---|---|---|---|---|
| 1 | Chat first shell | Chat default view, banner, stage strip under the title, run panel with Blueprint, Activity, Brief, Memory, Changes | `v2.js`, `ticketv2.js`, `ticketchat.js` | `tests/ticketchat.test.mjs`, new banner/kind cases |
| 2 | "Your move" card | Card at the end of the chat for asks, parks and the end step, with its buttons | `v2.js`, `ticketv2.js` (`buttons`, `ticketKind`) | kind → card cases |
| 3 | Blueprint on the page | `parallel` groups as lanes, per-branch status, branch threads, end step from `gate` and optional `label` | `blueprints.ts` (label, irreversible), `validate.ts`, `v2.js` | `validate.test.ts`, blueprint fixtures |
| 4 | Daemon actions in the chat | Journal restarts, rebases, waits, retries with `who`; Activity tab; retry budget parks | `unstick.ts`, `lead.ts`, `ticketv2.js` | `unstick.test.ts`, `drives.test.ts` |
| 5 | File popup | `factory-file` mod, markdown render, diff, source | new mod, `lib/store.js` | render cases |
| 6 | Sessions tab, own session | Factory and own sessions, `+ Session`, own branch | `ticketchat.js`, `v2.js`, worktree code | `ticketchat.test.mjs` |
| 7 | Lead sleeps | `lead.mode: sleep`, wake and sleep, wake cost journal, Memory tab numbers | `lead.ts`, `status.ts` | wake and sleep, double-event, cost cases |
| 8 | Blank start and triage | Three start paths, push action, brief, triage with a reason | `store.js`, `blueprints.ts`, groom agent | start path cases |

Order: 1 and 2 first (you feel the redesign immediately), 3 and 4 next (they make the page honest), 5 and 6 are independent, 7 last because it changes daemon behaviour and needs a measurement before it becomes the default.

## Deprecate, not delete

The old Overview and the always-on lead stay until the new ones are proven.

- `v2UI` gates the chat-first page. Turning it off gives the current page.
- `lead.mode: always` keeps today's lead. `sleep` is opt-in per repo, and becomes the default only after a week of measured wakes.
- Blueprints without `label` or `irreversible` behave as they do now.

## Open questions

- **Own branch.** Does a user session today attach to the ticket's worktree or get its own checkout? If only the worktree, own-branch needs a new `git worktree add`, and the "builders pause on files you touch" rule needs a way to pause a builder.
- **Timer wake.** Should the lead also wake on a timer, to check a PR that has gone quiet? Event-only is cheaper; the `pr-*` events probably cover it.
- **Idle cost.** What does a cold wake cost on a real ticket (digest plus events plus the system prompt)? Measure on two or three tickets before choosing the default.
- **Interview agent.** Is the planner a new agent file or the existing groom agent in a chat? The first is cleaner; the second is less to build.
- **Brief file.** Where does `brief.md` live (`tickets/<id>/`, next to `LEAD.md`) and does groom read it instead of the ticket text?
- **Learner Undo.** The prototype shows "Undo" on a learned lesson. Does the learner store lessons somewhere a single one can be removed?

## Out of scope

- Cloud agents. The design doesn't depend on where agents run.
- Changing what the learner learns or its budget.
- Changing the blueprint editor page.
- Codex or other harnesses.

## From prototype to code

| Prototype | Real |
|---|---|
| `--t-*` tokens | `theme().<token>` |
| `--herdr-mono`, `--herdr-ui` | `settings().font_family` via `mono()`, the UI default |
| The "To:" pill | `chatTarget`, `composerRoute` |
| Banner, "Your move" card | new, from `ticketKind`, `buttons`, blueprint gate |
| Activity rows, tagged by who | the ticket's journal events, plus a `who` field |
| File popup | `openOverlay({ mod: "factory-file", kind: "window", width: 0.8, height: 0.85 })` |
| Memory tab | `factory digest --json`, `LEAD.md`, repo lessons |
| Sample data | #10071 |
