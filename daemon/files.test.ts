import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readWorktreeFile, worktreeFiles, writeIfChanged } from "./files.ts";
import { sh } from "./runner.ts";

test("writeIfChanged leaves a file alone when only generated_at differs", () => {
  const f = join(mkdtempSync(join(tmpdir(), "w-")), "status.json");
  expect(writeIfChanged(f, JSON.stringify({ generated_at: "2026-11-22T03:00:00Z", n: 1 }))).toBe(true);
  const before = statSync(f).mtimeMs;
  expect(writeIfChanged(f, JSON.stringify({ generated_at: "2026-11-22T03:00:05Z", n: 1 }))).toBe(false);
  expect(statSync(f).mtimeMs).toBe(before);
  expect(writeIfChanged(f, JSON.stringify({ generated_at: "2026-11-22T03:00:10Z", n: 2 }))).toBe(true);
  expect(JSON.parse(readFileSync(f, "utf8")).n).toBe(2);
});

test("the dock lists the worktree's files, tracked and new, and reads one inside it only", () => {
  const out = mkdtempSync(join(tmpdir(), "o-"));
  const wt = join(out, "wt");
  mkdirSync(join(wt, "src"), { recursive: true });
  for (const c of [["init", "-q"], ["config", "user.email", "a@b"], ["config", "user.name", "a"]]) expect(sh(["git", "-C", wt, ...c]).code).toBe(0);
  writeFileSync(join(wt, "src/a.ts"), "export const a = 1;\n");
  sh(["git", "-C", wt, "add", "."]);
  writeFileSync(join(wt, "new.md"), "# new\n");
  writeFileSync(join(wt, "bin.dat"), Buffer.from([1, 0, 2]));
  writeFileSync(join(out, "secret.txt"), "no");
  symlinkSync(join(out, "secret.txt"), join(wt, "link.txt"));
  expect(worktreeFiles(wt, sh).paths).toEqual(["bin.dat", "link.txt", "new.md", "src/a.ts"]);
  expect(readWorktreeFile(wt, "src/a.ts").text).toBe("export const a = 1;\n");
  expect(readWorktreeFile(wt, "bin.dat")).toMatchObject({ text: null, note: "bin.dat is a binary file." });
  for (const bad of ["../secret.txt", "/etc/passwd", "link.txt", "", "src"]) expect(() => readWorktreeFile(wt, bad)).toThrow();
});
