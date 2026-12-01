#!/bin/sh
# Ticket 10029: the ticket page's lead views. With ticket_lead on, status.json says so and the real
# page render shows the lead line, a Chat that talks to the lead, and a per-PR Diff picker for a
# two-PR ticket; with it off none of that is drawn. Fixtures only, never ~/.factory.
# Fails if the flag is missing from status.json or the page ignores it.
set -e
cd "$(dirname "$0")/../.."
bun test daemon/lead.test.ts
node --test tests/ticketchat.test.mjs tests/ticketv2-render.test.mjs
