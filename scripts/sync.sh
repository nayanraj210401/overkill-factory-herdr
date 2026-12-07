#!/usr/bin/env bash
# Installs the factory layout, mods, theme and sample data into a Herdr app home.
# Usage: scripts/sync.sh [home] [--keys]
#   home    default ~/.config/herdr-app (or $HERDR_APP_HOME)
#   --keys  merge keys.json's sections into the home's keys.json (a backup is kept).
#           Without it, keys are merged only into a home that has no keys.json yet,
#           since editing keys.json stops Herdr upgrading its default shortcuts.
set -euo pipefail
cd "$(dirname "$0")/.."
home="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"; keys=0
for a in "$@"; do case "$a" in --keys) keys=1 ;; *) home="$a" ;; esac; done

# The bun the window runs the CLI with. `factory update` passes its own (FACTORY_BUN): the
# CLI's PATH may have no bun, and an empty path in lib/cli.js breaks every button.
bun="${FACTORY_BUN:-$(command -v bun || true)}"
[[ -x "$bun" ]] || { echo "sync.sh: bun not found (put it on PATH or set FACTORY_BUN)" >&2; exit 1; }

node scripts/gen.mjs --check
mkdir -p "$home/layouts" "$home/themes" "$home/mods" "$home/factory-data"
cp layouts/factory.json layouts/factory.svg "$home/layouts/"
# The theme is Herdr's own (atom-one-dark); the layout's `theme` names it.
# Clean up the factory theme this script used to install.
rm -f "$home/themes/factory.json"
for dir in mods/factory-*/; do
  name=$(basename "$dir")
  # Copies, not symlinks: Herdr refuses imports that resolve outside the mod folder.
  rsync -a --delete --exclude jsconfig.json --exclude '*.d.ts' --exclude lib/ --exclude previews/ "$dir" "$home/mods/$name/"
  mkdir -p "$home/mods/$name/lib"
  # pele.js (the vendored Mermaid renderer, 700 KB) goes only to the mods that draw diagrams.
  rsync -a --exclude pele.js --include '*.js' --exclude '*' lib/ "$home/mods/$name/lib/"
  case "$name" in factory-chat|factory-ticket|factory-viewers) cp lib/pele.js "$home/mods/$name/lib/" ;; *) rm -f "$home/mods/$name/lib/pele.js" ;; esac
  printf 'export default %s;\n' "$(cat fixtures/acme-api/status.json)" > "$home/mods/$name/lib/sample.js"
  printf 'export default %s;\n' "$(cat fixtures/acme-api/reviews.json)" > "$home/mods/$name/lib/sample-reviews.js"
  printf 'export default %s;\n' "$(cat fixtures/acme-api/prs.json)" > "$home/mods/$name/lib/sample-prs.js"
  printf 'export default %s;\n' "$(cat fixtures/acme-api/scripts.json)" > "$home/mods/$name/lib/sample-scripts.js"
  # How the window runs the factory CLI: bun + this checkout's source, so it can't go
  # stale the way a dist/factory built from an older commit can.
  printf 'export default ["%s", "%s"];\n' "$bun" "$PWD/daemon/cli.ts" > "$home/mods/$name/lib/cli.js"
done
# The V2 Ticket page embeds factory-chat's view (mods/factory-chat/chat/): a mod can't import
# another mod's files, so the page gets its own copy, beside its lib/ as in factory-chat.
rsync -a --delete mods/factory-chat/chat/ "$home/mods/factory-ticket/chat/"
mkdir -p "$home/mods/factory-soon/previews"
cp docs/layouts/*.png "$home/mods/factory-soon/previews/"
rsync -a fixtures/ "$home/factory-data/"

if [[ $keys == 1 || ! -f "$home/keys.json" ]]; then
  node - "$home/keys.json" <<'JS'
const fs = require("fs");
const [path] = process.argv.slice(2);
const ours = JSON.parse(fs.readFileSync("keys.json", "utf8"));
let theirs = {};
if (fs.existsSync(path)) {
  theirs = JSON.parse(fs.readFileSync(path, "utf8"));
  fs.copyFileSync(path, `${path}.before-factory-${Date.now()}`);
}
for (const [section, keys] of Object.entries(ours)) theirs[section] = { ...theirs[section], ...keys };
// Bare keys earlier versions bound (scripts/gen.mjs RETIRED_KEYS): they took letters from text boxes.
const retired = { "layout:factory": ["g f", "]", "["], terminal: ["g", "[", "]"] };
for (const [section, list] of Object.entries(retired)) {
  for (const k of list) if (theirs[section] && k in theirs[section]) delete theirs[section][k];
  if (theirs[section] && !Object.keys(theirs[section]).length) delete theirs[section];
}
fs.writeFileSync(path, JSON.stringify(theirs, null, 2) + "\n");
JS
  echo "keys merged into $home/keys.json"
else
  echo "keys.json left alone (run with --keys to merge the factory keys)"
fi
echo "synced into $home"

# The service runs this checkout's daemon: restart it so it runs the same code the mods
# just got, not what it loaded at its last start.
if [[ "$home" == "$HOME/.config/herdr-app" ]] && launchctl print "gui/$(id -u)/dev.overkill.factory" >/dev/null 2>&1; then
  bun daemon/cli.ts service restart
fi
