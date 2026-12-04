// The Ticket page's right dock (V2_UI): a tab strip over the ticket worktree's files and diff.
// Pure, so mods/factory-ticket/v2.js and `node --test` share it. Ticket 5 (viewers) adds tabs here.
export const DOCK_TABS = [
  { id: "files", title: "Files" },
  { id: "diff", title: "Diff" },
];
export const DOCK_W = 420;

// Paths → the tree's visible rows, folders before files at each level. `open`: the folders
// that are expanded (a Set of paths). Collapsed folders hide what's inside them.
export function treeRows(paths, open) {
  const root = { dirs: new Map(), files: [] };
  for (const p of paths) {
    const parts = p.split("/");
    let node = root;
    parts.slice(0, -1).forEach((d) => { if (!node.dirs.has(d)) node.dirs.set(d, { dirs: new Map(), files: [] }); node = node.dirs.get(d); });
    node.files.push({ name: parts.at(-1), path: p });
  }
  const rows = [];
  const walk = (node, prefix, depth) => {
    for (const [name, child] of [...node.dirs].sort(([a], [b]) => a.localeCompare(b))) {
      const path = prefix + name;
      const isOpen = open.has(path);
      rows.push({ kind: "dir", name, path, depth, open: isOpen });
      if (isOpen) walk(child, `${path}/`, depth + 1);
    }
    for (const f of node.files.sort((a, b) => a.name.localeCompare(b.name))) rows.push({ kind: "file", name: f.name, path: f.path, depth });
  };
  walk(root, "", 0);
  return rows;
}

// Every folder above these paths: what "expand all" opens, and what a changed list starts as.
export const dirsOf = (paths) => new Set(paths.flatMap((p) => p.split("/").slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join("/"))));
