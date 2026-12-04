#!/bin/sh
# Ticket 10080: a repeat stage-done from an agent whose stage is over is absorbed (one line, no state change).
# Fails if the guard is missing: the test would advance the ticket's next stage.
set -e
cd "$(dirname "$0")/../.."
bun test daemon/advance.test.ts
