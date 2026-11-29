// The window's one scope. The rail picks a factory or All factories (the PICK shared key); a
// factory with more than one repo adds one repo filter under its name (REPO, per factory).
// Every page reads the scope from here: the sidebar list, Tickets, Reviews, Metrics, Repo config
// and Blueprint. Pure, no Herdr imports: lib/store.js reads the keys, `node --test` checks this.
import { ticketRepos } from "./model.js";
import { allScope } from "./sidebar.js";

export const PICK = "factory.sidebar.repo"; // { all: true } for All factories, else the shown factory
export const REPO = "factory.sidebar.subrepo"; // { [factory name]: a repo slug }, absent for all repos

// Pages that can't merge across factories: they ask which one (the menu says "pick one").
export const PICK_ONE = ["blueprint", "repo-config"];
export const needsOne = (pageId, all) => !!all && PICK_ONE.includes(pageId);

export const isAll = (pick) => !!pick?.all;

// The repo filter's choices: every repo of a factory with more than one, else none (no filter to show).
export const repoChoices = (slugs) => ((slugs ?? []).length > 1 ? [...slugs] : []);

// The stored repo for a factory while it is still one of its repos, else null (all repos).
// Under All factories there is no repo filter.
export function repoOf(stored, name, slugs, all = false) {
  const slug = stored?.[name] ?? null;
  return !all && slug && repoChoices(slugs).includes(slug) ? slug : null;
}

// `stored` with one factory's filter set; null (all repos) removes it.
export function withRepo(stored, name, slug) {
  const { [name]: _gone, ...rest } = stored ?? {};
  return slug ? { ...rest, [name]: slug } : rest;
}

// A status with only the tickets that work in `repo` (a slug, or null for every repo).
export function inRepo(s, repo) {
  if (!repo || !s) return s;
  const lead = s.factory?.repo ?? "";
  return { ...s, tickets: (s.tickets ?? []).filter((t) => ticketRepos(t, lead).some((r) => r.slug === repo)) };
}

// The status a page lists tickets from: every factory merged under All (each ticket marked with
// its factory), else the shown factory's, narrowed to the repo filter. `every`: allFactories().
export function scopeStatus({ all, s, every, repo }) {
  return all ? allScope(every) : inRepo(s, repo);
}

// The Pick a factory page's buttons: one per factory on the rail.
export const pickChoices = (rows) => rows.map((r) => ({ name: r.name, sub: r.repos?.length ? r.repos.join(" · ") : "" }));

// Reviews of every factory as one doc, each PR marked with its factory. `parts`: [{ factory, doc }]
// (a factory with no reviews.json has doc null). A PR two factories share (the same repo#number)
// shows once, under the first. null when no factory has a doc.
export function mergeReviews(parts) {
  const have = parts.filter((p) => p.doc);
  if (!have.length) return null;
  const seen = new Set();
  const prs = [];
  for (const { factory, doc } of have) {
    for (const p of doc.prs ?? []) {
      const k = `${p.repo}#${p.number}`;
      if (seen.has(k)) continue;
      seen.add(k);
      prs.push({ ...p, factory });
    }
  }
  return { ...have[0].doc, prs };
}
