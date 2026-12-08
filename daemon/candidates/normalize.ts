// A call with its variable parts replaced, so `cd /a && grep x 12` and `cd /b && grep x 40` read the same:
// quoted strings become <str>, paths <path>, commit ids and git branch/ref names <ref>, numbers <n>.
// The rest of the command stays whole. The replaced values come back in order, named path, path2, ref, n, ...
const KINDS = { str: "<str>", path: "<path>", ref: "<ref>", n: "<n>" } as const;
type Kind = keyof typeof KINDS;

const QUOTED = /"(?:[^"\\]|\\.)*"|'[^']*'/g;
const PATH = /(?<![\w<$])(?:~|\.{1,2})?(?:\/[\w.@+%-]+)+\/?|(?<![\w<$/])[\w.@+-]+(?:\/[\w.@+-]+)+\/?/g;
const SHA = /\b[0-9a-f]{7,40}\b(?=\s|$|[;&|)])/g;
const REF_CMD = /\bgit (?:checkout|switch|merge|rebase|branch|push|pull|fetch|diff|log|show|cherry-pick|reset|worktree add)\b[^;&|]*/g;
const NUM = /(?<![\w<])\d+(?![\w>])/g;

export function parts(tool: string, input: string): { key: string; params: Record<string, string> } {
  const seen: Record<string, number> = {};
  const params: Record<string, string> = {};
  const sub = (s: string, re: RegExp, kind: Kind) => s.replace(re, (v) => {
    const n = (seen[kind] = (seen[kind] ?? 0) + 1);
    params[n === 1 ? kind : `${kind}${n}`] = v;
    return KINDS[kind];
  });
  let s = input.replace(/\s+/g, " ").trim();
  s = sub(s, QUOTED, "str");
  s = sub(s, PATH, "path");
  s = sub(s, SHA, "ref");
  // A git command's plain words after the subcommand are branches, tags or ids (flags and <placeholders> stay).
  s = s.replace(REF_CMD, (cmd) => {
    const [head, ...rest] = cmd.split(" ");
    const keep = cmd.startsWith("git worktree add") ? 3 : 2;
    const all = [head, ...rest];
    return all.map((w, i) => (i < keep || !w || w.startsWith("-") || w.startsWith("<") ? w : sub(w, /^.+$/, "ref"))).join(" ");
  });
  s = sub(s, NUM, "n");
  return { key: tool === "Bash" ? s : `${tool}: ${s}`, params };
}

export const normalize = (tool: string, input: string): string => parts(tool, input).key;
