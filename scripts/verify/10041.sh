#!/bin/sh
# Ticket 10041: a slow quality floor must not hold the database write lock. A fixture ticket's
# stage-done runs `sleep 40` as its quality floor; meanwhile 12 `factory new` and a stage-done on
# another ticket must each succeed within 5s. Throwaway factory under a temp HOME; non-zero on failure.
set -u
cd "$(dirname "$0")/../.."
ROOT=$(pwd)
N=${N:-12}
LIMIT=${LIMIT:-5}
T=$(mktemp -d)
trap 'kill $SLOW 2>/dev/null; rm -rf "$T"' EXIT
export HOME="$T/home" FACTORY_HOME="$T/home/.factory" FACTORY_NAME=fx FACTORY_TEST_SANDBOX=1
mkdir -p "$HOME" "$T/repo"
cp -R fixtures/acme-api/. "$T/repo/" 2>/dev/null
sed -i.bak 's/^quality_floor:.*/quality_floor: [sleep 40]/' "$T/repo/.factory/factory.yaml"
git -C "$T/repo" init -q 2>/dev/null
F="bun $ROOT/daemon/cli.ts"
(cd "$T/repo" && $F init --repo acme/api --path "$T/repo" >/dev/null) || { echo "init failed"; exit 2; }
for i in 1 2; do (cd "$T/repo" && $F new "fixture $i" >/dev/null) || { echo "new failed"; exit 2; }; done
DB="$FACTORY_HOME/fx/factory.db"
# #10000 runs at implement (its stage-done runs the quality floor); #10001 runs at merge (its stage-done ends it).
bun -e '
const {Database}=require("bun:sqlite");
const d=new Database(process.argv[1]);
const repo=process.argv[2];
for (const [id,stage] of [[10000,"implement"],[10001,"merge"]]) {
  d.query("UPDATE tickets SET state=?, stage=?, blueprint=? WHERE id=?").run("running",stage,"feature",id);
  d.query("INSERT OR REPLACE INTO ticket_repos (ticket, repo, lead, worktree, branch) VALUES (?, ?, 1, ?, ?)").run(id,"acme/api",repo,"main");
  d.query("INSERT INTO stages (ticket, name, started_at) VALUES (?, ?, ?)").run(id,stage,new Date().toISOString());
}' "$DB" "$T/repo" || { echo "fixture setup failed"; exit 2; }
(cd "$T/repo" && $F stage-done 10000 >"$T/slow.out" 2>&1) &
SLOW=$!
sleep 3 # the slow stage-done is now inside its quality floor
fail=0
timed() { # name, command...
  n=$1; shift; s=$(date +%s)
  (cd "$T/repo" && "$@" >"$T/o" 2>&1); rc=$?
  e=$(( $(date +%s) - s ))
  if [ $rc != 0 ] || [ $e -gt "$LIMIT" ]; then fail=$((fail+1)); echo "$n: rc=$rc ${e}s: $(tail -1 "$T/o")"; fi
}
i=0
while [ $i -lt "$N" ]; do timed "new $i" $F new "while slow $i"; i=$((i+1)); done
timed "stage-done 10001" $F stage-done 10001
kill -0 $SLOW 2>/dev/null || { echo "the slow stage-done ended before the others ran: $(cat "$T/slow.out")"; fail=$((fail+1)); }
echo "$N factory new + 1 stage-done during a 40s quality floor: $fail failed"
[ "$fail" = 0 ]
