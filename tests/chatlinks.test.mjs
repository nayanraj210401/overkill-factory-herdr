import { test } from "node:test";
import assert from "node:assert/strict";
import { filePath, linkFiles, linkTarget, FILE_LINK } from "../lib/chatlinks.js";

test("filePath: repo-relative files with a known extension, a cwd prefix and :line stripped", () => {
  assert.equal(filePath("lib/store.js"), "lib/store.js");
  assert.equal(filePath("./lib/store.js:42:7"), "lib/store.js");
  assert.equal(filePath("README.md"), "README.md");
  assert.equal(filePath("/w/repo/src/a.ts", "/w/repo"), "src/a.ts");
});

test("filePath: no URLs, versions, outside-the-repo paths, or unknown extensions", () => {
  for (const x of ["https://a.com/x.js", "/etc/hosts.md", "/other/a.js", "~/a.js", "../a.js", "a/../b.js", "v1.2.3", "e.g.", "src/", "foo.bar", "a b.js", ""]) assert.equal(filePath(x, "/w/repo"), null, x);
});

test("linkFiles: prose and inline code become links; fences, links and URLs stay", () => {
  const out = linkFiles("See lib/a.js, and `src/b.ts:3`.\nvisit https://x.com/c.js or [d](e.js)\n```\nlib/f.js\n```\nend g.md.");
  assert.match(out, /\[lib\/a\.js\]\(factory-file:lib\/a\.js\),/);
  assert.match(out, /\[`src\/b\.ts:3`\]\(factory-file:src\/b\.ts\)/);
  assert.match(out, /visit https:\/\/x\.com\/c\.js or \[d\]\(e\.js\)/);
  assert.match(out, /```\nlib\/f\.js\n```/);
  assert.match(out, /\[g\.md\]\(factory-file:g\.md\)\./);
});

test("linkFiles: plain text with no files is returned as it was", () => {
  const t = "Nothing here, just 3 words. v1.2.3";
  assert.equal(linkFiles(t), t);
});

test("linkTarget reads only the file links", () => {
  assert.equal(linkTarget(`${FILE_LINK}lib/a%20b.js`), "lib/a b.js");
  assert.equal(linkTarget("https://x.com"), null);
});
