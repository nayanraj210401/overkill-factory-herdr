#!/bin/sh
# Ticket 10025: the PR page draws a PR with ci "none" (no checks) without an undefined text colour.
set -e
cd "$(dirname "$0")/../.."
node --test --test-name-pattern="ci none" tests/prlist.test.mjs
