# Setting up the factory on a new Mac

This guide installs the factory on a Mac that has never run it and points it at one repo. It takes about 20 minutes. The factory runs only on macOS: its daemon is a launchd login item.

## 1. Install the tools

| Tool | Why | Install |
| --- | --- | --- |
| Xcode command-line tools | `git`, and `clang` for the sleep/wake helper | `xcode-select --install` |
| Homebrew | installs `gh` | see brew.sh |
| Bun 1.3+ | runs the daemon and the CLI | `curl -fsSL https://bun.sh/install \| bash` |
| Node 22+ | `scripts/gen.mjs`, `scripts/sync.sh` and the tests | nvm or `brew install node` |
| GitHub CLI, logged in | tickets, PRs and merges | `brew install gh && gh auth login` |
| Claude Code, logged in | every agent runs `claude` | `npm install -g @anthropic-ai/claude-code`, then run `claude` once and sign in |
| Herdr app (`herdr-app`) and herdr-core (`hc`) | the window, and the agents' terminals | from herdr.dev |

Check them:

```sh
bun --version && node --version && gh auth status && claude --version && hc --version && herdr-app --version
```

## 2. Get the factory

```sh
git clone https://github.com/nayanraj210401/overkill-factory-herdr ~/overkill-factory-herdr
cd ~/overkill-factory-herdr
git checkout develop
scripts/check.sh   # unit tests, generated files, and herdr-app check on every mod
scripts/sync.sh    # installs the layout, mods, theme and keys into ~/.config/herdr-app
```

On a new machine `~/.config/herdr-app/keys.json` doesn't exist yet, so `sync.sh` writes the factory keys into it. On a machine that already has one, run `scripts/sync.sh --keys` to merge them (it keeps a backup).

Nothing in the repo puts `factory` on your PATH. Make a small wrapper:

```sh
mkdir -p ~/.local/bin
printf '#!/bin/sh\nexec "%s" "%s/daemon/cli.ts" "$@"\n' "$(command -v bun)" "$HOME/overkill-factory-herdr" > ~/.local/bin/factory
chmod +x ~/.local/bin/factory
factory help       # ~/.local/bin must be on PATH
```

## 3. Point it at a repo

Run these in the repo you want the factory to work on:

```sh
cd ~/code/<repo>
factory init            # the factory is named after this folder; the repo slug comes from origin
factory setup           # the checklist: what is missing, and the fix for each
factory setup trust     # Claude Code trusts the factory's folders, so agents don't stop to ask
factory setup write --budget 2M/100k --budget-day 10M/1M --merge human --max-running 1
factory validate
factory service install # if launchctl fails with error 5, run it again
factory setup           # run it until every line shows ✓
```

- `setup write` writes `.factory/` into this checkout and never commits it. `.factory/` stays on your machine: `factory init` adds `/.factory/` to the repo's `.git/info/exclude` (shared by every worktree), and the factory never writes a `.gitignore` or opens a PR that touches `.factory/`. Running `setup write` again adds only files that are missing; it keeps yours.
- If the repo already tracks `.factory/` in git, `factory validate` and Home say so. The factory doesn't commit the removal for you. Run `git rm -r --cached .factory && git commit` yourself when you are ready. Until then the factory marks those files skip-worktree in your checkout, so your local edits never get staged.
- `--budget` is per ticket and `--budget-day` is for the whole day, as input/output tokens. Start low until you know what a ticket costs.
- `--queue <owner>/<project number>` connects a GitHub Project's Ready column. Leave it out to make tickets by hand with `n`.
- If `setup write` finds no test command, add one to `.factory/factory.yaml`, for example `quality_floor: [bun test]`. The tests check and its ready rule need it.
- The first `factory init` or `factory setup` writes the factory agents to `~/.factory/agents/`, the example agents to `~/.factory/examples/agents/`, the example steps to `~/.factory/examples/steps/` and the factory skills to `~/.factory/skills/`. It never overwrites a file (or a skill folder) that is already there, and adds examples and skills a newer factory ships. Put your own skills in `~/.factory/skills/<name>/SKILL.md`; an agent gets one only when its `skills:` lists it (see `examples/skills/README.md`).
- `setup write` copies into the repo's `.factory/agents/` only the agents its blueprints and grooming name, each from your own example in `~/.factory/examples/agents/` if you wrote one, else the shipped one. The examples themselves never run.
- `setup write` also copies into `.factory/steps/` the shared steps its blueprints name (`step: write-spec`), the same way: your example in `~/.factory/examples/steps/` first, else the shipped one. A step your `~/.factory/steps/` already has is not copied: every repo's blueprints use that one. A repo's own `.factory/steps/<name>.yaml` wins over the account's.

## 4. Open it

1. Start Herdr and open a space on the repo's folder. The folder name is how the window finds the factory.
2. Press ⌘⇧F to switch to factory mode. ⌘⇧F again goes back to Herdr.
3. Open Settings (⌘9, Global scope). The daemon dot is green when the service runs.
4. Press `n` and give a small goal, or an issue number, for a first ticket.

## What runs without you

- **Repo health:** once a day the daemon runs the repo's `quality_floor` on the default branch, in a throwaway worktree, with no agent and no tokens. The first run is a day after setup; `factory health` runs it now. A failure files one queued `bugfix` ticket that waits for you to start it. The next pass closes it if nobody started it. The last result shows on Home. A fresh worktree has no installed dependencies, so if the suite needs them, add `.factory/triggers/health.yaml` with `on: schedule`, `every: 1d`, `run: health`, `blueprint: bugfix` and `setup: [npm ci]` (or your install command).
- **Lesson upkeep:** every day near-duplicate lessons are merged and unused ones are retired. `factory learn restore <id>` undoes either.
- **The maintenance agent is off.** When it is on, it makes one small drift fix a day (a patch bump, lint drift, dead config) as a normal PR. To turn it on, ask Overwatch ("turn on the maintenance agent"), or set `enabled: true` in `.factory/triggers/maintenance.yaml`. Its merge gate stays `human` until you change it.

## Ticket leads

A lead is a model session that unsticks a ticket whose agent has gone idle. It is off until you turn it on, in the lead repo's `.factory/factory.yaml`:

```yaml
ticket_lead:
  enabled: on        # on | off (default off)
  idle_minutes: 10   # silence before an agent counts as idle (default 10)
  escalate: [medium-risk, high-risk]   # risks the lead hands to you instead of fixing (default these two)
  lead_cap: 10%      # the lead's share of budget.per_ticket (default 10%)
```

Or flip `enabled` from the Settings page (⌘9, Global scope, **Ticket leads**), or run `factory config set ticket_lead.enabled on|off`. It edits that one line in place and keeps your comments. `factory config get ticket_lead` shows the effective values. The other three keys are edited in Settings, repo scope (Files tab, ⌘O) or by hand; `factory validate` checks all four.

## When the PR can't be opened

At the `pr` stage the daemon opens the PR once the writer is done. If `gh` refuses, the ticket shows the failure and the daemon tries again every `ticket_lead.idle_minutes`. After `recovery.max_attempts` failures (default 2) the ticket parks under "Waiting on you" with gh's own text. A branch with no commits ("No commits between ...") parks at once with "No changes to open a PR for". `factory talk <id>` picks it up from there.

## Database

The factory's store is one SQLite file per factory, `~/.factory/<factory>/factory.db` (WAL mode, a 30 s busy timeout, and the write lock taken up front so concurrent writers queue instead of failing with "database is locked"). There is no PostgreSQL backend and no setting for one. Postgres is only a possible later step for a shared team server (docs/plan.md, Dependencies).

## On a managed machine

- **Device management.** A managed Mac may block LaunchAgents, ad-hoc `codesign` or `clang`. If `factory service install` fails, `factory run --all` runs the daemon in a terminal instead. Without the sleep helper, only `cloud.on_sleep` stops working.
- **Whose accounts.** Agents push branches and open PRs as the account `gh` is logged in to, and spend the plan `claude` is logged in to. Check both are allowed for the repos you point it at, and keep `--merge human`.
- **PATH is fixed at install.** The service keeps the PATH from when you ran `factory service install`. After installing a new tool, run it again.
- **Nothing carries over.** `~/.factory` (the database, logs and agents) is per machine, so a new Mac starts with an empty history.

## Updating

```sh
cd ~/overkill-factory-herdr
git pull --ff-only
cp ~/.factory/<factory>/factory.db ~/.factory/<factory>/factory.db.bak-$(date +%s)
scripts/check.sh && scripts/sync.sh   # sync.sh restarts the service
```

## If something is wrong

- `factory setup` lists every missing step with its fix.
- `factory service status` shows whether the daemon runs. Its logs are in `~/.factory/logs/`, and `daemon.err.log` should be quiet.
- `factory validate` checks `.factory/`, `~/.factory/config.yaml`, the factory agents, the example agents and the factory skills.
- `factory claude` shows which `claude` the agents run.
