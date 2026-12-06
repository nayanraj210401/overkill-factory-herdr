import { test } from "node:test";
import assert from "node:assert/strict";
import { fileList, defaultTab, tabsFor, readOnly, fileRows, inline, renderMarkdown, isMarkdown } from "../lib/filepopup.js";
import { parseDiff } from "../lib/diff.js";

test("the list is the changed files, then brief.md and digest.md only when they exist", () => {
  const changed = [{ path: "a.js", add: 2, del: 1 }, { path: "notes.md", add: 1, del: 0 }];
  assert.deepEqual(fileList(changed, []).map((f) => f.path), ["a.js", "notes.md"]);
  assert.deepEqual(fileList(changed, ["digest.md"]).map((f) => f.path), ["a.js", "notes.md", "digest.md"]);
  assert.deepEqual(fileList(null, ["digest.md", "brief.md"]).map((f) => f.path), ["brief.md", "digest.md"]);
});

test("Markdown opens Rendered, code opens Changes, ticket files are read-only", () => {
  const [code, md] = fileList([{ path: "a.js" }, { path: "notes.md" }], ["digest.md"]);
  const digest = fileList([], ["digest.md"])[0];
  assert.equal(defaultTab(code), "changes");
  assert.equal(defaultTab(md), "rendered");
  assert.equal(defaultTab(digest), "rendered");
  assert.deepEqual(tabsFor(code), ["changes", "source"]);
  assert.deepEqual(tabsFor(md), ["rendered", "changes", "source"]);
  assert.deepEqual(tabsFor(digest), ["rendered", "source"]);
  assert.equal(readOnly(digest), true);
  assert.equal(readOnly(code), false);
  assert.equal(isMarkdown("docs/x.MD"), true);
});

test("fileRows cuts one file's rows out of a diff", () => {
  const diff = parseDiff("diff --git a/a.js b/a.js\n@@ -1,1 +1,1 @@\n-x\n+y\ndiff --git a/b.js b/b.js\n@@ -1,1 +1,2 @@\n z\n+w\n");
  const rows = fileRows(diff, "a.js");
  assert.deepEqual(rows.map((r) => r.kind), ["file", "@", "-", "+"]);
  assert.deepEqual(fileRows(diff, "b.js").map((r) => r.kind), ["file", "@", " ", "+"]);
  assert.deepEqual(fileRows(diff, "nope.js"), []);
});

test("inline spans: code, bold, links, plain", () => {
  assert.deepEqual(inline("a `b` **c** [d](http://x) e"), [
    { kind: "text", text: "a " }, { kind: "code", text: "b" }, { kind: "text", text: " " }, { kind: "bold", text: "c" },
    { kind: "text", text: " " }, { kind: "link", text: "d", url: "http://x" }, { kind: "text", text: " e" }]);
});

test("Markdown blocks: headings, lists, fences keep their lines, paragraphs join", () => {
  const b = renderMarkdown("# Title\n\nsome\ntext\n\n- one\n  - two\n1. first\n\n```js\nlet a = 1;\n\n# not a heading\n```\n");
  assert.deepEqual(b.map((x) => x.kind), ["h", "gap", "p", "gap", "li", "li", "li", "gap", "code"]);
  assert.equal(b[0].level, 1);
  assert.equal(b[2].spans[0].text, "some text");
  assert.equal(b[5].depth, 1);
  assert.equal(b[6].mark, "1.");
  assert.deepEqual(b[8].lines, ["let a = 1;", "", "# not a heading"]);
  assert.deepEqual(renderMarkdown(null), []);
});

test("GROOMING.md is listed first when triage wrote it, read-only", () => {
  const l = fileList(null, ["digest.md", "GROOMING.md"]);
  assert.deepEqual(l.map((f) => f.path), ["GROOMING.md", "digest.md"]);
  assert.ok(readOnly(l[0]));
});
