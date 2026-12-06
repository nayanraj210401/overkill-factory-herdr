// File names in the chat (ticket redesign, phase 11): which words of a message or tool row are
// a file of the ticket's repo, and the Markdown that makes them links to the file popup.
// Pure, so it is tested. Only relative paths with a known file extension count; a path under the
// session's cwd is made relative to it; anything else (URLs, "..", paths outside the repo, "~")
// stays plain text. Whether the file exists is the popup's to say.

export const FILE_LINK = "factory-file:";

const EXT = "js|mjs|cjs|jsx|ts|tsx|json|jsonc|md|mdx|markdown|css|scss|html|svg|py|rs|go|rb|java|kt|swift|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|yml|yaml|toml|ini|sql|txt|lock|xml|vue|svelte|graphql|proto|env|gradle";
const SEG = "[A-Za-z0-9_@+~-][A-Za-z0-9_.@+~-]*";
const PATH = new RegExp(`^(?:\\.\\/)?(?:${SEG}\\/)*[A-Za-z0-9_@+~-][A-Za-z0-9_.@+~-]*\\.(?:${EXT})$`, "i");
const TAIL = /(?::\d+(?::\d+)?)$/; // "file.js:12" or "file.js:12:3"

// The repo-relative path a token names, or null. `cwd`: the session's working folder.
export function filePath(token, cwd = null) {
  let s = String(token ?? "").trim().replace(TAIL, "");
  if (!s || /\s|:\/\//.test(s)) return null;
  if (cwd && s.startsWith(cwd.replace(/\/+$/, "") + "/")) s = s.slice(cwd.replace(/\/+$/, "").length + 1);
  if (s.startsWith("/") || s.startsWith("~")) return null;
  if (s.split("/").some((p) => p === ".." || p === "")) return null;
  s = s.replace(/^\.\//, "");
  return PATH.test(s) ? s : null;
}

// Markdown with the files in its prose and inline code made links ([text](factory-file:path)).
// Fenced blocks, existing links and URLs are left alone.
export function linkFiles(md, cwd = null) {
  if (typeof md !== "string" || !md) return md;
  const link = (shown, path) => `[${shown}](${FILE_LINK}${encodeURI(path)})`;
  let fenced = null;
  return md.split("\n").map((line) => {
    const f = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenced) { if (f && f[1][0] === fenced[0] && f[1].length >= fenced.length) fenced = null; return line; }
    if (f) { fenced = f[1]; return line; }
    // Split into what we may touch (plain text, `code`) and what we may not (links, autolinks).
    return line.replace(/(\[[^\]]*\]\([^)]*\)|<[^>\s]+>|https?:\/\/\S+)|`([^`]+)`|[^\s`()[\]<>"',;]+/g, (m, skip, code) => {
      if (skip) return m;
      if (code != null) { const p = filePath(code, cwd); return p ? link(m, p) : m; }
      const trail = m.match(/[.:!?]+$/)?.[0] ?? "";
      const core = trail ? m.slice(0, -trail.length) : m;
      const p = filePath(core, cwd);
      return p ? link(core, p) + trail : m;
    });
  }).join("\n");
}

// The path a link target carries, or null when it is some other link.
export const linkTarget = (url) => (typeof url === "string" && url.startsWith(FILE_LINK) ? decodeURI(url.slice(FILE_LINK.length)) : null);
