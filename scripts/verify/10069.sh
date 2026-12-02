#!/bin/sh
# #10069: a silent stage restarts, a stalled ticket starts again, a "failed N times" park retries,
# and a capped one parks with the command that unblocks it. Fails if any of that stops working.
cd "$(dirname "$0")/../.." && exec bun test daemon/recover.test.ts
