// Mermaid diagrams in markdown: find the ```mermaid fences, draw one with pele (lib/pele.js, vendored,
// see lib/VENDOR-pele.md), and turn its themeable SVG into one with concrete colours, because the
// image loader behind image() reads no CSS variables. Pure: pele's render is passed in.

export const MAX_CHARS = 20000; // a bigger diagram would take the UI thread a long time
export const MAX_LINES = 400;
export const MAX_SVG = 600000;

const OPEN = /^(\s{0,6})(`{3,}|~{3,})\s*([\w+.-]*)\s*$/;

// Text cut into [{ md } | { mermaid }]. Only mermaid fences are taken out; any other fenced block
// stays in the markdown whole (a ```mermaid inside a ````md block is an example, not a diagram).
export function splitMermaid(text) {
  const lines = String(text ?? "").split("\n");
  const out = [];
  let md = [];
  for (let i = 0; i < lines.length; i++) {
    const open = OPEN.exec(lines[i]);
    if (!open) { md.push(lines[i]); continue; }
    const [, indent, fence, lang] = open;
    const close = new RegExp(`^\\s{0,6}${fence[0] === "`" ? "`" : "~"}{${fence.length},}\\s*$`);
    let j = i + 1;
    while (j < lines.length && !close.test(lines[j])) j++;
    if (j >= lines.length) { md.push(...lines.slice(i)); break; }
    if (lang.toLowerCase() !== "mermaid") { md.push(...lines.slice(i, j + 1)); i = j; continue; }
    if (md.join("").trim()) out.push({ md: md.join("\n") });
    md = [];
    out.push({ mermaid: lines.slice(i + 1, j).map((l) => (l.startsWith(indent) ? l.slice(indent.length) : l.trimStart())).join("\n"), source: lines.slice(i, j + 1).join("\n") });
    i = j;
  }
  if (md.join("").trim() || !out.length) out.push({ md: md.join("\n") });
  return out;
}

export const hasMermaid = (text) => /^\s{0,6}(`{3,}|~{3,})\s*mermaid\s*$/im.test(String(text ?? ""));

// pele's variables, from the factory theme (herdr's theme(): background, surface, raised, border...).
export function peleVars(t) {
  const pick = (...keys) => keys.map((k) => t[k]).find((v) => typeof v === "string" && /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(v));
  return {
    bg: pick("surface", "background") ?? "#1e1e1e",
    fg: pick("foreground") ?? "#e8e8e8",
    muted: pick("muted", "dim") ?? "#a0a0a0",
    line: pick("muted", "dim", "foreground") ?? "#a0a0a0",
    surface: pick("raised", "background") ?? "#2a2a2a",
    "surface-alt": pick("border", "raised") ?? "#3a3a3a",
    border: pick("dim", "border") ?? "#707070",
    accent: pick("accent") ?? "#5b7bd5",
  };
}

// Every var(...) in the SVG replaced by a value: pele's own (--pele-NAME, with its fallback) from the
// theme, then its derived ones (--_x, declared on the root element) from the values just found.
export function resolveSvg(svg, vars) {
  let s = svg.replace(/var\(--pele-([a-z-]+)\s*,\s*([^)]*)\)/g, (_m, name, fallback) => vars[name] ?? fallback.trim());
  const derived = {};
  s = s.replace(/--(_[a-z]+):([^;"]*);?/g, (_m, name, value) => { derived[name] = value; return ""; });
  for (let n = 0; n < 3; n++) s = s.replace(/var\(--(_[a-z]+)\)/g, (_m, name) => derived[name] ?? "currentColor");
  return s;
}

// A short key for text + palette (cyrb53): the file a drawing is kept in.
export function diagramKey(text, vars) {
  const str = `${text}\n${Object.values(vars).join(",")}`;
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

// The diagram's SVG with concrete colours and its size, or null (too big, or pele can't draw it:
// the caller shows the plain code block).
export function drawMermaid(text, vars, render) {
  const src = String(text ?? "").trim();
  if (!src || src.length > MAX_CHARS || src.split("\n").length > MAX_LINES) return null;
  try {
    const r = render(src, { maxEdges: 300, outputLimit: MAX_SVG });
    if (!r || typeof r.svg !== "string" || r.svg.length > MAX_SVG || !(r.width > 0) || !(r.height > 0)) return null;
    return { svg: resolveSvg(r.svg, vars), width: Math.ceil(r.width), height: Math.ceil(r.height) };
  } catch {
    return null;
  }
}
