// What the file popup (mods/factory-file) shows: its file list, the tab a file opens on, and a
// small Markdown renderer. Pure, so it's tested.

export const TICKET_FILES = ["GROOMING.md", "brief.md", "digest.md"]; // factory-written, in the ticket's folder

export const isMarkdown = (path) => /\.(md|markdown)$/i.test(path ?? "");

// "Files in this ticket": the changed files, then the ticket-folder files that exist.
// `changed`: parseDiff's files; `present`: names of the ticket-folder files that were found.
export function fileList(changed, present = []) {
  const seen = new Set();
  const out = [];
  for (const f of changed ?? []) if (!seen.has(f.path)) { seen.add(f.path); out.push({ path: f.path, source: "repo", add: f.add, del: f.del }); }
  for (const name of TICKET_FILES) if (present.includes(name) && !seen.has(name)) { seen.add(name); out.push({ path: name, source: "ticket", add: 0, del: 0 }); }
  return out;
}

// Factory-written files can't be edited from here; the popup edits nothing, but says why.
export const readOnly = (entry) => entry?.source === "ticket";

// Tabs a file offers, and the one it opens on: Markdown renders, a changed code file shows its
// changes, everything else its source.
export function tabsFor(entry) {
  if (!entry) return [];
  const tabs = [];
  if (isMarkdown(entry.path)) tabs.push("rendered");
  if (entry.source === "repo") tabs.push("changes");
  tabs.push("source");
  return tabs;
}
export const defaultTab = (entry) => (isMarkdown(entry?.path) ? "rendered" : entry?.source === "repo" ? "changes" : "source");

// The rows of parseDiff's output that belong to one file (its "file" row first).
export function fileRows(diff, path) {
  const rows = diff?.rows ?? [];
  const start = rows.findIndex((r) => r.kind === "file" && r.file.path === path);
  if (start < 0) return [];
  let end = rows.findIndex((r, i) => i > start && r.kind === "file");
  if (end < 0) end = rows.length;
  return rows.slice(start, end);
}

// Inline spans: `code`, **bold**, [text](url). Anything else is plain text.
export function inline(text) {
  const spans = [];
  const re = /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let at = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > at) spans.push({ kind: "text", text: text.slice(at, m.index) });
    if (m[1] != null) spans.push({ kind: "code", text: m[1] });
    else if (m[2] != null) spans.push({ kind: "bold", text: m[2] });
    else spans.push({ kind: "link", text: m[3], url: m[4] });
    at = m.index + m[0].length;
  }
  if (at < text.length) spans.push({ kind: "text", text: text.slice(at) });
  return spans;
}

// Markdown → blocks: { kind: "h", level, spans } | { kind: "li", spans, depth, mark } | { kind: "code", lines }
// | { kind: "p", spans } | { kind: "gap" }. Headings, lists, fenced code, paragraphs.
export function renderMarkdown(text) {
  const blocks = [];
  const lines = (text ?? "").replace(/\r/g, "").split("\n");
  let para = [];
  const flush = () => { if (para.length) blocks.push({ kind: "p", spans: inline(para.join(" ")) }); para = []; };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      flush();
      const code = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) code.push(lines[i]);
      blocks.push({ kind: "code", lines: code });
      continue;
    }
    const h = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (h) { flush(); blocks.push({ kind: "h", level: h[1].length, spans: inline(h[2]) }); continue; }
    const li = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (li) { flush(); blocks.push({ kind: "li", depth: Math.floor(li[1].length / 2), mark: /\d/.test(li[2]) ? li[2] : "•", spans: inline(li[3]) }); continue; }
    if (!line.trim()) { flush(); if (blocks.at(-1)?.kind !== "gap") blocks.push({ kind: "gap" }); continue; }
    para.push(line.trim());
  }
  flush();
  while (blocks.at(-1)?.kind === "gap") blocks.pop();
  return blocks;
}
