#!/bin/sh
# Ticket 10075: a stage that ends with no output file is retried once then continues (never parks),
# the failure is filed once with a count, and status.json carries factory_health. Throwaway factory.
set -u
cd "$(dirname "$0")/../.."
ROOT=$(pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
export HOME="$T/home" FACTORY_HOME="$T/home/.factory" FACTORY_NAME=fx FACTORY_TEST_SANDBOX=1
mkdir -p "$HOME" "$T/repo"; cp -R fixtures/acme-api/. "$T/repo/"; git -C "$T/repo" init -q 2>/dev/null
F="bun $ROOT/daemon/cli.ts"; fail=0
(cd "$T/repo" && $F init --repo acme/api --path "$T/repo" >/dev/null) || { echo "init failed"; exit 2; }
(cd "$T/repo" && $F new "fixture" >/dev/null) || exit 2
DB="$FACTORY_HOME/fx/factory.db"
bun -e '
const {Database}=require("bun:sqlite"); const d=new Database(process.argv[1]); const id=10000;
d.query("UPDATE tickets SET state=?, stage=?, blueprint=? WHERE id=?").run("running","spec","feature",id);
d.query("INSERT OR REPLACE INTO ticket_repos (ticket, repo, lead, worktree, branch) VALUES (?, ?, 1, ?, ?)").run(id,"acme/api",process.argv[2],"main");
d.query("INSERT INTO stages (ticket, name, started_at) VALUES (?, ?, ?)").run(id,"spec",new Date().toISOString());' "$DB" "$T/repo" || exit 2
q() { bun -e 'const {Database}=require("bun:sqlite");console.log(JSON.stringify(new Database(process.argv[1]).query(process.argv[2]).all()))' "$DB" "$1"; }
# 1st stage-done with no INTENT.md: a retry, the ticket stays in spec and isn't parked.
(cd "$T/repo" && $F stage-done 10000 >/dev/null 2>&1)
[ "$(q "SELECT state||'/'||stage AS s FROM tickets WHERE id=10000")" = '[{"s":"running/spec"}]' ] || { echo "1st: not retried in spec"; fail=1; }
# 2nd: still none: placeholder, the ticket moves on.
(cd "$T/repo" && $F stage-done 10000 >/dev/null 2>&1)
grep -q DEGRADED "$FACTORY_HOME/fx/tickets/10000/INTENT.md" 2>/dev/null || { echo "no DEGRADED placeholder"; fail=1; }
q "SELECT stage, state FROM tickets WHERE id=10000" | grep -q '"stage":"spec"' && { echo "2nd: still at spec"; fail=1; }
[ "$(q "SELECT count FROM factory_problems WHERE kind='no-output'")" = '[{"count":2}]' ] || { echo "problem not counted twice: $(q "SELECT * FROM factory_problems")"; fail=1; }
[ "$(q "SELECT COUNT(*) AS n FROM asks")" = '[{"n":2}]' ] || { echo "asks: $(q "SELECT * FROM asks")"; fail=1; }
(cd "$T/repo" && $F status >/dev/null 2>&1); grep -q '"factory_health"' "$FACTORY_HOME/fx/status.json" && grep -q '"no-output"' "$FACTORY_HOME/fx/status.json" || { echo "status.json has no factory_health"; fail=1; }
echo "no-output retry-then-continue: fail=$fail"
[ "$fail" = 0 ]
