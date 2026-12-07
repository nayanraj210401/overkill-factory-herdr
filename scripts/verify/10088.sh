#!/bin/sh
# Ticket 10088: a note for the learner wakes it (due) without waiting for a merge or the daily run.
# Fails if learnerDue ignores open notes.
set -e
cd "$(dirname "$0")/../.."
bun test daemon/ -t "note for the learner makes it due"
