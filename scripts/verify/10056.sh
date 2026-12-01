#!/bin/sh
# Ticket 10056: three groomed tickets name a blueprint the repo lacks. Run the daemon for 30s
# (tick every 2s) on a throwaway factory: every log line must start with an ISO date-time, and no
# ticket may log "didn't start" more than once. Never touches ~/.factory; non-zero on failure.
set -u
cd "$(dirname "$0")/../.."
ROOT=$(pwd)
SECS=${SECS:-30}
T=$(mktemp -d)
trap 'kill $D 2>/dev/null; rm -rf "$T"' EXIT
export HOME="$T/home" FACTORY_HOME="$T/home/.factory" FACTORY_NAME=fx FACTORY_TEST_SANDBOX=1
mkdir -p "$HOME" "$T/repo"
cp -R fixtures/acme-api/. "$T/repo/" 2>/dev/null
git -C "$T/repo" init -q 2>/dev/null
F="bun $ROOT/daemon/cli.ts"
(cd "$T/repo" && $F init --repo acme/api --path "$T/repo" >/dev/null) || { echo "init failed"; exit 2; }
for i in 1 2 3; do (cd "$T/repo" && $F new "ghost $i" >/dev/null) || { echo "new failed"; exit 2; }; done
bun -e '
const {Database}=require("bun:sqlite");
const d=new Database(process.argv[1]);
d.query("UPDATE tickets SET blueprint=?, state=?, groomed_at=?").run("ghost","queued",new Date().toISOString());' "$FACTORY_HOME/fx/factory.db" || { echo "fixture setup failed"; exit 2; }
mkdir -p "$FACTORY_HOME/logs"
(cd "$T/repo" && $F run --all --interval 2 >"$FACTORY_HOME/logs/daemon.log" 2>&1) &
D=$!
sleep "$SECS"
kill $D 2>/dev/null
L="$FACTORY_HOME/logs/daemon.log"
total=$(wc -l <"$L" | tr -d ' ')
bare=$(grep -vcE '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z ' "$L")
worst=$(grep "didn't start" "$L" | sed 's/.*\(#[0-9]*\) didn.t start.*/\1/' | sort | uniq -c | sort -rn | head -1 | awk '{print $1+0}')
parked=$(bun -e 'const {Database}=require("bun:sqlite");console.log(new Database(process.argv[1]).query("SELECT count(*) n FROM tickets WHERE state=?").get("parked").n)' "$FACTORY_HOME/fx/factory.db")
echo "log lines: $total; without a timestamp: $bare; most 'didn't start' for one ticket: ${worst:-0}; parked tickets: $parked"
head -5 "$L"
[ "$total" -gt 0 ] && [ "$bare" = 0 ] && [ "${worst:-0}" -le 1 ] && [ "$parked" = 3 ]
