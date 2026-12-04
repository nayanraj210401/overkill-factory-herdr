#!/bin/sh
# Ticket 10067: recovery 2/3. Fixture tickets (fake hc, throwaway db and repo, never ~/.factory) parked on
# budget used up, on a missing blueprint, and on a recoverable hard stop must recover (budget raised once up
# to the ceiling, only/default blueprint taken, restart with a don't-repeat note); an unlisted hard stop
# stays parked; past the cap there is ONE Overwatch note. Exits non-zero if any of that fails.
set -e
cd "$(dirname "$0")/../.."
bun test daemon/recover.test.ts daemon/validate.test.ts daemon/status.test.ts
