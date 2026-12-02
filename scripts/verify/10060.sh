#!/bin/sh
# Ticket 10060: the answer dialog must send the typed text. Parks a fixture ticket, builds the args
# the way mods/factory-ask does (lib/actions.js askArgs), runs `factory answer` with them, and
# asserts the ticket left "parked". Throwaway factory under a temp HOME; non-zero on failure.
set -u
cd "$(dirname "$0")/../.."
ROOT=$(pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
export HOME="$T/home" FACTORY_HOME="$T/home/.factory" FACTORY_NAME=fx FACTORY_TEST_SANDBOX=1
mkdir -p "$HOME" "$T/repo"
cp -R fixtures/acme-api/. "$T/repo/" 2>/dev/null
git -C "$T/repo" init -q 2>/dev/null
F="bun $ROOT/daemon/cli.ts"
(cd "$T/repo" && $F init --repo acme/api --path "$T/repo" >/dev/null && $F new "fixture" >/dev/null) || { echo "setup failed"; exit 2; }
DB="$FACTORY_HOME/fx/factory.db"
bun -e '
const {Database}=require("bun:sqlite"); const d=new Database(process.argv[1]);
d.query("UPDATE tickets SET state=?, stage=?, blueprint=?, needs_kind=?, needs_text=? WHERE id=10000").run("parked","implement","feature","hard-stop","Stopped.");
d.query("INSERT INTO stages (ticket, name, started_at) VALUES (10000,?,?)").run("implement",new Date().toISOString());
d.query("INSERT OR REPLACE INTO ticket_repos (ticket, repo, lead, worktree, branch) VALUES (10000,?,1,?,?)").run("acme/api",process.argv[2],"main");
' "$DB" "$T/repo" || { echo "fixture setup failed"; exit 2; }
ARGS=$(node --input-type=module -e '
import { answerResumeAsk, askArgs } from "'$ROOT'/lib/actions.js";
const a = answerResumeAsk({ id: 10000, state: "parked" }, "use the cache");
console.log(askArgs(a.args, [{ key: "input" }], { input: "use the cache" }, true).join("\n"));') || exit 2
OUT=$(cd "$T/repo" && printf '%s\n' "$ARGS" | { set --; while IFS= read -r l; do set -- "$@" "$l"; done; $F "$@"; } 2>&1); rc=$?
STATE=$(bun -e 'const {Database}=require("bun:sqlite");console.log(new Database(process.argv[1]).query("SELECT state FROM tickets WHERE id=10000").get().state)' "$DB")
echo "factory answer rc=$rc state=$STATE: $OUT"
# rc may be non-zero: the sandbox stubs the terminal launch after the ticket resumed.
[ "$STATE" != parked ] && ! echo "$OUT" | grep -q "type an answer"
