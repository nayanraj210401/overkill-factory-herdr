#!/bin/sh
# Ticket 10058: the PR and Issues list+detail rows must be top-aligned/stretched under the chips.
# Fails (exit 1) while the row inherits h_flex's centering. Fixture rows only, never ~/.factory.
set -e
cd "$(dirname "$0")/../.."
node --test tests/page-rows.test.mjs
