// Factory scripts (docs/scripts-plan.md, "Script file"). A script is one executable file
// `scripts/<name>`, or `scripts/<name>/run` with helpers beside it, with its header in comments:
//   #!/usr/bin/env bash
//   # factory-script
//   # name: ticket-context
//   # description: ...
// A repo's .factory/scripts/ wins over <FACTORY_HOME>/scripts/ by name; archived ones sit in
// scripts/.archive/ and are found only when asked for. Same two-level lookup as skills.ts.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { bashHit } from "./guard.ts";
import { badSkillName } from "./skills.ts";

const factoryHome = () => process.env.FACTORY_HOME ?? join(homedir(), ".factory");
export const scriptsDir = (home = factoryHome()) => join(home, "scripts");

export type Header = { name?: string; description?: string; usage?: string; replaces: string[]; effects?: string; roles: string[]; origin?: string };
export type Script = Header & { name: string; scope: "repo" | "global"; path: string; archived: boolean; errors: string[] };

const REQUIRED = ["name", "description", "usage", "replaces", "effects"] as const;

// The header: `#!`, a `# factory-script` line, then `# key: value` lines up to the first line that isn't one.
export function parseHeader(text: string): { header: Header; errors: string[] } {
  const lines = text.split("\n");
  const header: Header = { replaces: [], roles: [] };
  const errors: string[] = [];
  const at = lines[0]?.startsWith("#!") ? 1 : 0;
  if (!at) errors.push("header: the file must start with a #! line");
  if (lines[at]?.trim() !== "# factory-script") return { header, errors: [...errors, "header: needs a `# factory-script` line after the #! line"] };
  const seen = new Set<string>();
  for (const line of lines.slice(at + 1)) {
    const m = line.match(/^#\s*([a-z]+):\s*(.*?)\s*$/);
    if (!m) break;
    const [, key, value] = m;
    seen.add(key);
    if (key === "replaces") header.replaces = value.split(" > ").map((s) => s.trim()).filter(Boolean);
    else if (key === "roles") header.roles = value.split(",").map((s) => s.trim()).filter(Boolean);
    else if (["name", "description", "usage", "effects", "origin"].includes(key)) (header as any)[key] = value;
  }
  for (const k of REQUIRED) if (!seen.has(k) || (k === "replaces" ? !header.replaces.length : !(header as any)[k])) errors.push(`header: missing \`${k}\``);
  return { header, errors };
}

// The script file of the entry `name` in `dir`: scripts/<name> or scripts/<name>/run.
function fileOf(dir: string, name: string) {
  const p = join(dir, name);
  if (!existsSync(p)) return null;
  if (statSync(p).isDirectory()) return existsSync(join(p, "run")) ? join(p, "run") : null;
  return p;
}

// What is wrong with the script at `file` (the entry `name`), one line each.
export function scriptErrors(file: string, name: string): string[] {
  const text = readFileSync(file, "utf8");
  const { header, errors } = parseHeader(text);
  const out = [...errors];
  if (header.name !== undefined) {
    if (badSkillName(header.name)) out.push(`header: name "${header.name}" is not a name (letters, digits, . _ -)`);
    else if (header.name !== name) out.push(`header: name "${header.name}" must match the ${file.endsWith("/run") ? "folder" : "file"} name "${name}"`);
  }
  if (header.effects !== undefined && header.effects !== "read" && header.effects !== "write") out.push(`header: effects must be read or write, not "${header.effects}"`);
  if (!(statSync(file).mode & 0o111)) out.push("file: not executable (chmod +x)");
  if (header.effects === "read") {
    // The hard-stop hook sees only `factory script <name>`, so a read script's own text is held to the guard's rules.
    const g = { stops: ["push-to-main", "destructive-commands", "outside-worktree"], roots: [tmpdir()], cwd: tmpdir() };
    text.split("\n").forEach((line, i) => {
      if (/^\s*#/.test(line)) return;
      const hit = bashHit(line, g);
      if (hit) out.push(`line ${i + 1}: effects is read but the script does this: ${hit.reason}`);
    });
  }
  return out;
}

const entries = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((n) => !n.startsWith(".") && fileOf(dir, n)).sort() : []);

function level(dir: string, scope: Script["scope"], archived: boolean): Script[] {
  return entries(dir).map((n) => {
    const path = fileOf(dir, n)!;
    const { header } = parseHeader(readFileSync(path, "utf8"));
    return { ...header, name: n, scope, path, archived, errors: scriptErrors(path, n).map((e) => `${path.replace(homedir(), "~")}: ${e}`) };
  });
}

export type Where = { repo?: string | null; home?: string; all?: boolean };

// The scripts a repo's agents see: the repo's, then the account's, the repo winning by name.
// `all` adds archived ones (a live script of a name wins over an archived one).
export function listScripts(o: Where = {}): Script[] {
  const dirs: [string, Script["scope"]][] = [...(o.repo ? [[join(o.repo, ".factory", "scripts"), "repo"] as [string, "repo"]] : []), [scriptsDir(o.home), "global"]];
  const found = [...dirs.flatMap(([d, s]) => level(d, s, false)), ...(o.all ? dirs.flatMap(([d, s]) => level(join(d, ".archive"), s, true)) : [])];
  const byName = new Map<string, Script>();
  for (const s of found) if (!byName.has(s.name)) byName.set(s.name, s);
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export const findScript = (name: string, o: Where = {}) => (badSkillName(name) ? null : listScripts({ ...o, all: true }).find((s) => s.name === name) ?? null);

// Every script under one factory folder (a repo's .factory/ or the account's), archived too, for `factory validate`.
export function scriptChecks(dir: string): { path: string; errors: string[] }[] {
  const scripts = join(dir, "scripts");
  return [scripts, join(scripts, ".archive")].flatMap((d) => entries(d).map((n) => {
    const file = fileOf(d, n)!;
    return { path: file.replace(homedir(), "~"), errors: scriptErrors(file, n) };
  }));
}
