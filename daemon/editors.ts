// Open in IDE: the editors in config.yaml (`editors: { default: code, commands: { zed: "zed" } }`),
// the four presets under any the person sets, and the command that opens a ticket's worktree
// (or one file at a line) in one of them. `factory open <id> [--in <ide>]` and the menus run it.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { accountFile, readAccount, type Account } from "./account.ts";
import { validateAccount } from "./validate.ts";

export const PRESETS: Record<string, string> = { code: "code", cursor: "cursor", zed: "zed", idea: "idea" };

export const editorCommands = (a: Account = readAccount()) => ({ ...PRESETS, ...a.editors?.commands });

// The ide to use: --in, else the account's default; none of those is an error that lists the choices.
export function pickEditor(want: string | undefined, a: Account = readAccount()) {
  const cmds = editorCommands(a);
  const name = want ?? a.editors?.default;
  if (!name) throw new Error(`no IDE given and no default set: pass --in <${Object.keys(cmds).join("|")}> or set editors.default in Config > Editors`);
  if (!cmds[name]) throw new Error(`no IDE called ${name}; configured: ${Object.keys(cmds).join(", ")}`);
  return { name, command: cmds[name] };
}

// The argv that opens `path` (a folder, or a file at `line`) with the editor's command. The
// presets know their own line syntax; any other command gets the path appended.
export function openArgv(name: string, command: string, path: string, line?: number) {
  const argv = command.trim().split(/\s+/);
  if (!line) return [...argv, path];
  if (name === "code" || name === "cursor") return [...argv, "--goto", `${path}:${line}`];
  if (name === "zed") return [...argv, `${path}:${line}`];
  if (name === "idea") return [...argv, "--line", String(line), path];
  return [...argv, path];
}

// Start it, detached, and wait only for the launch itself to fail (a command that isn't installed).
export function launch(argv: string[]) {
  try {
    Bun.spawn(argv, { stdio: ["ignore", "ignore", "ignore"] }).unref();
  } catch {
    throw new Error(`couldn't run ${argv[0]}: is it installed and on PATH? (change it in Config > Editors)`);
  }
}

// config.yaml's text with its `editors:` block replaced (or added at the end); the other lines stay.
// The block is one flow-style line, which YAML reads as JSON.
export function withEditors(yaml: string, e: NonNullable<Account["editors"]>) {
  const block = `editors: ${JSON.stringify(e)}\n`;
  const lines = yaml.split("\n");
  const at = lines.findIndex((l) => /^editors:/.test(l));
  if (at < 0) return `${yaml}${yaml && !yaml.endsWith("\n") ? "\n" : ""}${block}`;
  let end = at + 1;
  while (end < lines.length && /^(\s+\S|\s*$)/.test(lines[end]) && lines[end] !== "") end++;
  return [...lines.slice(0, at), block.trimEnd(), ...lines.slice(end)].join("\n");
}

// `factory config editor default <ide>` / `factory config editor command <ide> <command…>`.
export function setEditor(what: string, args: string[], file = accountFile()) {
  const before = existsSync(file) ? readFileSync(file, "utf8") : "";
  const cur = readAccount(file).editors ?? {};
  const next = { ...cur, commands: { ...cur.commands } };
  if (what === "default") {
    if (!args[0] || !editorCommands({ editors: next })[args[0]]) throw new Error(`factory config editor default <${Object.keys(editorCommands({ editors: next })).join("|")}>`);
    next.default = args[0];
  } else if (what === "command") {
    if (!args[0] || !args[1]) throw new Error("factory config editor command <ide> <command…>");
    next.commands[args[0]] = args.slice(1).join(" ");
  } else throw new Error("factory config editor default <ide> | command <ide> <command…>");
  const after = withEditors(before, next);
  const errors = validateAccount(after);
  if (errors.length) throw new Error(`${file}: ${errors[0]}`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, after);
  return next;
}
