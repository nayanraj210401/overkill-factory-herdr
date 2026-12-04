#!/bin/sh
# Ticket 10063: the pr stage adopts a PR a person opened on the branch (no second PR), never
# waits forever (third red try goes back to verify). Runs against throwaway fixtures, not ~/.factory.
set -e
cd "$(dirname "$0")/../.."
bun test daemon/ready.test.ts -t "adopted, not duplicated"
bun test daemon/ready.test.ts -t "third try goes back to verify"
bun test daemon/ready.test.ts
