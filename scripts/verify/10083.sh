#!/bin/sh
# Ticket 10083: Settle. The daemon settles a parked/paused ticket from GitHub's word (merged, closed, refused
# while open) and the row menu offers it and runs `factory settle <id>`. Fixture DB and a fake gh; non-zero on failure.
set -e
cd "$(dirname "$0")/../.."
bun test daemon/watch.test.ts -t settleTicket
node --test tests/rowmenu.test.mjs
bun daemon/cli.ts help 2>&1 | grep -q "settle <id>"
echo "settle verified"
