#!/bin/sh
# Ticket 10078: the Reviews page's "Start review" button. Drives the real module the page calls (lib/reviews.js
# startAsk) against fixtures/acme-api/reviews.json, then runs the command it builds through a throwaway
# daemon is covered by daemon/review-run.test.ts; here: reviews.json carries `ticket` and the ask is right.
set -u
cd "$(dirname "$0")/../.."
bun test daemon/reviews.test.ts 2>&1 | tail -4 || exit 1
node --test tests/reviews.test.mjs 2>&1 | grep -E "^# (pass|fail)" 
node --test tests/reviews.test.mjs >/dev/null 2>&1 || { echo "FAIL tests/reviews.test.mjs"; exit 1; }
node -e '
import("./lib/reviews.js").then(({ startAsk }) => {
  const p = { repo: "a/b", number: 1, title: "t", author: "x", ticket: null, checks: [], budget: { used: 1, estimate: 9, fits: false, short_by: 3, over: "5h" } };
  const got = JSON.stringify([startAsk(p).args, startAsk(p, "story").args, startAsk(p, "wait").wait, !!startAsk({ ...p, ticket: 5 }).error]);
  const want = JSON.stringify([["review","run","a/b#1","--anyway"],["review","run","a/b#1","--story-only","--anyway"],true,true]);
  if (got !== want) { console.error("FAIL", got); process.exit(1); }
  console.log("ok", got);
});'
