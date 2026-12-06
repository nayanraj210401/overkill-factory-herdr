// The blank new-ticket view's draft (docs prototype "1 New · blank"): a ticket that lives only in this window
// until the person acts. The daemon has no empty ticket, so the draft is shared state, { [factory root]: draft },
// shown selected in the sidebar's Drafts group; nothing reaches the daemon until a path runs. Pure, so it's tested.

export const DRAFT_KEY = "factory.draft";
export const DRAFT_ID = "draft"; // the picked "ticket" while the draft page shows (lib/store.js pickTicket)

// This factory's draft, or null.
export const draftOf = (map, root) => (map && root != null ? map[root] ?? null : null);
// The map with this factory's draft set (or removed with null); null once no factory has one.
export function withDraft(map, root, draft) {
  const next = { ...(map ?? {}) };
  if (draft) next[root] = draft; else delete next[root];
  return Object.keys(next).length ? next : null;
}
export const blankDraft = () => ({ path: null, bp: null });

// The sidebar's Drafts row for the draft (lib/sidebar.js sidebarView puts it first).
export const draftRow = () => ({ key: "t-draft", kind: "draft", ticket: DRAFT_ID, factory: null, agent: null, title: "New ticket", untitled: true,
  sub: "interview · nothing running", age: null, since: null, terminal: null, idle: false });

// The id `factory new` prints ("#10071 Title added; the triage agent grooms it"), or null.
export const newTicketId = (out) => Number(String(out ?? "").match(/#(\d+)/)?.[1]) || null;

// The two paths out of a blank draft, each an existing command. `steps` run in order; "@id" stands for the
// id `factory new` printed. "Hand it to the factory" is not a third path: `factory new` alone queues a grooming
// ticket the daemon starts on its own tick, which is what Talk it through's `factory groom` does at once.
export const DRAFT_PATHS = [
  { id: "talk", label: "Talk it through", blurb: "Triage reads the ticket and the code and asks only what it can't settle, in its terminal.", tag: "default",
    tip: "factory new, then factory groom: the triage agent starts in its own terminal." },
  { id: "groomed", label: "Already groomed", blurb: "Paste the ticket, pick a blueprint, skip the interview.", tag: "skips triage",
    tip: "factory new --blueprint … --start: skips triage." },
];

// What a path runs for this goal and blueprint. { error } when there is nothing to run.
export function draftRun(path, goal, bp = null) {
  const text = String(goal ?? "").trim();
  if (!text) return { error: "Describe the goal first" };
  if (path === "groomed") return { steps: [["new", text, ...(bp ? ["--blueprint", bp] : []), "--start"]], done: "Ticket started" };
  return { steps: [["new", text], ["groom", "@id"]], done: "Ticket added; triage started, answer it in its terminal" };
}

// Blueprints to offer as chips: the ones triage can pick (names from blueprints.json).
export const draftBlueprints = (names) => (names ?? []).filter((n) => n !== "maintenance" && n !== "factory");
