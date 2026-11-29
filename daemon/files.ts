import { readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, sep } from "node:path";

// The daemon rewrites the window's files every tick. Writing one whose content hasn't
// changed (only its generated_at) wakes every page for nothing, so skip it. The write
// itself is atomic: the window's watcher never sees a half-written file.
const STAMP = /"generated_at":\s*"[^"]*"/;

export function writeIfChanged(path: string, text: string): boolean {
  let old: string | null = null;
  try { old = readFileSync(path, "utf8"); } catch {}
  if (old !== null && old.replace(STAMP, "") === text.replace(STAMP, "")) return false;
  writeFileSync(`${path}.tmp`, text);
  renameSync(`${path}.tmp`, path);
  return true;
}

// The ticket dock's readers (`factory files`, `factory file`): the worktree's files, and one
// file's text. Every path the mod sends is confined to the worktree.
const MAX_FILE = 200_000;
const MAX_PATHS = 5000;

// The tracked and untracked (not ignored) files, sorted, git's own list.
export function worktreeFiles(worktree: string, run: (cmd: string[]) => { code: number; out: string }): { paths: string[]; cut: number } {
  const r = run(["git", "-C", worktree, "--no-optional-locks", "ls-files", "-co", "--exclude-standard"]);
  if (r.code !== 0) throw new Error(`git ls-files failed: ${r.out}`);
  const all = [...new Set(r.out.split("\n").filter(Boolean))].sort();
  return { paths: all.slice(0, MAX_PATHS), cut: Math.max(0, all.length - MAX_PATHS) };
}

// One file's text. Rejects `..`, absolute paths and symlinks that leave the worktree; a binary
// or oversized file comes back as a note, not its bytes.
export function readWorktreeFile(worktree: string, rel: string): { path: string; text: string | null; note: string | null } {
  if (!rel || isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) throw new Error(`${rel || "(empty)"} is outside the worktree`);
  const root = realpathSync(worktree);
  let real: string;
  try { real = realpathSync(join(root, rel)); } catch { throw new Error(`${rel} isn't in the worktree`); }
  if (real !== root && !real.startsWith(root + sep)) throw new Error(`${rel} is outside the worktree`);
  const st = statSync(real);
  if (!st.isFile()) throw new Error(`${rel} isn't a file`);
  if (st.size > MAX_FILE) return { path: rel, text: null, note: `${rel} is ${Math.round(st.size / 1000)} kB: too big to show here.` };
  const buf = readFileSync(real);
  if (buf.includes(0)) return { path: rel, text: null, note: `${rel} is a binary file.` };
  return { path: rel, text: buf.toString("utf8"), note: null };
}
