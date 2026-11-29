import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editorCommands, openArgv, pickEditor, setEditor } from "./editors.ts";
import { readAccount } from "./account.ts";

test("pickEditor: --in wins, then the default; neither lists the configured IDEs", () => {
  const a = { editors: { default: "zed", commands: { nvim: "kitty nvim" } } };
  expect(pickEditor("cursor", a).command).toBe("cursor");
  expect(pickEditor(undefined, a).name).toBe("zed");
  expect(() => pickEditor(undefined, {})).toThrow("code|cursor|zed|idea");
  expect(() => pickEditor("emacs", a)).toThrow("nvim");
  expect(editorCommands(a).nvim).toBe("kitty nvim");
});

test("openArgv: a folder, or a file at a line in each preset's own syntax", () => {
  expect(openArgv("code", "code", "/w")).toEqual(["code", "/w"]);
  expect(openArgv("code", "code", "/w/a.ts", 3)).toEqual(["code", "--goto", "/w/a.ts:3"]);
  expect(openArgv("zed", "zed", "/w/a.ts", 3)).toEqual(["zed", "/w/a.ts:3"]);
  expect(openArgv("idea", "idea", "/w/a.ts", 3)).toEqual(["idea", "--line", "3", "/w/a.ts"]);
});

test("setEditor keeps the file's other lines and replaces the editors block", () => {
  const file = join(mkdtempSync(join(tmpdir(), "ed-")), "config.yaml");
  writeFileSync(file, "# mine\nV2_UI: true # on\n");
  setEditor("default", ["cursor"], file);
  setEditor("command", ["zed", "zed", "--new"], file);
  expect(readFileSync(file, "utf8")).toContain("# mine\nV2_UI: true # on\n");
  expect(readAccount(file).editors).toEqual({ default: "cursor", commands: { zed: "zed --new" } });
  expect(() => setEditor("default", ["emacs"], file)).toThrow();
});
