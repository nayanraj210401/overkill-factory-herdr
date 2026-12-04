#!/bin/sh
# Ticket 10079: a started ticket gets one persistent lead session (fake hc, throwaway db); a park and an
# idle agent are routed to it; it ends at merge. Non-zero when the lead isn't started, kept or routed to.
set -u
cd "$(dirname "$0")/../.."
out=$(bun test daemon/lead.test.ts -t "persistent lead" 2>&1); code=$?
echo "$out" | tail -8
[ $code -eq 0 ] && echo "$out" | grep -q "1 pass" || { echo "FAIL: persistent lead test"; exit 1; }
echo ok
