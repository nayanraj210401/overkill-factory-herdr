#!/bin/sh
# Ticket 10074: the person overrides the factory. A fixture ticket at implement is skipped to the next
# stage, forced into another, and moved to a new blueprint mid-ticket (worktree kept); a grooming ticket's
# questions are answered "judgment". Throwaway factory under a temp HOME; non-zero on failure.
set -u
cd "$(dirname "$0")/../.."
ROOT=$(pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
export HOME="$T/home" FACTORY_HOME="$T/home/.factory" FACTORY_NAME=fx FACTORY_TEST_SANDBOX=1
mkdir -p "$HOME" "$T/repo"
cp -R fixtures/acme-api/. "$T/repo/" 2>/dev/null
git -C "$T/repo" init -q 2>/dev/null
F="bun $ROOT/daemon/cli.ts"
(cd "$T/repo" && $F init --repo acme/api --path "$T/repo" >/dev/null) || { echo "init failed"; exit 2; }
for i in 1 2; do (cd "$T/repo" && $F new "fixture $i" >/dev/null) || { echo "new failed"; exit 2; }; done
DB="$FACTORY_HOME/fx/factory.db"
sql() { bun -e 'const {Database}=require("bun:sqlite");const d=new Database(process.argv[1]);const r=d.query(process.argv[2]).all();for(const x of r)console.log(Object.values(x).join("|"))' "$DB" "$1"; }
bun -e '
const {Database}=require("bun:sqlite");
const d=new Database(process.argv[1]);const now=new Date().toISOString();
d.query("UPDATE tickets SET state=?, stage=?, blueprint=? WHERE id=10000").run("running","implement","chore");
d.query("INSERT OR REPLACE INTO ticket_repos (ticket, repo, lead, worktree, branch) VALUES (10000, ?, 1, ?, ?)").run("acme/api",process.argv[2],"main");
d.query("INSERT INTO stages (ticket, name, started_at) VALUES (10000, ?, ?)").run("implement",now);
d.query("UPDATE tickets SET state=?, needs_kind=?, needs_text=? WHERE id=10001").run("grooming","question","1 question open");' "$DB" "$T/repo" || { echo "fixture setup failed"; exit 2; }
fail=0
check() { # what, expected, actual
  if [ "$2" != "$3" ]; then echo "FAIL $1: expected '$2', got '$3'"; fail=$((fail+1)); else echo "ok   $1: $3"; fi
}
cd "$T/repo"
$F skip 10000 || fail=$((fail+1))
check "skip goes to the next stage" verify "$(sql "SELECT stage FROM tickets WHERE id=10000")"
$F force 10000 merge "ship it" || fail=$((fail+1))
check "force goes to any stage" merge "$(sql "SELECT stage FROM tickets WHERE id=10000")"
check "both are logged as yours" 2 "$(sql "SELECT COUNT(*) FROM decisions WHERE ticket=10000 AND who='you' AND (what LIKE 'skipped%' OR what LIKE 'forced%')")"
grep -rl "Mention it in PR.md" "$FACTORY_HOME" "$T/repo" >/dev/null 2>&1 || { echo "FAIL GATES.md has no override note"; fail=$((fail+1)); }
$F pick 10000 bugfix; true # the sandbox stubs `hc`, so starting the new blueprint's agent errors after the move is recorded
check "pick works mid-ticket" bugfix "$(sql "SELECT blueprint FROM tickets WHERE id=10000")"
check "it resumes at the new start, worktree kept" "implement|$T/repo" "$(sql "SELECT t.stage, r.worktree FROM tickets t JOIN ticket_repos r ON r.ticket=t.id WHERE t.id=10000")"
$F force 10000 nonsense >/dev/null 2>&1 && { echo "FAIL force accepted an unknown stage"; fail=$((fail+1)); }
$F question 10001 product "which way?"; $F answer 10001 judgment
check "judgment answers the open question" "1" "$(sql "SELECT COUNT(*) FROM questions WHERE ticket=10001 AND answer LIKE 'Use your judgment%'")"
echo "$fail failed"
[ "$fail" = 0 ]
