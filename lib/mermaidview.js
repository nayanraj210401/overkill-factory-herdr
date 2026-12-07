// Mermaid diagrams for the views: draw one with pele (lib/pele.js), write the SVG into Herdr's folder
// (image() reads nothing else) and hand back where it is. The pure parts are in lib/mermaid.js.
import * as fs from "fs/promises";
import { appHome } from "herdr";
import { render } from "./pele.js";
import { peleVars, diagramKey, drawMermaid } from "./mermaid.js";

const DIR = "data/factory-chat/mermaid"; // the chat's image cache: its start-up sweep deletes week-old files
const MAX_KEPT = 200;
const items = new Map(); // key -> { rel, w, h } | "pending" | null (can't draw: show the code)

// The diagram for `text` in the theme `t`: { rel, w, h } once its file is written, else null (the
// caller shows the code block). `cx` is the render's context: the file is written in a task of its
// own, which redraws the view when done. Never throws.
export function diagram(text, t, cx) {
  try {
    const vars = peleVars(t);
    const key = diagramKey(text, vars);
    const have = items.get(key);
    if (have !== undefined) return have === "pending" ? null : have;
    const d = drawMermaid(text, vars, render);
    if (!d) { keep(key, null); return null; }
    keep(key, "pending");
    const rel = `${DIR}/${key}.svg`;
    cx.spawn(async (cx) => {
      try {
        await fs.mkdir(`${appHome()}/${DIR}`, { recursive: true });
        await fs.writeFile(`${appHome()}/${rel}`, d.svg);
        keep(key, { rel, w: d.width, h: d.height });
      } catch {
        keep(key, null);
      }
      cx.notify();
    });
    return null;
  } catch {
    return null;
  }
}

function keep(key, value) {
  items.delete(key);
  items.set(key, value);
  if (items.size > MAX_KEPT) items.delete(items.keys().next().value);
}

// The size to draw it at in `maxW` pixels: its own, shrunk to fit.
export function fit(d, maxW) {
  const k = Math.min(1, Math.max(40, maxW) / d.w);
  return { w: Math.round(d.w * k), h: Math.round(d.h * k) };
}
