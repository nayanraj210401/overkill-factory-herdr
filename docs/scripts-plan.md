# Factory scripts

Status: **Built**, slices 1–9 (PRs #279–#289) and the docs (slice 10). Each part below says what the code does; "Later" lists the known limits.

Agents repeat the same runs of tool calls on ticket after ticket: five `gh` calls to read an issue, three `git` calls to see where a worktree stands, a diff, a grep and a test run to test what changed. Each call costs a turn, and each output stays in the agent's context for the rest of the session.

Factory scripts replace those runs. The learner spots a repeated run and writes a spec. The maintainer writes the script. Agents run one call (`factory script ticket-context 412`) instead of five, and get one short answer. The learner keeps the scripts that pay off and archives the rest, within one fixed learning budget. When it can't decide, it asks the person through Overwatch.

The page design is `docs/prototypes/scripts/index.html` (published privately at https://claude.ai/artifact/87ibJ3RWpScNhLeY5jwCwM).

## What it builds on

| Piece | Where | State |
|---|---|---|
| Every tool call recorded, one row per call (tool, input preview, input and output size, error) | `daemon/usage.ts` → `parseToolCalls`, `recordToolCalls` in `daemon/toolcalls.ts`; runs on every daemon tick | Built (#216) |
| Runs of 3–5 calls that two or more tickets made (`batch_candidates`) | `batchCandidates` in `daemon/toolcalls.ts`; computed on demand | Built |
| The learner sees the candidates in its digest and may propose "a batch script" to the maintainer | `learnerDigest` and `runLearner` in `daemon/learner.ts`; `agents/learner.md` "Tool calls" | Built |
| `learn.target: tool_calls_per_pr` | `ticketMetric` in `daemon/learner.ts` | Built |
| `budget.learning` (default 10% of the day), with the learner held when it's spent; script work now has its own `budget.scripts` (slice 11) | `daemon/budget.ts`, `learnerHold` | Built |
| `factory ask overwatch`: a note in Waiting on you, typed into the live Overwatch terminal | `daemon/ask.ts` | Built |
| Session settings with `permissions.allow` and a PreToolUse hook | `daemon/handoff-hook.ts`, `daemon/guard.ts` | Built |
| The brief's `{{lessons}}` slot, filled per session | `fixtures/acme-api/.factory/prompts/stage.md`, `daemon/runner.ts` | Built |

What the scripts work added: where a script lives, how an agent finds and runs one, how a run is recorded and measured, how the learner judges scripts and pays for them, and the page.

## Decisions

1. **The learner proposes; the maintainer writes.** The learner never writes a file. Its proposal is a spec sent as a request to the maintainer. The maintainer edits `.factory/` and `~/.factory/` in place, with validate and backups, and never commits, pushes or opens a PR for it.
2. **Two levels, like skills and steps.** A script for one repo lives in `<repo>/.factory/scripts/`. A script that works in any repo lives in `~/.factory/scripts/`. With the same name in both, the repo's script wins for that repo's agents. A new script starts at repo level, and the learner moves it to `~/.factory/` only when the same run shows up in tickets from two or more repos.
3. **A budget of its own.** `budget.scripts` (default 5% of the day) pays for script work only: the maintainer writing, fixing and checking scripts. `budget.learning` stays for learner runs and benchmarks, and script work doesn't count in it. Both count toward the day's overall cap, once. Running a script costs no tokens.
4. **The learner is greedy and decides on its own.** Each run it ranks scripts by what they save per token they cost, then builds, keeps, fixes or archives them. It needs no approval for those calls. How freely it may build is `scripts.auto_create` (`off`, `read` by default, `all`), set from the Config page; a build the mode holds becomes an Overwatch question, the rest goes straight to the maintainer.
5. **When it can't decide, it asks the person through Overwatch.** For example when the numbers don't settle it, or when a step would go past the scripts budget. The question goes through `factory ask overwatch` to Waiting on you. The person decides there, or raises `budget.scripts`.
6. **The brief stays small.** The brief lists at most `scripts.brief_max` scripts (default 5), three lines each, about 200 tokens in all. A real memory layer for briefs is a later problem (see Later).
7. **Policy is config.** Every threshold here is a key with today's value as the default.

## The loop

```
 daemon tick                    learner run (budget.learning)          maintainer (live session)
 ───────────                    ─────────────────────────────          ─────────────────────────
 transcripts → tool_calls ──┐
                            ├─► digest: candidates + script stats ─►  verdicts:
 script runs → script_runs ─┘                                           build  ──► spec ──────────► writes the script,
                                                                         fix    ──► request ───────►  checks it on old tickets,
                                                                         keep   (nothing to do)        puts it on trial
                                                                         archive──► request ───────►  moves it to archive
                                                                         ask    ──► factory ask overwatch ─► person decides
                                                                                                              or raises budget

 session start: brief lists the scripts for this role and repo; a hook reminds an agent that
 makes a script's calls by hand; each run goes through `factory script`, which records it.
```

## Script file

One executable file with its header in comments. No separate manifest.

```bash
#!/usr/bin/env bash
# factory-script
# name: ticket-context
# description: An issue's body, comments, linked PRs and the commits that mention it, as one short answer.
# usage: ticket-context <issue> [--repo owner/name]
# replaces: Bash: gh issue > Bash: gh issue > Bash: gh pr > Bash: gh api > Bash: git log
# effects: read
# roles: spec, plan, build
# origin: learner request #88
set -euo pipefail
...
```

- `replaces` uses the same labels as `batchCandidates` (`shape()` in `daemon/toolcalls.ts`). That is how a run made by hand is matched to the script that replaces it.
- `effects`: `read` or `write`. Whether a script needs the person's approval before it is built and trialled is `scripts.auto_create`.
- `roles`: which agents see it in their brief. Leave it out for every role.
- A script may have helper files next to it (`ticket-context.jq`). A script is either `scripts/<name>` (a single file) or `scripts/<name>/run` with helpers in the same folder.
- Lifecycle state (`trial`, `live`, `archived`) is stored in `script_state`, not the file, so the learner's verdicts never rewrite the script. A script with no state row (written by hand) counts as on trial. `factory script archive` moves the file to `scripts/.archive/<name>`, and `restore` moves it back, on trial from then on.

## Where agents learn about scripts

1. **The brief.** A `{{scripts}}` placeholder joins `{{lessons}}` in the stage template (`PLACEHOLDERS.stage` in `daemon/prompts.ts`, and `stage.md`):

   ```
   Scripts: use these instead of the calls they replace
   {{scripts}}
   ```

   `daemon/runner.ts` fills it at session start (and at a handoff) with the trial and live scripts for the agent's role and repos, best saving first, at most `scripts.brief_max`:

   ```
   - factory script ticket-context <issue> [--repo owner/name]
     An issue's body, comments, linked PRs and the commits that mention it, as one short answer.
     Use instead of: gh issue view, gh pr list, gh api …/timeline, git log --grep
   ```

   Every other script is still there through `factory script list`, which the paragraph names in one line. Each session's listing is recorded in `script_listings` (session, script, scope), which is how misses are limited to sessions that were told about the script.

2. **The reminder.** A PostToolUse hook (`daemon/nudge.ts`, set up beside the guard in the session's settings by `daemon/handoff-hook.ts`) matches each Bash, Read, Grep or Glob call against the first call of every listed script's `replaces` run. The scripts the brief listed are written at session start to `nudge-scripts.json` in the ticket folder, and the hook reads that file, not the database. On a match it returns one line as `additionalContext`: "`ticket-context` does this and the next 4 calls in one: factory script ticket-context <issue>. Use it next time." It never blocks, stays silent on any error, and reminds once per script per session (`nudge-state.json`). A call to `factory script` itself never matches. It is off with `scripts.nudge: false`.

3. **Permission.** The session settings add `Bash(factory script:*)` to `permissions.allow`, so a script never waits on a prompt.

## Running a script

`factory script <name> [args…]` (an alias of `factory script run <name>`):

- runs only a script that isn't archived, found in the repo's `.factory/scripts/`, then `~/.factory/scripts/`, from the main checkout, because `.factory/` is excluded from git and so isn't in ticket worktrees;
- runs it in the agent's current directory with `FACTORY_TICKET`, `FACTORY_REPO` and a temporary folder `T` in its environment;
- caps the output at `scripts.max_output_kb` and says how much was cut;
- writes one `script_runs` row: `(id, script, scope, ticket, session, agent, at, ms, exit, output_bytes, args)`.

Other subcommands:
- `factory script list [--json] [--all]` (`--all` includes archived)
- `factory script show <name>`
- `factory script runs <name>`
- `factory script stats [--json] [--days n]` (what the digest reads)
- `factory script page [--json]` (everything the page shows; the daemon also writes it to `scripts.json`)
- `factory script trial <name> [--request <ask id>] [--approved]`, `live <name>`, `archive <name>`, `restore <name>`: the maintainer's and the page's state changes. `trial` needs a script that validates, and refuses, without `--approved`, a script that `scripts.auto_create` keeps for the person (`off`: any; `read`: a `write` one; `all`: none). `live` records a promote "by the person".
- `factory script budget [--json]`: `budget.scripts` today as `{limit, spent, left, resets_at, by_script: [{name, input, output}]}`
- `factory learn budget [--json]`: `budget.learning` today (learner runs and benchmarks, no script work), with its split

The hard-stop hook sees only `factory script <name>`, not the commands inside it. So `factory validate` checks each `effects: read` script's text against the guard's rules (`daemon/guard.ts`: push to main, destructive commands, writes outside the worktree) and refuses one that matches. Like the guard itself, this catches the usual forms, not every possible one.

## Measuring

Per script, over a window (30 days on the page, the newest finished tickets in the digest):

- **runs**, **errors** (non-zero exit), **average output size**
- **calls saved**: runs × (calls in `replaces` − 1)
- **output saved**: the replaced calls' average output (from `tool_calls`) minus the script's average output. This can be negative, as with `lint-explain`.
- **misses**: sessions that made the `replaces` run by hand after the script reached trial. This is `callRuns`' window matching (shared with `batchCandidates`), limited to sessions that started after the script's trial start and whose brief listed it (`script_listings`).
- **adoption**: runs ÷ (runs + misses)
- **cost**: tokens the maintainer spent on its requests (see Budget)

## The learner

Digest additions (`learnerDigest`):
- `scripts`: each script's state, scope, the numbers above, and its cost so far
- `budget`: `budget.learning` today, what's spent, and by what (learner runs, benchmarks)
- `scripts_budget`: `budget.scripts` today, `{limit, spent, left, resets_at, by_script}`; the learner reads it for every script decision
- the existing `batch_candidates`, minus runs a script already replaces.

`agents/learner.md` gets a "Scripts" section that replaces today's "A batch script" bullet. Each run, the learner gives every script and the top candidates one verdict:

| Verdict | When | What the daemon does |
|---|---|---|
| `build` | A candidate seen in enough tickets (`scripts.min_tickets`, default 2) whose calls don't depend on each other, worth more than its estimated cost | Files the spec as a request to the maintainer |
| `keep` | The script saves more than it costs and its adoption holds | Records it; ranks it in the brief |
| `fix` | Errors above `scripts.max_error_rate`, or output larger than the replaced calls | Files a request to the maintainer |
| `promote` | Trial done (`scripts.trial_tickets`) and adoption ≥ `scripts.min_adoption` | Marks it live |
| `archive` | Unused for `scripts.archive_unused_after` tickets, saving below zero, or a better script replaces it | Marks it archived; the maintainer moves the file |
| `ask` | The numbers don't settle it, or the next step would go past the budget | `factory ask overwatch` with the question and the evidence |

"Greedy" means that when the budget can't pay for everything, the learner spends it on the highest saving per token first, and builds nothing it can't finish within the budget. Every verdict goes in a new `script_decisions` table (`script, verdict, why, run, at, ask`), which the page shows as Decisions.

`keep`, `promote` and `archive` change only database state, so the daemon applies them directly. Only file changes (`build`, `fix`, moving an archived file) go to the maintainer, per maintainer-owns-config.

`parseVerdicts` reads the `SCRIPT:` blocks (`agents/learner.md` has the format) next to the free-form proposals, so a verdict is applied without reading prose; a block with a missing field or an unknown verdict is skipped. `promote` is refused, with the reason recorded, unless the trial is long enough and adoption high enough. The requests the daemon files read `Write factory script "<name>" (…)`, `Fix factory script "<name>" (…)` and `Move factory script "<name>" to …/.archive/`, with the spec or numbers as the evidence. A `write` build and a `build` or `fix` with no budget left go to Overwatch as a question instead.

## The maintainer

`agents/maintainer.md` gets "Writing a script":

1. Write the file at the level the spec names, with the header filled in.
2. Run `factory validate`.
3. Run the script against two recent tickets from the spec's evidence. Compare its answer with what those tickets' original calls returned (`factory recall <id> "<words>"` finds them). The answer must carry what the agent used from those calls.
4. Run `factory script trial <name> --request <note id>`, which records the start and the request it answers. `--approved`, after the person approved it through Overwatch, when `scripts.auto_create` keeps it for them (see the config table).
5. Answer the request with what was checked.

A `fix` request is the same, from step 2. A move request is `factory script archive <name>`, and `restore` undoes it.

## Budget

- `budget.scripts` is a separate budget, in the same format as `budget.learning`: a share of the day (`5%`, the default) or tokens (`500k`, or `500k/50k` for input and output). A share of no day cap is no cap.
- It pays for the maintainer's work on a script request (`daemon/scriptwork.ts`). Its tokens come from the maintainer's transcripts: the usage between the request reaching its terminal (`delivered_at`, else when it was filed) and the request being marked done. Where two requests overlap, each message's tokens are split evenly. These tokens are not in `usage` (which holds ticket folders), so the day's total counts them once, and `budget.learning` doesn't count them. Trials cost nothing of their own.
- `budget.learning` goes back to learner runs, benchmarks and experiments. The learner's own run is held by it as before, whatever script work has spent.
- When script work has used `budget.scripts`, a `build` or `fix` goes to Overwatch as a question: "Archive a script or raise budget.scripts?". The learner keeps running; it can still keep, promote, archive and ask.
- `scriptsUsage` and `scriptsSplit` (`daemon/budget.ts`) give the spend, in all and by script, for the page's meter, `factory script budget` and the digest's `scripts_budget`. Each script's `cost` in `scriptStats` is its share of the script work, by name.

## Config

In `factory.yaml`, or `~/.factory/config.yaml` for every factory. Validated, and listed in the settings reference the maintainer's brief includes.

| Key | Default | What it does |
|---|---|---|
| `budget.scripts` | `5%` | The scripts budget: a share of the day (`5%`) or tokens (`500k`, `500k/50k`). Script work only; not part of `budget.learning` |
| `scripts.enabled` | `true` | Off: no brief section, no reminder, no learner verdicts; `factory script` still runs scripts |
| `scripts.brief_max` | `5` | Scripts listed in one agent's brief |
| `scripts.nudge` | `true` | The PostToolUse reminder |
| `scripts.min_tickets` | `2` | Tickets a candidate needs before the learner may build it |
| `scripts.trial_tickets` | `10` | Tickets a script stays on trial |
| `scripts.min_adoption` | `0.5` | Adoption a trial needs to go live |
| `scripts.max_error_rate` | `0.05` | Above this, the learner asks for a fix |
| `scripts.archive_unused_after` | `20` | Tickets without a run before archive |
| `scripts.max_output_kb` | `16` | Output cap per run |
| `scripts.auto_create` | `read` | Which scripts the learner may build without asking: `off` asks for every one, `read` asks for `write` scripts only, `all` asks for none. Also on the Config page (Scripts). |
| `scripts.write_needs_approval` | | Deprecated: `false` means `all` when `auto_create` is unset; `auto_create` wins when both are set. `factory validate` says so. |

## The page

`mods/factory-scripts` (⌘8, under Metrics in the menu; the entry is in `lib/pages.js`, and `node scripts/gen.mjs` writes the layout and keys). It reads `scripts.json` from the factory's folder, as Metrics reads `metrics.json`. The daemon writes that file from `scriptsPage` (`daemon/scriptspage.ts`, also `factory script page --json`), checked against `validateScriptsPage` in `lib/scripts.js`. The view logic is in `lib/scripts.js` with `tests/scripts.test.mjs`, and the mod only lays it out. RECIPE.md describes the page.

- **Header strip:** scripts in use, calls saved (30 days), output kept out of context, change in tool calls per ticket, candidates waiting (not counting ones a script can't replace).
- **Scripts budget meter:** "Scripts budget · today X of Y", today's spend against `budget.scripts`, as one bar segmented by script (the top few by spend, then "other"), what's left, the reset time. The note under it: the scripts budget pays for the maintainer writing, fixing and checking scripts; the learner spends it greedily on the scripts that save the most per token, and asks through Overwatch when it runs out or can't decide.
- **Library:** live, on trial and archived scripts in a list, and one script's detail beside it:
  - **Overview:** what it replaces → the one call, 30-day runs and misses, adoption, its three brief lines, its history.
  - **Source**
  - **Runs**
  - Buttons: Make live, Archive, Restore, Ask maintainer to change (`e`), and Ask learner for a spec on a candidate. Each opens the `factory-ask` confirm dialog, and on confirm runs `factory ask <agent> "<request>" --why "..."`, which types the request into that agent's terminal. The page never edits a script.
- **Candidates:** repeated runs with tickets, runs and output size, and their state (new, asked, building). A run where a Read follows a Grep or Glob is marked as one a script can't replace.
- **Decisions:** the learner's verdicts with why, what happened, and the open Overwatch question with an Open Overwatch button.

An `ask` verdict also appears in the sidebar's Waiting on you as an Overwatch row. Under `herdr-app check` the page draws `fixtures/acme-api/scripts.json`.

## Slices

One feature per sub-agent. Each slice ended with its tests and `scripts/check.sh` passing.

1. **Store and CLI.** **Built** (`daemon/scripts.ts`, `daemon/scripts.test.ts`, `factory script list|show` and the validate hook in `daemon/cli.ts`, `bashHit` exported from `daemon/guard.ts`).
   - The header parser.
   - Lookup across `.factory/scripts/`, `~/.factory/scripts/` and `.archive/`.
   - `factory script list|show`.
   - `factory validate`: the header, the executable bit, and guard rules on `effects: read` scripts.
   - Done when: validate catches a bad header and a `git push` in a read script; list shows both levels, with the repo's script winning.
2. **Run and record.** **Built** (`runScript`, `scriptRuns`, `scriptsConfig` in `daemon/scripts.ts`, the three tables in `daemon/db.ts`, `factory script <name>|runs` in `daemon/cli.ts`, the allow rule in `daemon/allow.ts`, `scripts.*` in `daemon/validate.ts`, tests in `daemon/scripts.test.ts`).
   - `factory script <name>` with the environment and output cap.
   - Migration for `script_runs`, `script_state` (state, trial start, request) and `script_decisions`.
   - `Bash(factory script:*)` in the session settings.
   - Done when: a run from a ticket worktree writes its row with ticket and session, and a running agent doesn't get a permission prompt.
3. **The brief.** **Built** (`briefScripts` in `daemon/scripts.ts`, `scriptsFor` and the `scripts` slot in `daemon/runner.ts` and `daemon/handoff.ts`, `{{scripts}}` in `daemon/prompts.ts` and `stage.md`, `scripts.brief_max`).
   - The `{{scripts}}` placeholder and filling it in `runner.ts`, filtered by role and repo, ranked, capped at `brief_max`.
   - Add to the brief snapshot test.
   - Done when: a builder's brief lists the right scripts, and the section disappears with none.
4. **The reminder hook.** **Built** (PostToolUse with `additionalContext`, `daemon/nudge.ts`, `nudgeScriptsFor` in `daemon/runner.ts`, `scripts.nudge`; listed scripts in `<ticket folder>/nudge-scripts.json`).
   - Check PostToolUse `additionalContext` on the pinned Claude Code first.
   - `daemon/nudge.ts`, once per script per session, behind `scripts.nudge`.
   - Done when: a test session making `gh issue view` gets the line once.
5. **Measuring.** **Built** (`scriptStats` in `daemon/scriptstats.ts`, `script_listings` written at session start and handoff, `callRuns` shared with `batchCandidates`, `factory script stats`; cost stays null until slice 7).
   - `factory script stats`: calls saved, output saved, misses, adoption, cost.
   - Done when: the numbers on fixture transcripts match a hand count.
6. **The learner.** **Built** (`parseVerdicts` and `applyVerdict` in `daemon/learner.ts`: digest `scripts` and `budget`, verdicts to `script_decisions`, `promote`/`archive` change state, `build`/`fix`/archive go to the maintainer, `ask`, write builds and over-budget builds go to Overwatch; the `scripts.*` thresholds in config).
   - Digest `scripts` and `budget`.
   - The verdict format and parser.
   - Applying `keep`, `promote` and `archive`; filing `build` and `fix`; `ask` → Overwatch.
   - The learner.md section.
   - Done when: a fixture digest produces each verdict, and an over-budget build becomes an `ask`.
7. **Budget accounting.** **Built** (`daemon/scriptwork.ts`: the maintainer's transcript tokens between a script request's delivery and done, split evenly where requests overlap; counted in the day's total once; per-script `cost` in `scriptStats`). Slice 11 moved them out of `budget.learning` into their own `budget.scripts` (`scriptsUsage`, `scriptsSplit`, `scriptsHold`, `factory script budget [--json]`, the digest's `scripts_budget`).
   - Maintainer usage on script requests counted in `budget.scripts`, split by script.
   - Done when: a script request's tokens show in the scripts budget and the learner's `build` and `fix` check it, not the learning hold.
8. **The maintainer.** **Built** (`trialScript`, `archiveScript`, `restoreScript` in `daemon/scripts.ts`; `factory script trial|archive|restore`; "Writing a script" in `agents/maintainer.md`). "Writing a script" in `agents/maintainer.md`, and `factory script trial`. Done when: a dry run of a fixture spec ends with the script on trial.
9. **The page.** **Built** (`mods/factory-scripts`, view logic in `lib/scripts.js`, the Scripts entry in `lib/pages.js`, key ⌘8).
   - `mods/factory-scripts`, `lib/scripts.js` with tests, `pages.js` entry, sidebar item.
   - Done when: `herdr-app check factory-scripts` passes and the page matches the prototype on fixture data.
   - 9a **Built**: `scriptsPage` (`daemon/scriptspage.ts`) gives the page one data source, `factory script page --json` and `scripts.json` beside `metrics.json` (checked by `lib/scripts.js`), plus `factory script live <name>` for "Make live".
10. **Docs.** **Built**: `docs/plan.md` (Learning loop, Budgets, the Scripts page, the settings row), `RECIPE.md` for the page, `README.md`, and this file.

Slices 1 → 2 → 3 are the minimum that saves calls: scripts the maintainer writes by hand reach agents and get counted. Slices 4–8 close the loop. Slice 9 needs slice 5's stats and can start on fixtures after slice 2.

## The learner's memory file

The learner is a one-shot `claude -p` run, so it keeps what it must remember in a file: `<factory dir>/memory/learner.md` (next to `factory.db` and `scripts.json`). It is plain markdown, made with two headings on first write, and you can open and edit it. It is not the memory store (`factory memory search`, the `memories` table): that holds raw examples under lessons; this holds what you decided and what the learner wants its next run to know.

```
## Decisions
- 2026-12-06 · script ticket-context · approved build · "yes, read-only is fine" (ask #123)

## Notes
- 2026-12-06 · held back gh-pr-diff: re-check its adoption after 10 tickets
```

- **You answer** with `factory learn decide <ask id> yes|no ["<why>"]` (Overwatch runs it for you). It must be an open question from the learner to Overwatch. It closes the question, adds a Decisions line, and keeps the answer as data (`learner:decision:<subject>`), so nothing parses the markdown. A yes on a build approval files the maintainer request the learner would have filed ("approved by the person (ask #N)", so the maintainer runs `factory script trial <name> --approved`). A no on a build is remembered: no new approval question for that script for `learn.memory_declined_days` (default 30). A yes or no on the budget question is only recorded; raising `budget.scripts` is your own config change. `factory asks done` on such a question still works, and prints a hint to use `decide`.
- **The learner reads it**: the run's prompt has a "Your memory (memory/learner.md)" section with the newest entries that fit `learn.memory_max_kb` (default 8), oldest dropped first. Its answer may carry up to 3 `REMEMBER: <line>` lines a run, appended under Notes.
- `factory learn memory [--json]` prints the file.

## Later

- **A memory layer for briefs.** The brief keeps growing: lessons, agent memory, the ticket digest, now scripts. `brief_max` holds this section for now. The longer-term fix is a layer the agent queries for what it needs instead of receiving everything up front.
- **Better candidate grouping.** `shape()` labels a Bash call by its first word or two, so different `gh api` calls look the same. Group by more of the command, or give the learner two or three examples per candidate, if it proposes scripts that don't fit. The coarse label also means a script whose first `replaces` label is more specific than `shape()`'s never matches the reminder.
- **Script work and cost.** The maintainer's script work can't be told apart from its other work in the same minutes, and a repo script and a global one with the same name share one cost.
- **Which builds ask.** `scripts.auto_create` decides: `off` asks for every build, `read` (default) for a `write` script, `all` for none. A held build becomes an Overwatch question and is not asked again while that question is open. The person's answer is kept: see "The learner's memory file".
- **The page in the app.** It was built and tested on fixture data, and not checked in the running Herdr app.
- **Sharing scripts.** `.factory/` is local and never pushed, so a teammate's factory can't reuse your scripts. An export, like blueprint steps, could come later.

## Not in scope

- Scripts for global agents (Overwatch, the maintainer, the babysitter). Their sessions work differently; add them once worker agents show the loop pays.
- Codex or other harnesses (Claude only for now).
- Scripts that call an LLM. A script is plain shell and costs no tokens to run.
