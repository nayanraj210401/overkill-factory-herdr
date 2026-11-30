#!/bin/sh
# Ticket 10028: ticket lead detection. A fake idle agent (fake hc, throwaway db and repo, never
# ~/.factory) must raise a lead-idle event and a LEAD.md; with ticket_lead off, nothing happens.
# Fails if the feature is missing: the tests assert the events, the file and the off switch.
set -e
cd "$(dirname "$0")/../.."
bun test daemon/lead.test.ts daemon/validate.test.ts
