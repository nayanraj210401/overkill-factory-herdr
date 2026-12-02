#!/bin/sh
# Ticket 10072: the Plan tab must list slices from unnumbered checkbox bullets and strip "1." / "Slice N:" labels.
set -eu
cd "$(dirname "$0")/../.."
node --input-type=module -e '
import { slices } from "./lib/ticketv2.js";
const t = { state: "running" };
const a = slices("# Slices\n\n- [x] Slice 1: Add it\n- [ ] Slice 2: Use it\n", t, "working");
const b = slices("- [x] 1. Daemon: editors: write\n- [ ] 2. UI: show\n", t, "working");
const ok = a.length === 2 && a[0].title === "Add it" && a[0].state === "done" && b[0].title === "Daemon" && b[0].note === "editors: write";
console.log(JSON.stringify([a, b]));
process.exit(ok ? 0 : 1);'
