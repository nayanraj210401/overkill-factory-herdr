#!/bin/sh
# Ticket 10040: `factory stage-done` says why a ticket stayed at its stage (same text as `factory ready`),
# and a second stage-done on an ended stage only prints the state. Fixture: a pr-stage ticket whose
# evidence is older than the last commit. Throwaway FACTORY_HOME; exits non-zero on any failure.
set -u
cd "$(dirname "$0")/../.."
ROOT=$(pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
export HOME="$T/home" FACTORY_HOME="$T/home/.factory" FACTORY_NAME=fx FACTORY_TEST_SANDBOX=1
mkdir -p "$HOME" "$T/repo"
cp -R fixtures/acme-api/. "$T/repo/" 2>/dev/null
git -C "$T/repo" init -q -b main 2>/dev/null
git -C "$T/repo" config user.email t@t; git -C "$T/repo" config user.name t
F="bun $ROOT/daemon/cli.ts"
(cd "$T/repo" && $F init --repo acme/api --path "$T/repo" >/dev/null && $F new "stale evidence" >/dev/null) || { echo "setup failed"; exit 2; }
git -C "$T/repo" add -A; git -C "$T/repo" commit -q -m work
DB="$FACTORY_HOME/fx/factory.db"
cat > "$T/fixture.ts" <<'TS'
import { Database } from "bun:sqlite";
const [dbPath, repo] = process.argv.slice(2);
const db = new Database(dbPath);
const id = (db.query("SELECT MAX(id) n FROM tickets").get() as any).n;
db.query("UPDATE tickets SET state = 'running', stage = 'pr', blueprint = 'feature' WHERE id = ?").run(id);
db.query("INSERT OR IGNORE INTO ticket_repos (ticket, repo, lead) VALUES (?, 'acme/api', 1)").run(id);
db.query("UPDATE ticket_repos SET worktree = ?, branch = 'main' WHERE ticket = ? AND lead = 1").run(repo, id);
db.query("INSERT INTO evidence (ticket, check_name, result, detail, at) VALUES (?, 'C1', 'PASS', 'ok', '2020-01-01T00:00:00Z')").run(id);
db.query("INSERT INTO sessions (ticket, stage, agent, argv, started_at) VALUES (?, 'pr', 'pr-writer', '[]', '2020-01-01T00:00:00Z')").run(id);
console.log(id);
TS
bun "$T/fixture.ts" "$DB" "$T/repo" > "$T/id" || { echo "fixture failed"; exit 2; }
ID=$(cat "$T/id")
cd "$T/repo"
READY=$($F ready "$ID" 2>&1 | grep "evidence:" | sed 's/^[^ ]* //')
OUT=$($F stage-done "$ID" 2>&1); echo "stage-done: $OUT"; echo "ready:      $READY"
case "$OUT" in *"$READY") ;; *) echo "FAIL: stage-done doesn't carry the factory ready line"; exit 1;; esac
case "$READY" in "evidence: older than the last commit: C1: run the checks again") ;; *) echo "FAIL: no fix in the rule line"; exit 1;; esac
N1=$(bun -e 'const {Database}=require("bun:sqlite");console.log(new Database(process.argv[1]).query("SELECT COUNT(*) n FROM ticket_events").get().n)' "$DB")
OUT2=$($F stage-done "$ID" 2>&1); echo "again:      $OUT2"
N2=$(bun -e 'const {Database}=require("bun:sqlite");console.log(new Database(process.argv[1]).query("SELECT COUNT(*) n FROM ticket_events").get().n)' "$DB")
[ "$N1" = "$N2" ] || { echo "FAIL: the second stage-done wrote $((N2-N1)) journal rows"; exit 1; }
case "$OUT2" in *"waiting at pr"*) ;; *) echo "FAIL: second stage-done didn't print the state"; exit 1;; esac
echo OK
