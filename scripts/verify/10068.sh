#!/bin/sh
# Ticket 10068: recovery 3/3. A real throwaway git repo whose branch conflicts with develop must yield the
# clashing file from `git merge-tree`; then the fixture-ticket tests: the PR-conflict send-back names it and
# tells the builder to merge the base, the stale-evidence trips are capped, and past either cap the ticket
# parks with ONE Overwatch note. Exits non-zero if any of it fails.
set -e
cd "$(dirname "$0")/../.."
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
git -C "$T" init -q -b develop && git -C "$T" config user.email a@b && git -C "$T" config user.name t
echo base > "$T/a.txt"; echo keep > "$T/b.txt"; git -C "$T" add . && git -C "$T" commit -qm base
git -C "$T" checkout -qb feat && echo mine > "$T/a.txt" && git -C "$T" commit -qam mine
git -C "$T" checkout -q develop && echo theirs > "$T/a.txt" && git -C "$T" commit -qam theirs
git -C "$T" checkout -q feat
OUT=$(bun -e 'import { conflictFiles } from "./daemon/recover.ts"; import { sh } from "./daemon/runner.ts"; console.log(JSON.stringify(conflictFiles(sh, process.argv[1], "develop")))' "$T")
echo "conflictFiles: $OUT"
[ "$OUT" = '["a.txt"]' ]
bun test daemon/recover.test.ts daemon/watch.test.ts
