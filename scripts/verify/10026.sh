#!/bin/sh
# Ticket 10026: "All factories" usage is the sum over every factory. Two throwaway fixture factories
# (never ~/.factory) are read the way the store reads them, then summed by the sidebar's sumUsage.
set -e
cd "$(dirname "$0")/../.."
D=$(mktemp -d); trap 'rm -rf "$D"' EXIT
mkdir "$D/a" "$D/b"
echo '{"today":{"tokens":{"input":1000,"output":200},"budget":{"input":4000,"output":1000},"usd":1}}' > "$D/a/status.json"
echo '{"today":{"tokens":{"input":3000,"output":300},"budget":{"input":6000,"output":1000},"usd":2}}' > "$D/b/status.json"
node --test tests/sidebar.test.mjs
node --input-type=module -e '
import { readFileSync } from "node:fs";
import { sumUsage } from "./lib/sidebar.js";
const d = process.argv[1];
const u = sumUsage(["a", "b"].map((n) => JSON.parse(readFileSync(`${d}/${n}/status.json`))));
console.log(JSON.stringify(u));
if (u.used.input !== 4000 || u.limit.input !== 10000 || u.pct.input !== 0.4 || u.used.output !== 500 || u.limit.output !== 2000 || u.pct.output !== 0.25) { console.error("aggregate wrong"); process.exit(1); }
' "$D"
grep -q "footerAll" mods/factory-chrome/main.js || { echo "footer not wired"; exit 1; }
