#!/bin/sh
# Ticket 10027: a ticket holds N PRs. Drives the daemon against the cross-repo fake gh (never
# ~/.factory): status lists each PR with a rollup, `merge --pr` merges one and the ticket stays
# ready, a plain merge finishes the rest in order. Then the two-PR fixture ticket must validate.
set -e
cd "$(dirname "$0")/../.."
bun test daemon/cross.test.ts -t "--pr merges just that PR"
node --test tests/prs.test.mjs
node --input-type=module -e '
import { readFileSync } from "node:fs";
import { validateStatus } from "./lib/status.js";
import { rollupPrs } from "./lib/prs.js";
const s = JSON.parse(readFileSync("fixtures/acme-api/status.json", "utf8"));
const t = JSON.parse(readFileSync("fixtures/acme-api/two-pr-ticket.json", "utf8"));
const errors = validateStatus({ ...s, tickets: [t] });
if (errors.length) { console.error(errors.join("\n")); process.exit(1); }
const r = rollupPrs(t.prs);
if (t.prs.length !== 2 || r.text !== t.pr_rollup.text) { console.error("fixture rollup is", r.text); process.exit(1); }
const bad = { ...t, pr_rollup: { state: "nope" } };
if (!validateStatus({ ...s, tickets: [bad] }).length) { console.error("a bad rollup validated"); process.exit(1); }
console.log("two-PR fixture ticket validates:", r.text);'
