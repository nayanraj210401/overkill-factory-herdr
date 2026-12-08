# Factory scripts

Status: **Built**, slices 1–9 (PRs #279–#289), the docs (slice 10) and slice 14, the scripter. Each part below says what the code does; "Later" lists the known limits.

Agents repeat the same runs of tool calls on ticket after ticket: five `gh` calls to read an issue, three `git` calls to see where a worktree stands, a diff, a grep and a test run to test what changed. Each call costs a turn, and each output stays in the agent's context for the rest of the session.

Factory scripts replace those runs. The learner spots a repeated run and writes a spec. The scripter, a global agent of its own, writes the script. Agents run one call (`factory script ticket-context 412`) instead of five, and get one short answer. The learner keeps the scripts that pay off and archives the rest, within one fixed learning budget. When it can't decide, it asks the person through Overwatch.

The page design is `docs/prototypes/scripts/index.html` (published privately at https://claude.ai/artifact/87ibJ3RWpScNhLeY5jwCwM).

## What it builds on

| Piece | Where | State |
|---|---|---|
| Every tool call recorded, one row per call (tool, input preview, input and output size, error) | `daemon/usage.ts` → `parseToolCalls`, `recordToolCalls` in `daemon/toolcalls.ts`; runs on every daemon tick | Built (#216) |
| Runs of 3–5 calls that two or more tickets made (the digest's `candidates`), compared by normalized command | The candidate pool (`daemon/candidates/`); `batchCandidates` is deleted | Built (slices 1 and 2 of "The candidate pool") |
| The learner sees the candidates in its digest and may propose "a batch script" (a job for the scripter) | `learnerDigest` and `runLearner` in `daemon/learner.ts`; `agents/learner.md` "Tool calls" | Built |
| `learn.target: tool_calls_per_pr` | `ticketMetric` in `daemon/learner.ts` | Built |
| `budget.learning` (default 10% of the day), with the learner held when it's spent; script work now has its own `budget.scripts` (slice 11) | `daemon/budget.ts`, `learnerHold` | Built |
| `factory ask overwatch`: a note in Waiting on you, typed into the live Overwatch terminal | `daemon/ask.ts` | Built |
| Session settings with `permissions.allow` and a PreToolUse hook | `daemon/handoff-hook.ts`, `daemon/guard.ts` | Built |
| The brief's `{{lessons}}` slot, filled per session | `fixtures/acme-api/.factory/prompts/stage.md`, `daemon/runner.ts` | Built |

What the scripts work added: where a script lives, how an agent finds and runs one, how a run is recorded and measured, how the learner judges scripts and pays for them, and the page.

## Decisions

1. **The learner proposes; the scripter writes.** The learner never writes a file. Its build or fix verdict is a spec, queued as a job for the scripter (see "The scripter"). The scripter writes only under the scripts folders, never commits, pushes or opens a PR, and its tokens are counted exactly. The maintainer no longer touches scripts, so a script's cost is no longer a guess from its busy session.
2. **Two levels, like skills and steps.** A script for one repo lives in `<repo>/.factory/scripts/`. A script that works in any repo lives in `~/.factory/scripts/`. With the same name in both, the repo's script wins for that repo's agents. A new script starts at repo level, and the learner moves it to `~/.factory/` only when the same run shows up in tickets from two or more repos.
3. **A budget of its own.** `budget.scripts` (default 5% of the day) pays for script work only: the scripter's runs. `budget.learning` stays for learner runs and benchmarks, and script work doesn't count in it. Both count toward the day's overall cap, once. Running a script costs no tokens.
4. **The learner is greedy and decides on its own.** Each run it ranks scripts by what they save per token they cost, then builds, keeps, fixes or archives them. It needs no approval for those calls. How freely it may build is `scripts.auto_create` (`off`, `read` by default, `all`), set from the Config page; a build the mode holds becomes an Overwatch question, the rest is queued for the scripter.
5. **When it can't decide, it asks the person through Overwatch.** For example when the numbers don't settle it, or when a step would go past the scripts budget. The question goes through `factory ask overwatch` to Waiting on you. The person decides there, or raises `budget.scripts`.
6. **The brief stays small.** The brief lists at most `scripts.brief_max` scripts (default 5), three lines each, about 200 tokens in all. A real memory layer for briefs is a later problem (see Later).
7. **Policy is config.** Every threshold here is a key with today's value as the default.

## The loop

```
 daemon tick                    learner run (budget.learning)          scripter (one claude -p, budget.scripts)
 ───────────                    ─────────────────────────────          ────────────────────────────────────────
 transcripts → tool_calls ──┐
                            ├─► digest: candidates + script stats ─►  verdicts:
 script runs → script_runs ─┘                                           build  ──► job (spec) ─────► writes the script,
                                                                         fix    ──► job ───────────►  checks it on the examples;
                                                                         keep   (nothing to do)        the daemon validates it
                                                                         archive──► the daemon moves it  and puts it on trial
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

- `replaces` is a run of calls joined by ` > `, in one of two forms that can mix in one header. The old form is the shape label `batchCandidates` uses (`shape()` in `daemon/toolcalls.ts`): `Bash: git status`, `Read`. The signature form is `<tool>: <normalized command>` from `daemon/candidates/normalize.ts`: `Bash: cd <path> && grep x`, `Read: <path>`. `callMatches` (`daemon/toolcalls.ts`) accepts both: an entry matches a call if the call's `shape()` equals it or its normalized form equals it. That is how a run made by hand is matched to the script that replaces it; old scripts match exactly as before. A command that itself contains ` > ` can't be written in a signature entry.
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
- `factory script trial <name> [--request <ask id>] [--approved]`, `live <name>`, `archive <name>`, `restore <name>`: the daemon's (after the scripter wrote a script; archive too) and the page's state changes. `trial` needs a script that validates, and refuses, without `--approved`, a script that `scripts.auto_create` keeps for the person (`off`: any; `read`: a `write` one; `all`: none). `live` records a promote "by the person".
- `factory script budget [--json]`: `budget.scripts` today as `{limit, spent, left, resets_at, by_script: [{name, input, output}]}`
- `factory learn budget [--json]`: `budget.learning` today (learner runs and benchmarks, no script work), with its split

The hard-stop hook sees only `factory script <name>`, not the commands inside it. So `factory validate` checks each `effects: read` script's text against the guard's rules (`daemon/guard.ts`: push to main, destructive commands, writes outside the worktree) and refuses one that matches. Like the guard itself, this catches the usual forms, not every possible one.

## Measuring

Per script, over a window (30 days on the page, the newest finished tickets in the digest):

- **runs**, **errors** (non-zero exit), **average output size**
- **calls saved**: runs × (calls in `replaces` − 1)
- **output saved**: the replaced calls' average output (from `tool_calls`) minus the script's average output. This can be negative, as with `lint-explain`.
- **misses**: sessions that made the `replaces` run by hand after the script reached trial. This is `callRuns`' window matching (shared with the pool's `window` strategy), limited to sessions that started after the script's trial start and whose brief listed it (`script_listings`).
- **adoption**: runs ÷ (runs + misses)
- **cost**: tokens the scripter spent on its jobs for the script, all time (see Budget)

## The learner

Digest additions (`learnerDigest`):
- `scripts`: each script's state, scope, the numbers above, and its cost so far
- `budget`: `budget.learning` today, what's spent, and by what (learner runs, benchmarks)
- `scripts_budget`: `budget.scripts` today, `{limit, spent, left, resets_at, by_script}`; the learner reads it for every script decision
- `candidates`, the pool (see "The candidate pool"), minus what a script already replaces.

`agents/learner.md` gets a "Scripts" section that replaces today's "A batch script" bullet. Each run, the learner gives every script and the top candidates one verdict:

| Verdict | When | What the daemon does |
|---|---|---|
| `build` | A candidate seen in enough tickets (`scripts.min_tickets`, default 2) whose calls don't depend on each other, worth more than its estimated cost | Queues the spec as a scripter job |
| `keep` | The script saves more than it costs and its adoption holds | Records it; ranks it in the brief |
| `fix` | Errors above `scripts.max_error_rate`, or output larger than the replaced calls | Queues a fix job for the scripter |
| `promote` | Trial done (`scripts.trial_tickets`) and adoption ≥ `scripts.min_adoption` | Marks it live |
| `archive` | Unused for `scripts.archive_unused_after` tickets, saving below zero, or a better script replaces it | Marks it archived and moves the file to `.archive/` itself |
| `ask` | The numbers don't settle it, or the next step would go past the budget | `factory ask overwatch` with the question and the evidence |

"Greedy" means that when the budget can't pay for everything, the learner spends it on the highest saving per token first, and builds nothing it can't finish within the budget. Every verdict goes in a new `script_decisions` table (`script, verdict, why, run, at, ask`), which the page shows as Decisions.

`keep`, `promote` and `archive` change only database state, so the daemon applies them directly. Writing a file (`build`, `fix`) is the scripter's job; the daemon moves an archived script's file itself (`archiveScript`). Nothing about scripts goes to the maintainer.

`parseVerdicts` reads the `SCRIPT:` blocks (`agents/learner.md` has the format) next to the free-form proposals, so a verdict is applied without reading prose; a block with a missing field or an unknown verdict is skipped. `promote` is refused, with the reason recorded, unless the trial is long enough and adoption high enough. A build or fix becomes a row in `script_jobs` (no maintainer request). A `write` build and a `build` or `fix` with no budget left go to Overwatch as a question instead.

## The scripter

A script is a function: `func(params) -> output`. It takes the parameters its header names, makes the calls an agent would have made by hand, and prints one short answer. A special agent writes them, `agents/scripter.md` (a global agent like the learner, `~/.factory/agents/scripter.md`, shipped default as fallback), so what a script costs to write is one agent's tokens, not a share of the maintainer's busy session.

**The contract.** A `build` verdict carries, besides `LEVEL`, `REPLACES`, `SAVING` and `EFFECTS`:

- `PARAMS:` each parameter as `name: meaning`, separated by `;` (or `none`). `ARGS` still reads as it.
- `OUTPUT:` the shape of the one short answer. `PRINTS` still reads as it.
- `EXAMPLES:` (optional) ticket ids. The daemon takes 2 or 3 real past invocations of the run from `tool_calls`: for each, the ticket and the original calls with their input previews (200 characters) and output sizes. The learner's tickets come first, then the newest tickets that made the run. A `fix` job carries the script's latest runs instead (args, exit, output size; failing ones first).

A block without `PARAMS` or `OUTPUT` is malformed and skipped. The script header gains two lines, `# params: <name>: <meaning>; …` and `# output: <the one short answer>`. `factory validate` accepts them; they are optional for scripts that exist and required for a script the scripter builds (the job fails without them).

```
SCRIPT: build ticket-context
WHY: gh issue > gh pr > git log in 5 tickets, 14 times; 3 calls become 1
LEVEL: repo
REPLACES: Bash: gh issue > Bash: gh pr > Bash: git log
PARAMS: ticket: the ticket number
OUTPUT: one line each: the issue title, its open PRs, the last 5 commits
SAVING: 2 calls per run, about 6 KB of output
EFFECTS: read
```

and the job's spec, as the scripter reads it:

```
Job #4: build the factory script "ticket-context".
Scope: repo. Write it at <repo>/.factory/scripts/ticket-context (the only folders you may write in: <repo>/.factory/scripts and ~/.factory/scripts).
Function: ticket-context(ticket) -> one line each: the issue title, its open PRs, the last 5 commits
Params: ticket: the ticket number
Replaces: Bash: gh issue > Bash: gh pr > Bash: git log
Example 1: ticket #112
  1. Bash: gh issue view 88 --json title,body -> 2048 bytes
  2. Bash: gh pr list --search 88 -> 1203 bytes
  3. Bash: git log -5 --oneline -> 311 bytes
```

**The queue.** Table `script_jobs` (`daemon/scriptjobs.ts`): `id, kind (build|fix), name, scope, spec (JSON), why, status (queued|running|done|failed|held), approval, ask, tokens_in, tokens_out, usd, runs, failures, created_at, started_at, done_at, result`; each run of a job is a row in `script_job_runs` (`at, model, tokens_in, tokens_out, usd, outcome, note`). One open job (queued, running or held) per script name: a second verdict for the same name returns that job. `approval` is `auto_create` (the mode allowed it) or `ask #N` (the person approved it through Overwatch); a yes from `factory learn decide` on a build approval queues the job with it.

**The run** (`daemon/scripter.ts`, from the tick like `runLearner`). At most `scripts.scripter.max_per_tick` jobs (default 1), oldest first; held ones are tried again. The model is `scripts.scripter.model` (default `sonnet`). One `claude -p` call per job, whose prompt is the agent file, the reply format, the job (path, contract, examples) and any notes asked of the scripter (`factory ask scripter`, closed once a run finishes). The agent writes the file at `<repo>/.factory/scripts/<name>` or `~/.factory/scripts/<name>`, runs it against each example, and answers `EXAMPLE <n>: PASS|FAIL <what>` for each and a `SUMMARY:` line. Then the daemon:

1. fails the job if the call failed, a hard stop was noted, or a file outside the scripts folders changed;
2. validates the script (the same checks as `factory validate`) and, for a build, requires `# params:` and `# output:`;
3. fails the job unless every example is `PASS` and every example was checked;
4. for a build, calls `trialScript` (the script goes on trial; the job's approval stands in for `--approved`); a fix leaves the script's state alone.

A failed job keeps the reason in `result`, which the learner's digest shows (`script_jobs`). The second failed job for the same script asks Overwatch once ("The scripter could not build the script ... twice"). A job held by `budget.scripts` stays in the queue with status `held` and the reason in `result`; it runs when the budget has room (the next day at the latest).

**Where it can write.** The session is Claude Code in `acceptEdits` with the same hard-stop guard hook as every factory agent (`daemon/guard.ts`, via `--settings`), with `outside-worktree` on and the two scripts folders as its only roots: `Edit`, `Write` and shell writes or redirects anywhere else (the temp folder aside) are stopped, and `git commit` and `git push` are denied. The guard is pattern-based, so it catches the usual ways, not every way; the daemon therefore also compares the repo's `git status` (with the files' sizes and mtimes) and the factory home's `config.yaml`, `agents/`, `skills/`, `examples/` and `memory/` (sizes and mtimes) before and after the call, and fails the job when anything outside the scripts folders changed.

**CLI.** `factory scripter jobs [--json]`, `factory scripter run [<job id>]` (now; `budget.scripts` still holds it), `factory scripter cancel <id>` (a queued or held job). `factory ask scripter "<text>"` leaves a note the next run reads.

## Budget

- `budget.scripts` is a separate budget, in the same format as `budget.learning`: a share of the day (`5%`, the default) or tokens (`500k`, or `500k/50k` for input and output). A share of no day cap is no cap.
- It pays for the scripter's runs, and only those. Each run is one `claude -p` call, so its tokens (and cost) are exact: they are written on the run's `script_job_runs` row and added to its job, failed runs too. The scripter's runs are not in `usage` (which holds ticket folders), so the day's total counts them once (`tokensToday`), and `budget.learning` doesn't count them. Trials cost nothing of their own. The scripter's spend also shows in the global agents' spend by day, as `scripter`.
- `budget.learning` goes back to learner runs, benchmarks and experiments. The learner's own run is held by it as before, whatever script work has spent.
- When script work has used `budget.scripts`, a `build` or `fix` goes to Overwatch as a question: "Archive a script or raise budget.scripts?". The learner keeps running; it can still keep, promote, archive and ask.
- `scriptsUsage` and `scriptsSplit` (`daemon/budget.ts`) give today's spend, in all and by script, from `script_job_runs`, for the page's meter, `factory script budget` and the digest's `scripts_budget`. Each script's `cost` in `scriptStats` is the tokens of its jobs (all time). A name at both levels shares one cost, since jobs are by name.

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
| `scripts.scripter.max_per_tick` | `1` | Scripter jobs run in one daemon tick |
| `scripts.scripter.model` | `sonnet` | The model of the scripter's `claude -p` call |
| `scripts.write_needs_approval` | | Deprecated: `false` means `all` when `auto_create` is unset; `auto_create` wins when both are set. `factory validate` says so. |

## The page

`mods/factory-scripts` (⌘8, under Metrics in the menu; the entry is in `lib/pages.js`, and `node scripts/gen.mjs` writes the layout and keys). It reads `scripts.json` from the factory's folder, as Metrics reads `metrics.json`. The daemon writes that file from `scriptsPage` (`daemon/scriptspage.ts`, also `factory script page --json`), checked against `validateScriptsPage` in `lib/scripts.js`. The view logic is in `lib/scripts.js` with `tests/scripts.test.mjs`, and the mod only lays it out. RECIPE.md describes the page.

- **Header strip:** scripts in use, calls saved (30 days), output kept out of context, change in tool calls per ticket, candidates waiting (repeated work no script does yet, not counting dismissed or dependent ones).
- **Scripts budget meter:** "Scripts budget · today X of Y", today's spend against `budget.scripts`, as one bar segmented by script (the top few by spend, then "other"), what's left, the reset time. The note under it: the scripts budget pays for the scripter writing and fixing scripts; the learner spends it greedily on the scripts that save the most per token, and asks through Overwatch when it runs out or can't decide.
- **Library:** live, on trial and archived scripts in a list, and one script's detail beside it:
  - **Overview:** what it replaces → the one call, 30-day runs and misses, adoption, its three brief lines, its history.
  - **Source**
  - **Runs**
  - Buttons: Make live, Archive, Restore, Ask maintainer to change (`e`), and Ask learner for a spec on a candidate. Each opens the `factory-ask` confirm dialog, and on confirm runs `factory ask <agent> "<request>" --why "..."`, which types the request into that agent's terminal. The page never edits a script.
- **Candidates:** the pool as function cards: intent, `name(params) → output`, the newest example's commands, tickets, runs, output kept out of context, found-by tags and state, with filter chips (Open, New, Asked, Building, Dismissed). Buttons: Ask learner for a spec, Dismiss and Restore (`factory script candidate dismiss|restore`), Open learner and Open maintainer. A candidate whose calls depend on each other is marked as one a script can't replace.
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
5. **Measuring.** **Built** (`scriptStats` in `daemon/scriptstats.ts`, `script_listings` written at session start and handoff, `callRuns` shared with the pool's `window`, `factory script stats`; cost stays null until slice 7).
   - `factory script stats`: calls saved, output saved, misses, adoption, cost.
   - Done when: the numbers on fixture transcripts match a hand count.
6. **The learner.** **Built** (`parseVerdicts` and `applyVerdict` in `daemon/learner.ts`: digest `scripts` and `budget`, verdicts to `script_decisions`, `promote`/`archive` change state, `build`/`fix` queue scripter jobs (slice 14), `archive` is applied by the daemon, `ask`, write builds and over-budget builds go to Overwatch; the `scripts.*` thresholds in config).
   - Digest `scripts` and `budget`.
   - The verdict format and parser.
   - Applying `keep`, `promote` and `archive`; filing `build` and `fix`; `ask` → Overwatch.
   - The learner.md section.
   - Done when: a fixture digest produces each verdict, and an over-budget build becomes an `ask`.
7. **Budget accounting.** **Built**, replaced in slice 14 (it estimated script cost from the maintainer's transcripts while a request was open; `daemon/scriptwork.ts` is gone, and the scripter's runs are exact). Slice 11 moved them out of `budget.learning` into their own `budget.scripts` (`scriptsUsage`, `scriptsSplit`, `scriptsHold`, `factory script budget [--json]`, the digest's `scripts_budget`).
   - Maintainer usage on script requests counted in `budget.scripts`, split by script.
   - Done when: a script request's tokens show in the scripts budget and the learner's `build` and `fix` check it, not the learning hold.
8. **The maintainer.** **Built**, then moved to the scripter in slice 14 (`trialScript`, `archiveScript`, `restoreScript` in `daemon/scripts.ts` stay; "Writing a script" left `agents/maintainer.md`). Done when: a dry run of a fixture spec ends with the script on trial.
9. **The page.** **Built** (`mods/factory-scripts`, view logic in `lib/scripts.js`, the Scripts entry in `lib/pages.js`, key ⌘8).
   - `mods/factory-scripts`, `lib/scripts.js` with tests, `pages.js` entry, sidebar item.
   - Done when: `herdr-app check factory-scripts` passes and the page matches the prototype on fixture data.
   - 9a **Built**: `scriptsPage` (`daemon/scriptspage.ts`) gives the page one data source, `factory script page --json` and `scripts.json` beside `metrics.json` (checked by `lib/scripts.js`), plus `factory script live <name>` for "Make live".
10. **Docs.** **Built**: `docs/plan.md` (Learning loop, Budgets, the Scripts page, the settings row), `RECIPE.md` for the page, `README.md`, and this file.

Slices 1 → 2 → 3 are the minimum that saves calls: scripts written by hand reach agents and get counted. Slices 4–8 close the loop. Slice 9 needs slice 5's stats and can start on fixtures after slice 2.

## The learner's memory file

The learner is a one-shot `claude -p` run, so it keeps what it must remember in a file: `<factory dir>/memory/learner.md` (next to `factory.db` and `scripts.json`). It is plain markdown, made with two headings on first write, and you can open and edit it. It is not the memory store (`factory memory search`, the `memories` table): that holds raw examples under lessons; this holds what you decided and what the learner wants its next run to know.

```
## Decisions
- 2026-12-06 · script ticket-context · approved build · "yes, read-only is fine" (ask #123)

## Notes
- 2026-12-06 · held back gh-pr-diff: re-check its adoption after 10 tickets
```

- **You answer** with `factory learn decide <ask id> yes|no ["<why>"]` (Overwatch runs it for you). It must be an open question from the learner to Overwatch. It closes the question, adds a Decisions line, and keeps the answer as data (`learner:decision:<subject>`), so nothing parses the markdown. A yes on a build approval queues the scripter job the learner would have queued (approval `ask #N`, so the daemon trials it with `--approved`). A no on a build is remembered: no new approval question for that script for `learn.memory_declined_days` (default 30). A yes or no on the budget question is only recorded; raising `budget.scripts` is your own config change. `factory asks done` on such a question still works, and prints a hint to use `decide`.
- **The learner reads it**: the run's prompt has a "Your memory (memory/learner.md)" section with the newest entries that fit `learn.memory_max_kb` (default 8), oldest dropped first. Its answer may carry up to 3 `REMEMBER: <line>` lines a run, appended under Notes.
- `factory learn memory [--json]` prints the file.

## Later

- **A memory layer for briefs.** The brief keeps growing: lessons, agent memory, the ticket digest, now scripts. `brief_max` holds this section for now. The longer-term fix is a layer the agent queries for what it needs instead of receiving everything up front.
- **Better candidate grouping.** Replaced by "The candidate pool": normalized commands, several strategies, and the learner choosing.
- **Cost by name.** A repo script and a global one with the same name share one cost, since jobs are by name.
- **Examples are trusted.** The daemon validates the file but trusts the scripter's PASS for each example; it doesn't re-run the original calls itself.
- **The Scripts page** doesn't show jobs yet; `factory scripter jobs` does. The page's Make live, Archive and Restore buttons still ask the maintainer to run `factory script live|archive|restore`.
- **Which builds ask.** `scripts.auto_create` decides: `off` asks for every build, `read` (default) for a `write` script, `all` for none. A held build becomes an Overwatch question and is not asked again while that question is open. The person's answer is kept: see "The learner's memory file".
- **The page in the app.** It was built and tested on fixture data, and not checked in the running Herdr app.
- **Sharing scripts.** `.factory/` is local and never pushed, so a teammate's factory can't reuse your scripts. An export, like blueprint steps, could come later.

## The candidate pool

**Slices 1 and 2 built; 3 to 5 planned.** It replaced `batchCandidates` (deleted). The sliding window stays as one strategy among several. `found_by` holds strategy names: `window`, `repeat`, `heavy`, `stage` and `learner`.

### Why the window isn't enough

`shape()` keeps a Bash call's first word, so `cd /a && grep x` and `cd /b && sed y` are both `Bash: cd`. The page then shows `Bash: cd > Bash: cd > Bash: cd` for 26 tickets, and nobody can tell what the run was. A window of 3–5 consecutive calls also assumes that a script's job is a short, unbroken run. A real job is often a stage of a ticket: a few calls with reasoning between them, or everything between the person's message and the agent's final reply.

### A candidate is a function

| Field | Meaning |
|---|---|
| `intent` | What the agent was doing, in a sentence ("read an issue with its comments and linked PRs") |
| `params` | What changed between occurrences: name, meaning, and an example value each (issue number, branch, path) |
| `output` | What the agent used from the result: the shape of the one short answer a script would print |
| `span` | `calls` (a few calls), `stage` (a whole stage of a ticket), or `turn` (the person's input to the agent's final reply) |
| `evidence` | The occurrences: ticket, session, first and last call, the params that occurrence used, output bytes |
| `estimate` | Calls and output kept out of context, with `high`, `medium` or `low` confidence |
| `found_by` | The strategies that proposed it (a merged candidate lists several) |
| `state` | `new`, `asked`, `building`, `dismissed`, or `replaced` (a script now covers it) |

A script's `replaces` header is this signature (intent, params, output), not a `>`-joined label string. The old label form still parses, and a script with one is matched as before.

### Strategies

A strategy reads recorded work and returns candidates. The pool merges candidates with the same intent or overlapping evidence, drops the ones a script already replaces, and the learner ranks the rest. Strategies are plain functions in `daemon/candidates/`, one file each, so a new one doesn't touch the others.

| Strategy | Finds | Reads |
|---|---|---|
| `window` | Runs of 3–5 calls that two or more tickets made, compared by **normalized command**: the tool, the whole command, with paths, ids, numbers, branch names and quoted strings replaced by `<path>`, `<n>`, `<ref>`, `<str>` | `tool_calls` |
| `repeat` | One call made across tickets, differing only in params; a one-call script | `tool_calls` |
| `heavy` | Calls with big outputs whose result the agent mostly didn't use, where a script could print only the answer | `tool_calls`, transcript |
| `stage` | A whole stage of a ticket, or input to reply, that tickets repeat in different words | transcript: prompt, reasoning, calls, reply |
| `learner` | Anything the learner sees in the digest and the examples; also merges and splits the pool's entries | digest |

`window` keeps its sliding window, now over normalized commands, so `cd /a && grep x` and `cd /b && grep x` match and `cd && grep` and `cd && sed` don't. Calls the agent made to read what an earlier call returned (a Read after a Grep) stay marked as dependent, as today.

### The learner picks

The learner is the only step that has to understand the work, so it decides:

- The digest's `batch_candidates` became `candidates` (top level): the pool, top `scripts.candidate_limit` by estimated saving, state `new`, `asked` or `building`, each with its fields and up to three evidence examples, full commands included. The digest refreshes the pool.
- Per candidate it answers `CANDIDATE: build|ask|skip|dismiss <id>` with `WHY:` (and a build's `NAME`, `LEVEL`, `PARAMS`, `OUTPUT`, `SAVING`, `EFFECTS`, `EXAMPLES`). `build` and `ask` take the script path and set the candidate `building` or `asked` (its `request` is the Overwatch ask); `dismiss` sets `dismissed`, stays across refreshes, and is remembered like a declined build (`learner:decision:candidate:<id>`). The person declining a candidate's build approval dismisses it too.
- It may add candidates with `NEW-CANDIDATE: <intent>`, `PARAMS`, `OUTPUT` and `EXAMPLES:` (tickets), stored `found_by: ["learner"]`, span `stage`, and kept by refreshes. Merging or splitting pool entries is not built.
- The learner only proposes; the daemon files the jobs, checks `scripts.min_tickets`, and applies the budget, as for any verdict.

### What needs checking first

- `tool_calls` has the tool, a 1000-character flattened input preview, sizes and error. It has **no** user prompts, assistant text, reasoning, or whole inputs. `parseToolCalls` reads the transcript JSONL but skips those lines. `stage` and `heavy` need either a new table (`turns`: ticket, session, prompt, reply, call range) filled by the same scan, or a re-read of the transcript files when a strategy runs. Check which transcripts are kept and for how long before choosing.
- The preview was 300 characters and cut long commands; it is 1000 now (`PREVIEW` in `daemon/toolcalls.ts`), applying to calls recorded from then on. Older rows stay cut.
- How much of a transcript the learner may see is a token cost against `budget.learning`. Give `stage` summaries, not raw text.

### Storage

A `script_candidates` table: id, `intent`, `params` (JSON), `output`, `span`, `evidence` (JSON), `estimate` (JSON), `found_by`, `state`, `request` (the ask id), `first_seen_at`, `updated_at`. The pool is refreshed each learner run and on demand. The page and "Ask learner for a spec" read the table. A candidate with no new evidence for `scripts.candidate_days` (default 30) is dropped.

### The page

A card shows the intent as its title, the params and the output in the function form (`ticket-context(issue, repo) → one short summary`), the tickets and runs, the output kept out of context, the strategies that found it, and a "show an example" row with the actual commands. The raw label line moves into that example. State and buttons stay as they are, with "Dismiss" added. Prototype it with the shipped sidebar first.

### Config

`scripts.candidate_strategies` (default: all built ones, so a strategy can be turned off), `scripts.candidate_days`, `scripts.candidate_limit` (default 12, shown) and `scripts.min_tickets` (already there). Changes go in `.factory/config.json`; none is hard-coded in the daemon.

### Slices

One feature per sub-agent. Each ends with its tests and `scripts/check.sh` passing.

1. **The pool and `window`.** **Built.** The `script_candidates` table, the candidate type, the strategy interface, `normalize()` for commands, and `window` and `repeat` on it. Done when: two `cd`/`grep` runs with different paths are one candidate, and `cd && grep` and `cd && sed` are two.
2. **The learner reads the pool.** **Built.** The digest's `candidates`, the `skip`/`dismiss` verdicts, learner-added candidates, and the `agents/learner.md` text. The digest, CLI and page stop calling `batchCandidates`, and it is deleted. Done when: a fixture digest gets a candidate with intent, params and examples, and a `dismiss` sticks.
3. **The page.** **Built.** The prototype (`docs/prototypes/scripts-candidates/`), then the function-form cards, example row, found-by tags, filter chips and Dismiss/Restore in `mods/factory-scripts` and `lib/scripts.js` (`candidateRows`, `candidateChips`); `factory script candidate dismiss <id> [why]` and `restore <id>` in `daemon/cli.ts`.
4. **Transcript strategies.** *Built.* No `turns` table: a strategy that needs turns re-reads the ticket's transcripts when it runs (`ticketTurns` in `daemon/turns.ts`, folders from `ticketDirs` in `daemon/usage.ts`), so prompt and reply text never reach `factory.db` or evidence; a missing transcript just drops that example. `parseTurns` is in `daemon/turns.ts`; `heavy` in `daemon/candidates/heavy.ts` (output over `scripts.heavy_kb`, default 20, that later text and calls of the turn barely repeat, in 2+ tickets) and `stage` in `daemon/candidates/stage.ts` (turns of one stage in 2+ tickets whose normalized calls share an in-order run of 80%+; evidence keeps `prompt`, `first_call`, `last_call`). Both are in `candidate_strategies`; in a merge, a wider span wins a tie. The digest's 1000-character preview of a candidate belongs to slice 2. Done when: a fixture transcript with a stage repeated in two tickets in different words becomes one candidate.
5. **Matching on signatures.** **Built** (`callMatches` in `daemon/toolcalls.ts`, used by `windows`, so `scriptStats`, `buildExamples` and `nudge.ts` all match this way). Misses, output saved and `buildExamples` match a hand-made run by the candidate's evidence and normalized commands instead of `shape` labels, and `nudge.ts` matches the same way. Done when: the numbers on fixture transcripts match a hand count, with old-style `replaces` scripts unchanged.

Slices 1 → 2 → 3 fix what you see on the page. Slice 4 needs the storage decision. Slice 5 can wait until a script built from a pool candidate is in trial.

## Not in scope

- Scripts for global agents (Overwatch, the maintainer, the babysitter, the scripter). Their sessions work differently; add them once worker agents show the loop pays.
- Codex or other harnesses (Claude only for now).
- Scripts that call an LLM. A script is plain shell and costs no tokens to run.
