#!/bin/sh
# Ticket 10038: factory new --from, driven through the real CLI against a throwaway home and repo
# (never ~/.factory): parallel spawns get distinct ids and links, spawn: deny and max_spawned refuse.
set -e
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
export FACTORY_HOME="$T/home" FACTORY_NAME=v FACTORY_TEST_SANDBOX=1; unset FACTORY_TICKET FACTORY_REPO
REPO="$T/repo"; mkdir -p "$REPO" "$FACTORY_HOME"
git -C "$REPO" init -q -b main; git -C "$REPO" config user.email t@t; git -C "$REPO" config user.name t
cp -R "$ROOT/fixtures/acme-api/.factory" "$REPO/.factory"
printf 'name: v\nmax_spawned: 6\nquality_floor: ["true"]\n' > "$REPO/.factory/factory.yaml"
# feature's stages: whichever the ticket sits at is checked; `verify` denied, the rest allowed.
sed -i.bak 's/^  verify:    { /  verify:    { spawn: deny, /' "$REPO/.factory/blueprints/feature.yaml"; rm -f "$REPO/.factory/blueprints/feature.yaml.bak"
echo a > "$REPO/a"; git -C "$REPO" add -A; git -C "$REPO" commit -qm init
F="bun $ROOT/daemon/cli.ts"
cd "$REPO"
$F init --name v --path "$REPO" >/dev/null
$F new "Parent goal" --blueprint feature >/dev/null
PARENT=10000
DB="$FACTORY_HOME/v/factory.db"
sql() { bun -e "const {Database}=require('bun:sqlite');const d=new Database('$DB');const r=d.query(process.argv[1]).all();console.log(r.map(x=>Object.values(x).join('|')).join('\n'))" "$1"; }
sql "UPDATE tickets SET state='running', stage='implement' WHERE id=$PARENT" >/dev/null

# 1. six concurrent spawns: all succeed, six distinct ids, all linked to the parent and its stage
for i in 1 2 3 4 5 6; do $F new "Follow-up $i" --from $PARENT --reason "found $i" > "$T/out$i" 2>&1 & done
wait
N=$(sql "SELECT COUNT(DISTINCT id) FROM tickets WHERE origin_ticket=$PARENT AND origin_stage='implement'")
[ "$N" = 6 ] || { echo "FAIL: expected 6 distinct linked tickets, got $N"; cat "$T"/out*; exit 1; }
echo "ok: 6 concurrent spawns -> $N distinct linked tickets"
[ "$(sql "SELECT stage FROM tickets WHERE id=$PARENT")" = implement ] || { echo "FAIL: parent's stage moved"; exit 1; }

# 2. the cap: a seventh is refused
if $F new "One too many" --from $PARENT --reason "x" > "$T/cap" 2>&1; then echo "FAIL: cap not enforced"; exit 1; fi
grep -q "limit is 6" "$T/cap" || { echo "FAIL: cap message"; cat "$T/cap"; exit 1; }
echo "ok: cap refuses"

# 3. a reason is required
if $F new "No why" --from $PARENT > "$T/noreason" 2>&1; then echo "FAIL: reason not required"; exit 1; fi
grep -q "needs --reason" "$T/noreason" || { echo "FAIL: reason message"; cat "$T/noreason"; exit 1; }
echo "ok: reason required"

# 4. spawn: deny at the parent's stage refuses
sql "UPDATE tickets SET stage='verify' WHERE id=$PARENT" >/dev/null
if $F new "From verify" --from $PARENT --reason "x" > "$T/deny" 2>&1; then echo "FAIL: deny not enforced"; exit 1; fi
grep -q "spawn: deny" "$T/deny" || { echo "FAIL: deny message"; cat "$T/deny"; exit 1; }
echo "ok: spawn: deny refuses"

# 5. the child's ticket folder says where it came from (the ticket page reads it)
CHILD=$(sql "SELECT MIN(id) FROM tickets WHERE origin_ticket=$PARENT")
grep -q "Spawned from #$PARENT" "$FACTORY_HOME/v/tickets/$CHILD/ORIGIN.md" || { echo "FAIL: ORIGIN.md"; exit 1; }
echo "ok: ORIGIN.md written"
