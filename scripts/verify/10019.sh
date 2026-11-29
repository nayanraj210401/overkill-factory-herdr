#!/bin/sh
# Ticket 10019: the issues page lists, links and sends. Runs the page's render test and the
# data/ask tests against the fixture status.json (never ~/.factory), and checks the page is wired.
set -e
cd "$(dirname "$0")/../.."
node --test tests/issues.test.mjs
node scripts/gen.mjs --check
node -e '
import("./lib/pages.js").then(({ PAGES }) => {
  const p = PAGES.find((x) => x.id === "issues");
  if (!p || !p.v2 || !p.key || p.mod !== "factory-issues") { console.error("issues page not wired"); process.exit(1); }
  const dup = PAGES.filter((x) => x.key === p.key).length;
  if (dup !== 1) { console.error("issues key shared"); process.exit(1); }
  console.log("issues page wired behind V2_UI, key", p.key);
});'
