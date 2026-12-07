import { test } from "node:test";
import assert from "node:assert/strict";
import { splitMermaid, hasMermaid, peleVars, resolveSvg, diagramKey, drawMermaid, MAX_CHARS } from "../lib/mermaid.js";
import { render } from "../lib/pele.js";

const t = { background: "#131619", surface: "#17191c", raised: "#202225", border: "#25282c", accent: "#3b82f6", foreground: "#e8e9eb", muted: "#a9adb3", dim: "#8b8f95", hover: "#ffffff0d" };

test("splitMermaid: only mermaid fences are cut out, other code stays in the markdown", () => {
  const text = "Intro\n```mermaid\ngraph TD\n A-->B\n```\nmid\n```js\nconst a = 1;\n```\nend";
  const parts = splitMermaid(text);
  assert.deepEqual(parts.map((p) => Object.keys(p)[0]), ["md", "mermaid", "md"]);
  assert.equal(parts[1].mermaid, "graph TD\n A-->B");
  assert.equal(parts[1].source, "```mermaid\ngraph TD\n A-->B\n```");
  assert.match(parts[2].md, /```js\nconst a = 1;\n```/);
});

test("splitMermaid: no mermaid is one md part; an unclosed fence and a fence inside a longer fence are text", () => {
  assert.deepEqual(splitMermaid("just text"), [{ md: "just text" }]);
  assert.equal(splitMermaid("```mermaid\ngraph TD").length, 1);
  assert.equal(splitMermaid("````md\n```mermaid\ngraph TD\n```\n````").length, 1);
  assert.equal(hasMermaid("x\n```mermaid\ng\n```"), true);
  assert.equal(hasMermaid("```js\n```"), false);
});

test("splitMermaid: an indented fence (in a list) loses its indent; ~~~ fences count", () => {
  const parts = splitMermaid("- item\n  ```mermaid\n  graph TD\n   A-->B\n  ```\n~~~mermaid\ngraph LR\n~~~");
  const diagrams = parts.filter((p) => p.mermaid != null);
  assert.equal(diagrams[0].mermaid, "graph TD\n A-->B");
  assert.equal(diagrams[1].mermaid, "graph LR");
});

test("resolveSvg: no var() is left, and the theme's colours are in", () => {
  const out = drawMermaid("flowchart TD\n A[Start] --> B[End]", peleVars(t), render);
  assert.ok(out.width > 0 && out.height > 0);
  assert.doesNotMatch(out.svg, /var\(/);
  assert.match(out.svg, /#e8e9eb/); // foreground
  assert.match(out.svg, /#a9adb3/); // line
  assert.doesNotMatch(out.svg, /--_/);
});

test("resolveSvg: derived variables follow the theme and fall back to pele's defaults", () => {
  const svg = '<svg style="--_a:var(--pele-bg,#fff);--_b:var(--pele-border,#8a8a8a);color:var(--_a)"><path stroke="var(--_b)"/></svg>';
  const out = resolveSvg(svg, { bg: "#111111" });
  assert.match(out, /color:#111111/);
  assert.match(out, /stroke="#8a8a8a"/);
});

test("drawMermaid: flowchart and sequence diagrams draw", () => {
  assert.ok(drawMermaid("sequenceDiagram\n A->>B: hi\n B-->>A: yo", peleVars(t), render).svg.includes("<svg"));
  assert.ok(drawMermaid("flowchart LR\n A[A very long label that goes on and on and on for a while] --> B", peleVars(t), render));
});

test("drawMermaid: a render error, nonsense, empty or huge text gives null and never throws", () => {
  const boom = () => { throw new Error("no"); };
  assert.equal(drawMermaid("graph TD\n A-->B", peleVars(t), boom), null);
  assert.equal(drawMermaid("this is not mermaid", peleVars(t), render), null);
  assert.equal(drawMermaid("   ", peleVars(t), render), null);
  let called = false;
  assert.equal(drawMermaid("graph TD\n" + " A-->B\n".repeat(Math.ceil(MAX_CHARS / 7) + 1), peleVars(t), () => { called = true; }), null);
  assert.equal(called, false);
  assert.equal(drawMermaid("graph TD\n" + " A-->B\n".repeat(500), peleVars(t), () => { called = true; }), null);
  assert.equal(called, false);
});

test("diagramKey: stable for the same text and palette, different when either changes", () => {
  const v = peleVars(t);
  assert.equal(diagramKey("graph TD", v), diagramKey("graph TD", v));
  assert.notEqual(diagramKey("graph TD", v), diagramKey("graph LR", v));
  assert.notEqual(diagramKey("graph TD", v), diagramKey("graph TD", peleVars({ ...t, foreground: "#000000" })));
});

test("peleVars: translucent or missing theme colours fall back to opaque ones", () => {
  const v = peleVars({ border: "#ffffff0d", foreground: "red" });
  assert.match(v.fg, /^#[0-9a-f]{6}$/i);
  assert.match(v.line, /^#/);
});
