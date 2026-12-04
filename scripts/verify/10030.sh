#!/bin/sh
# Ticket 10030: parallel `factory new` calls must not fail with "database is locked".
# Throwaway factory under a temp FACTORY_HOME/HOME (never ~/.factory); exits non-zero on any failure.
set -u
cd "$(dirname "$0")/../.."
ROOT=$(pwd)
N=${N:-12}
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
export HOME="$T/home" FACTORY_HOME="$T/home/.factory" FACTORY_NAME=fx FACTORY_TEST_SANDBOX=1
mkdir -p "$HOME" "$T/repo"
cp -R fixtures/acme-api/. "$T/repo/" 2>/dev/null
git -C "$T/repo" init -q 2>/dev/null
F="bun $ROOT/daemon/cli.ts"
(cd "$T/repo" && $F init --repo acme/api --path "$T/repo" >/dev/null) || { echo "init failed"; exit 2; }
i=0
while [ $i -lt "$N" ]; do
  (cd "$T/repo" && $F new "parallel ticket $i" >"$T/out.$i" 2>&1; echo $? >"$T/rc.$i") &
  i=$((i+1))
done
wait
fail=0
i=0
while [ $i -lt "$N" ]; do
  if [ "$(cat "$T/rc.$i")" != 0 ]; then fail=$((fail+1)); echo "call $i: $(tail -1 "$T/out.$i")"; fi
  i=$((i+1))
done
echo "$N parallel 'factory new': $fail failed"
got=$(bun -e "const {Database}=require(\"bun:sqlite\");console.log(new Database(process.argv[1]).query(\"SELECT count(*) n FROM tickets\").get().n)" "$FACTORY_HOME/fx/factory.db")
echo "tickets in the db: $got"
[ "$fail" = 0 ] && [ "$got" = "$N" ]
