// The dock's file viewers, as data: which viewer a path gets, and what each one draws (a
// markdown outline, a JSON tree's rows, a CSV's cells). mods/factory-viewers draws them.
export const CAP = 1024 * 1024;

const LANG = { js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript", ts: "typescript", tsx: "typescript", py: "python", rs: "rust", go: "go", sh: "bash", yml: "yaml", yaml: "yaml", toml: "toml", css: "css", html: "html", sql: "sql", rb: "ruby", java: "java", c: "c", h: "c", cpp: "cpp" };
const KIND = { md: "markdown", markdown: "markdown", json: "json", csv: "csv", pdf: "pdf" };
export const ext = (path) => (/\.([^./]+)$/.exec(path)?.[1] ?? "").toLowerCase();
export const language = (path) => LANG[ext(path)] ?? "text";

// One viewer per file: markdown, json, csv, pdf, else text (code, with its language's colours).
export const pickViewer = (path) => KIND[ext(path)] ?? "text";

// A NUL, or a tenth of the first 8 KB undecodable: not text.
export const isBinary = (text) => {
  const head = text.slice(0, 8192);
  return head.includes("\0") || (head.match(/�/g)?.length ?? 0) > head.length / 10;
};

// What to draw for `text`: past the cap the first part as plain text with a notice, binary as a note.
export function describe(path, text, size = text.length) {
  if (isBinary(text)) return { kind: "binary", size };
  if (size > CAP) return { kind: "text", text: text.slice(0, CAP), truncated: true, size };
  const kind = pickViewer(path);
  if (kind === "json" && !parseJson(text).ok) return { kind: "text", text, size, notice: "Not valid JSON: shown as text." };
  return { kind, text, size };
}

// Markdown headings, outside code fences: [{ level, title, line }].
export function toc(md) {
  let fence = false;
  const out = [];
  md.split("\n").forEach((l, line) => {
    if (/^\s*(```|~~~)/.test(l)) fence = !fence;
    const m = !fence && /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(l);
    if (m) out.push({ level: m[1].length, title: m[2], line });
  });
  return out;
}

// Local files a markdown text links to: [label](path), not URLs or anchors.
export function fileLinks(md) {
  const seen = new Set();
  for (const m of md.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const p = decodeURI(m[1]).split("#")[0];
    if (p && !/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(p)) seen.add(p);
  }
  return [...seen];
}

export function parseJson(text) {
  try { return { ok: true, value: JSON.parse(text) }; } catch (e) { return { ok: false, error: String(e.message ?? e) }; }
}

const isNode = (v) => v !== null && typeof v === "object";
const brief = (v) => (Array.isArray(v) ? `[${v.length}]` : `{${Object.keys(v).length}}`);

// A JSON value as visible rows [{ id, depth, key, open, value, kind }]; `id` is the path from the root.
// The root and its children show; a deeper container starts closed, and `toggled` flips one.
export function jsonRows(value, toggled = new Set()) {
  const rows = [];
  const walk = (v, key, depth, id) => {
    if (!isNode(v)) return rows.push({ id, depth, key, kind: v === null ? "null" : typeof v, value: JSON.stringify(v) });
    const open = (depth < 1) !== toggled.has(id);
    rows.push({ id, depth, key, kind: "container", open, value: brief(v) });
    if (open) for (const [k, c] of Object.entries(v)) walk(c, Array.isArray(v) ? `[${k}]` : k, depth + 1, `${id}/${k}`);
  };
  walk(value, "", 0, "");
  return rows;
}

// RFC 4180: quoted fields, "" for a quote, newlines inside quotes. A trailing blank line is no row.
export function parseCsv(text, sep = ",") {
  const rows = [];
  let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c;
    } else if (c === '"') q = true;
    else if (c === sep) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
