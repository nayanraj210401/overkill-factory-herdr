#!/bin/sh
# Ticket 10066: recovery 1/3. Fixture tickets (fake hc, throwaway db and repo, never ~/.factory) stuck
# with an idle agent that wrote its output, and with a dead terminal, must recover; past max_attempts the
# ticket parks with ONE Overwatch note and is not retried. Exits non-zero if any of that fails.
set -e
cd "$(dirname "$0")/../.."
bun test daemon/recover.test.ts daemon/validate.test.ts daemon/ticket.test.ts daemon/status.test.ts
