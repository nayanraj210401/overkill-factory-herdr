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
// id `factory new` printed. "Hand it to the factory" is Talk it through plus a hand-off note (--note outweighs the
// prompts in every brief); it relies on the triager honouring that note.
export const HANDOFF_NOTE = "Hand-off: decide by sensible defaults; do not interview the owner; ask only real product decisions";
export const DRAFT_PATHS = [
  { id: "talk", label: "Talk it through", blurb: "Interview with triage: the idea or bug, and what done means.", tag: "default",
    tip: "factory new, then factory groom: the triage agent starts in its own terminal." },
  { id: "groomed", label: "Already groomed", blurb: "Paste the ticket, pick a blueprint, skip the interview.", tag: "skips triage",
    tip: "factory new --blueprint … --start: skips triage." },
  { id: "auto", label: "Hand it to the factory", blurb: "Go ahead and handle everything: triage decides by sensible defaults and only asks real product decisions.", tag: "autopilot",
    tip: "factory new --note (hand-off), then factory groom." },
];

// What a path runs for this goal and blueprint. { error } when there is nothing to run.
export function draftRun(path, goal, bp = null) {
  const text = String(goal ?? "").trim();
  if (!text) return { error: "Describe the goal first" };
  if (path === "groomed") return { steps: [["new", text, ...(bp ? ["--blueprint", bp] : []), "--start"]], done: "Ticket started" };
  if (path === "auto") return { steps: [["new", text, "--note", HANDOFF_NOTE], ["groom", "@id"]], done: "Handed to the factory; triage decides by defaults" };
  return { steps: [["new", text], ["groom", "@id"]], done: "Ticket added; triage started, answer it in its terminal" };
}

// Blueprints to offer as chips: the ones triage can pick (names from blueprints.json).
export const draftBlueprints = (names) => (names ?? []).filter((n) => n !== "maintenance" && n !== "factory");
