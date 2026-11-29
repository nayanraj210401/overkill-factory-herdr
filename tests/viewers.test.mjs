import { test } from "node:test";
import assert from "node:assert/strict";
import { pickViewer, describe, toc, fileLinks, jsonRows, parseCsv, CAP } from "../lib/viewers.js";

test("a path picks its viewer; big and binary files fall back to text and a note", () => {
  assert.deepEqual(["a/README.MD", "x.json", "t.csv", "d.pdf", "m.ts"].map(pickViewer), ["markdown", "json", "csv", "pdf", "text"]);
  const big = describe("a.json", "x".repeat(CAP + 5));
  assert.deepEqual([big.kind, big.truncated, big.text.length], ["text", true, CAP]);
  assert.equal(describe("a.bin", "ab\0cd").kind, "binary");
  assert.equal(describe("a.json", "{nope").notice, "Not valid JSON: shown as text.");
});

test("markdown: the outline skips code fences; links are local files only", () => {
  const md = "# A\ntext\n```\n# not\n```\n## B ##\n[x](docs/a.md#top) [y](https://e.com) [z](#h) [x](docs/a.md)";
  assert.deepEqual(toc(md).map((h) => [h.level, h.title, h.line]), [[1, "A", 0], [2, "B", 5]]);
  assert.deepEqual(fileLinks(md), ["docs/a.md"]);
});

test("JSON rows: top level open, nested closed until toggled", () => {
  const v = { a: 1, b: { c: [true, null] } };
  assert.deepEqual(jsonRows(v).map((r) => [r.key, r.value]), [["", "{2}"], ["a", "1"], ["b", "{1}"]]);
  assert.deepEqual(jsonRows(v, new Set(["/b"])).map((r) => r.key), ["", "a", "b", "c"]);
  assert.equal(jsonRows(v, new Set(["/b", "/b/c"])).at(-1).kind, "null");
});

test("CSV: quotes, escaped quotes, newlines in a cell, CRLF", () => {
  assert.deepEqual(parseCsv('a,b\r\n"x,1","he said ""hi"""\n"l1\nl2",\n'), [["a", "b"], ["x,1", 'he said "hi"'], ["l1\nl2", ""]]);
});
