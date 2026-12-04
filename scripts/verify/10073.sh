#!/bin/sh
# Ticket 10073: ticket leads are switchable from the CLI/Config page (ticket_lead.enabled in the lead
# repo's factory.yaml, comments kept, status.json follows), and the docs name the keys. Fixtures only.
# Fails if the switch doesn't edit the file, status.json doesn't follow, or the docs lack it.
set -e
cd "$(dirname "$0")/../.."
bun test daemon/config.test.ts daemon/lead.test.ts daemon/validate.test.ts
grep -q "ticket_lead.enabled" docs/setup.md
grep -q "no PostgreSQL backend" docs/setup.md
grep -q "ticket-lead-switch" tests/config-render.test.mjs
echo ok
