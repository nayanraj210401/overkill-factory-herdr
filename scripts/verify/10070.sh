#!/bin/sh
# Ticket 10070: (1) `factory validate` rejects an output stage whose agent lacks Write/Bash;
# (2) stage-done on an agent stage with no output file doesn't advance it. Throwaway factory; non-zero on failure.
set -u
cd "$(dirname "$0")/../.."
ROOT=$(pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
export HOME="$T/home" FACTORY_HOME="$T/home/.factory" FACTORY_NAME=fx FACTORY_TEST_SANDBOX=1
mkdir -p "$HOME" "$T/repo"; cp -R fixtures/acme-api/. "$T/repo/"; git -C "$T/repo" init -q 2>/dev/null
F="bun $ROOT/daemon/cli.ts"; fail=0
(cd "$T/repo" && $F init --repo acme/api --path "$T/repo" >/dev/null) || { echo "init failed"; exit 2; }
# 1. spec-writer loses Write: validate must say so.
sed -i.bak 's/^role: \(.*\)$/role: \1\ntools: [Read, Grep]/' "$T/repo/.factory/agents/spec-writer.md"
out=$(cd "$T/repo" && $F validate 2>&1); echo "$out" | grep -q "can't save INTENT.md" || { echo "validate missed the tool gap: $out"; fail=1; }
# 2. stage-done with no INTENT.md.
(cd "$T/repo" && $F new "fixture" >/dev/null) || exit 2
DB="$FACTORY_HOME/fx/factory.db"
bun -e '
const {Database}=require("bun:sqlite"); const d=new Database(process.argv[1]); const id=10000;
d.query("UPDATE tickets SET state=?, stage=?, blueprint=? WHERE id=?").run("running","spec","feature",id);
d.query("INSERT OR REPLACE INTO ticket_repos (ticket, repo, lead, worktree, branch) VALUES (?, ?, 1, ?, ?)").run(id,"acme/api",process.argv[2],"main");
d.query("INSERT INTO stages (ticket, name, started_at) VALUES (?, ?, ?)").run(id,"spec",new Date().toISOString());' "$DB" "$T/repo" || exit 2
(cd "$T/repo" && $F stage-done 10000 >/dev/null 2>&1)
st=$(bun -e 'const {Database}=require("bun:sqlite");const r=new Database(process.argv[1]).query("SELECT stage FROM tickets WHERE id=10000").get();console.log(r.stage)' "$DB")
[ "$st" = plan ] && { echo "stage-done advanced to plan without INTENT.md"; fail=1; }
echo "validate + missing-output check: fail=$fail (stage now: $st)"
[ "$fail" = 0 ]
