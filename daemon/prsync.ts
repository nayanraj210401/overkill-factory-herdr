// The PR and issue data layer's daemon half: once a minute, each repo's open PRs (yours or the
// factory's) and issues assigned to you, read with gh and kept in meta; status.json carries them
// (lib/prs.js links them to tickets at every write). A repo that fails keeps its last rows.
import type { Database } from "bun:sqlite";
import { getMeta, setMeta } from "./db.ts";
import { login } from "./intake.ts";
import type { Run } from "./runner.ts";
import { ISSUE_FIELDS, ISSUE_LIMIT, PR_FIELDS, PR_LIMIT, newest, shapeIssue, shapePr, wanted } from "../lib/prs.js";

type Kept = { at: string; prs: any[]; issues: any[] };

export const readPrSync = (db: Database): Kept | null => {
  try { return JSON.parse(getMeta(db, "prsync") ?? "null"); } catch { return null; }
};

const list = (run: Run, argv: string[]) => {
  const r = run(argv);
  if (r.code !== 0) throw new Error(`${argv.slice(0, 3).join(" ")} failed: ${r.out.slice(0, 200)}`);
  return JSON.parse(r.out) as any[];
};

// Call outside change(): gh runs unlocked and only the one meta write touches the database.
export function syncPrs(db: Database, o: { repos: { slug: string }[]; run: Run; now: string; log?: (s: string) => void }) {
  const me = login(db, o.run, "me");
  const before = readPrSync(db);
  const slugs = new Set(o.repos.map((r) => r.slug));
  // Rows of a repo that can't be read now stay as they were; a repo no longer listed drops out.
  let prs = (before?.prs ?? []).filter((p) => slugs.has(p.repo));
  let issues = (before?.issues ?? []).filter((i) => slugs.has(i.repo));
  for (const { slug } of o.repos) {
    try {
      const got = list(o.run, ["gh", "pr", "list", "--repo", slug, "--state", "open", "--limit", "100", "--json", PR_FIELDS])
        .filter((p) => wanted(p, me)).map((p) => shapePr(p, slug));
      prs = [...prs.filter((p) => p.repo !== slug), ...got];
    } catch (e) { o.log?.(`factory: ${slug}: reading PRs: ${(e as Error).message}`); }
    try {
      const got = list(o.run, ["gh", "issue", "list", "--repo", slug, "--state", "open", "--assignee", "@me", "--limit", "100", "--json", ISSUE_FIELDS])
        .map((i) => shapeIssue(i, slug));
      issues = [...issues.filter((i) => i.repo !== slug), ...got];
    } catch (e) { o.log?.(`factory: ${slug}: reading issues: ${(e as Error).message}`); }
  }
  setMeta(db, "prsync", JSON.stringify({ at: o.now, prs: newest(prs, PR_LIMIT), issues: newest(issues, ISSUE_LIMIT) }));
}
