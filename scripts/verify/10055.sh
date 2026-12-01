#!/bin/sh
# Ticket 10055: a research ticket at its human review gate takes `factory send-back` (no PR) and `factory accept`.
# Throwaway factory under a temp HOME (never ~/.factory); exits non-zero when either verb fails.
set -u
cd "$(dirname "$0")/../.."
ROOT=$(pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
export HOME="$T/home" FACTORY_HOME="$T/home/.factory" FACTORY_NAME=fx
mkdir -p "$HOME" "$T/repo" "$T/bin"
# A fake terminal tool, so restarting a stage never opens a real one.
cat >"$T/bin/hc" <<'FAKE'
#!/bin/sh
echo '{"address":"t1"}'
FAKE
chmod +x "$T/bin/hc"
export PATH="$T/bin:$PATH"
cp -R fixtures/acme-api/. "$T/repo/"
cat >"$T/repo/.factory/blueprints/research.yaml" <<'BP'
name: research
orchestrator: foreman
start: research
stages:
  research: { agent: researcher, output: RESEARCH.md, next: [review] }
  review: { gate: human, on_fail: research, next: [end] }
BP
git -C "$T/repo" init -q -b main && git -C "$T/repo" add -A && git -C "$T/repo" -c user.email=t@t -c user.name=t commit -qm init
F="bun $ROOT/daemon/cli.ts"
cd "$T/repo" && $F init --repo acme/api --path "$T/repo" >/dev/null || { echo "init failed"; exit 2; }
DB="$FACTORY_HOME/fx/factory.db"
q() { bun -e "const {Database}=require('bun:sqlite');const r=new Database(process.argv[1]).query(process.argv[2]).get();console.log(r?Object.values(r)[0]:'')" "$DB" "$1"; }
bun -e "const {Database}=require('bun:sqlite');const d=new Database(process.argv[1]);d.query(\"INSERT INTO tickets (id,title,blueprint,state,stage,updated_at) VALUES (9,'Which queue?','research','ready','review','2026-11-21T10:00:00Z')\").run()" "$DB"
$F send-back 9 "Compare SQS too." 2>&1 | tail -1
[ "$(q "SELECT state FROM tickets WHERE id=9")" = running ] || { echo "FAIL: send-back left the ticket not running"; exit 1; }
grep -q "Compare SQS too." "$FACTORY_HOME/fx/tickets/9/REVIEW.md" || { echo "FAIL: no REVIEW.md note"; exit 1; }
bun -e "const {Database}=require('bun:sqlite');new Database(process.argv[1]).query(\"UPDATE tickets SET state='ready',stage='review' WHERE id=9\").run()" "$DB"
$F accept 9 2>&1 | tail -1
[ "$(q "SELECT state FROM tickets WHERE id=9")" = merged ] || { echo "FAIL: accept did not finish the ticket"; exit 1; }
echo "ok: send-back and accept work at a research gate"
