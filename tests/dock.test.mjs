import { test } from "node:test";
import assert from "node:assert/strict";
import { treeRows, dirsOf, DOCK_TABS } from "../lib/dock.js";

const paths = ["README.md", "src/b.js", "src/a.js", "src/ui/x.js", "lib/z.js"];

test("treeRows: folders first, sorted, collapsed folders hide their children", () => {
  assert.deepEqual(treeRows(paths, new Set()).map((r) => r.path), ["lib", "src", "README.md"]);
  assert.deepEqual(treeRows(paths, new Set(["src"])).map((r) => `${r.depth}${r.path}`), ["0lib", "0src", "1src/ui", "1src/a.js", "1src/b.js", "0README.md"]);
  assert.deepEqual(treeRows(paths, dirsOf(paths)).map((r) => r.path).filter((p) => p.includes("x.js")), ["src/ui/x.js"]);
});

test("dirsOf lists every folder above the paths; the dock has Files and Diff", () => {
  assert.deepEqual([...dirsOf(["a/b/c.js"])], ["a", "a/b"]);
  assert.deepEqual(DOCK_TABS.map((t) => t.id), ["files", "diff"]);
});
