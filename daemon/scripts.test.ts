import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findScript, listScripts, parseHeader, scriptChecks } from "./scripts.ts";
import { main } from "./cli.ts";

const before = process.env.FACTORY_HOME;
afterEach(() => { if (before === undefined) delete process.env.FACTORY_HOME; else process.env.FACTORY_HOME = before; });

const home = () => (process.env.FACTORY_HOME = mkdtempSync(join(tmpdir(), "scripts-home-")));
const repo = () => mkdtempSync(join(tmpdir(), "scripts-repo-"));
const text = (name: string, o: { effects?: string; body?: string; drop?: string } = {}) => [
  "#!/usr/bin/env bash", "# factory-script",
  ...[`# name: ${name}`, "# description: Shows things.", "# usage: x <n>", "# replaces: Bash: gh issue > Bash: git log", `# effects: ${o.effects ?? "read"}`, "# roles: spec, plan", "# origin: learner request #1"].filter((l) => !o.drop || !l.startsWith(`# ${o.drop}:`)),
  "set -e", o.body ?? "echo hi", ""].join("\n");
const put = (dir: string, name: string, content: string, mode = 0o755) => {
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(join(dir, "scripts", name), content);
  chmodSync(join(dir, "scripts", name), mode);
};
const errorsOf = (dir: string, path: string) => scriptChecks(dir).find((r) => r.path.endsWith(path))!.errors;

test("the header: keys, replaces split on ' > ', roles on commas", () => {
  const { header, errors } = parseHeader(text("a"));
  expect(errors).toEqual([]);
  expect(header).toMatchObject({ name: "a", effects: "read", origin: "learner request #1", replaces: ["Bash: gh issue", "Bash: git log"], roles: ["spec", "plan"] });
});

test("lookup: the repo's script wins over the account's; archived ones show only with all", () => {
  const h = home();
  const r = repo();
  put(h, "both", text("both").replace("Shows things.", "Global."));
  put(join(r, ".factory"), "both", text("both").replace("Shows things.", "Repo."));
  put(h, "only-global", text("only-global"));
  mkdirSync(join(r, ".factory/scripts/old"), { recursive: true });
  mkdirSync(join(h, "scripts/.archive"), { recursive: true });
  writeFileSync(join(h, "scripts/.archive/gone"), text("gone"));
  chmodSync(join(h, "scripts/.archive/gone"), 0o755);
  // A folder script: scripts/<name>/run, with helpers beside it.
  mkdirSync(join(r, ".factory/scripts/folder"), { recursive: true });
  writeFileSync(join(r, ".factory/scripts/folder/run"), text("folder"));
  chmodSync(join(r, ".factory/scripts/folder/run"), 0o755);

  const live = listScripts({ repo: r });
  expect(live.map((s) => [s.name, s.scope])).toEqual([["both", "repo"], ["folder", "repo"], ["only-global", "global"]]);
  expect(live[0].description).toBe("Repo.");
  expect(live[1].path.endsWith("folder/run")).toBe(true);
  expect(listScripts({ repo: r, all: true }).find((s) => s.name === "gone")).toMatchObject({ archived: true, scope: "global" });
  expect(findScript("gone", { repo: r })?.archived).toBe(true);
  expect(findScript("../x", { repo: r })).toBeNull();
});

test("validate: a bad header, a name mismatch, a non-executable file and a push in a read script", () => {
  const h = home();
  put(h, "good", text("good"));
  put(h, "nohdr", "#!/bin/sh\necho hi\n");
  put(h, "nokeys", text("nokeys", { drop: "usage" }));
  put(h, "named", text("other"));
  put(h, "badfx", text("badfx", { effects: "maybe" }));
  put(h, "plain", text("plain"), 0o644);
  put(h, "pushy", text("pushy", { body: "git push origin main" }));
  put(h, "wipe", text("wipe", { body: "rm -rf /" }));
  put(h, "writer", text("writer", { effects: "write", body: "git push origin feature" }));
  expect(errorsOf(h, "scripts/good")).toEqual([]);
  expect(errorsOf(h, "scripts/nohdr")[0]).toContain("factory-script");
  expect(errorsOf(h, "scripts/nokeys")).toEqual(["header: missing `usage`"]);
  expect(errorsOf(h, "scripts/named")).toEqual(['header: name "other" must match the file name "named"']);
  expect(errorsOf(h, "scripts/badfx")).toEqual(['header: effects must be read or write, not "maybe"']);
  expect(errorsOf(h, "scripts/plain")).toEqual(["file: not executable (chmod +x)"]);
  expect(errorsOf(h, "scripts/pushy")[0]).toContain("effects is read but the script does this");
  expect(errorsOf(h, "scripts/wipe")[0]).toContain("rm");
  expect(errorsOf(h, "scripts/writer")).toEqual([]);
});

test("factory script list and show, and factory validate, use the lead repo over the account", () => {
  const h = home();
  const r = repo();
  put(h, "both", text("both").replace("Shows things.", "Global."));
  put(join(r, ".factory"), "both", text("both").replace("Shows things.", "Repo."));
  put(join(r, ".factory"), "pushy", text("pushy", { body: "git push" }));
  main(["init", "--repo", "acme/api", "--path", r, "--name", "sc"], () => {});
  const out: string[] = [];
  const log = (s: string) => out.push(s);
  main(["script", "list", "--json", "--name", "sc"], log);
  const list = JSON.parse(out[0]);
  expect(list.map((s: any) => [s.name, s.scope])).toEqual([["both", "repo"], ["pushy", "repo"]]);
  out.length = 0;
  main(["script", "show", "both", "--name", "sc"], log);
  expect(out.join("\n")).toContain("description: Repo.");
  expect(() => main(["script", "show", "nope", "--name", "sc"], log)).toThrow('no script "nope"');
  const cwd = process.cwd();
  try {
    process.chdir(r);
    out.length = 0;
    expect(() => main(["validate", "--name", "sc"], log)).toThrow("have problems");
    expect(out.join("\n")).toMatch(/✗ .*scripts\/pushy\n\s+line \d+: effects is read/);
    expect(out.join("\n")).toMatch(/✓ .*scripts\/both/);
  } finally { process.chdir(cwd); }
});
