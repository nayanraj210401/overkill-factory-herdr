// The Config page's Settings tab as data: sections of rows, each row one control. The view
// (mods/factory-config) only draws it, so a new setting is a new entry here and no layout work.
// Pure (no herdr import), so tests/settings.test.mjs runs it.
//
// Row: { key, title, desc, type, child?, restart? }
//   type "switch"  an on/off pill; the view reads and writes `key`
//   type "seg"     a segmented control of `options` (strings); the view holds the chosen one
//   type "radio"   a list of options ({ label, sub, on }), the `on` one marked "default"
//   type "paths"   a read-only list of options ({ label, sub, on }), the `on` one marked "in use"
//   child          drawn indented under the row above it
//   restart        shows a "needs restart" chip
// Section: { id, title, hint, rows, foot? }  (foot: a dim line under the section's card)

export const SETTINGS = [
  { id: "interface", title: "Interface", hint: "Switches kept in config.yaml", rows: [
    { key: "V2_UI", title: "New UI", type: "switch", desc: "The new Ticket, Blueprint and Chat pages. Off keeps the current pages." },
    { key: "V2_SIDEBAR", title: "New sidebar", type: "switch", child: true, desc: "Working and Settled pinned to the bottom and foldable, stage bars, CI dots. Off keeps the current sidebar." },
  ] },
  { id: "ticket-leads", title: "Ticket leads", hint: "Set in the lead repo's .factory/factory.yaml",
    foot: "Store: SQLite (WAL), ~/.factory/<factory>/factory.db. There is no PostgreSQL backend; see docs/setup.md, Database.",
    rows: [
      { key: "ticket_lead.enabled", title: "Ticket leads", type: "switch", desc: "A lead unsticks a ticket whose agent went idle. Off by default." },
    ] },
  { id: "scripts", title: "Scripts", hint: "Set in the lead repo's .factory/factory.yaml", rows: [
    { key: "scripts.auto_create", title: "Auto-create scripts", type: "seg", options: ["off", "read", "all"], desc: "Which scripts the learner may build without asking you. read: read-only scripts; all: any script; off: ask for every one." },
  ] },
  { id: "editors", title: "Editors", hint: "Open in editor, ⌘O", rows: [
    { key: "editors", title: "Default editor", type: "radio", desc: "Click one to make it the default. Change a command: factory config editor command <ide> <cmd>" },
  ] },
  { id: "claude", title: "Claude Code", hint: "Every session runs the one marked in use", rows: [
    { key: "claude", title: "Installed binaries", type: "paths", desc: "claude.path in config.yaml, else the newest found. Ask Overwatch to use another." },
  ] },
];

const hay = (r) => `${r.title} ${r.key} ${r.desc}`.toLowerCase();

// The rows of a section that match the search (every row for an empty query).
export function matchRows(section, query = "") {
  const q = query.trim().toLowerCase();
  return q ? section.rows.filter((r) => hay(r).includes(q)) : section.rows;
}

// What the right side shows: sections narrowed to `sec` ("all" or a section id), their rows
// narrowed to the search, and sections left with no rows dropped.
export function visibleSections(schema, { sec = "all", query = "" } = {}) {
  return schema.filter((s) => sec === "all" || s.id === sec)
    .map((s) => ({ ...s, rows: matchRows(s, query) }))
    .filter((s) => s.rows.length);
}

// The left nav: All settings, then one entry per section, each with its row count. While a
// search is on the count is the matching rows, so the nav says where the hits are.
export function navItems(schema, query = "") {
  const items = schema.map((s) => ({ id: s.id, title: s.title, count: matchRows(s, query).length }));
  return [{ id: "all", title: "All settings", count: items.reduce((n, i) => n + i.count, 0) }, ...items];
}

// `factory config editors --json` ({ default, commands }) → the radio's options.
export const editorOptions = (e) => Object.entries(e?.commands ?? {}).map(([name, cmd]) => ({ value: name, label: name, sub: cmd, on: name === e.default }));

// status.json's claude block ({ path, found: [{ path, version }] }) → the paths list's options.
export const claudeOptions = (c) => (c?.found ?? []).map((f) => ({ label: f.path, sub: f.version ?? "?", on: f.path === c.path }));

// The chip a pending note ends with: its status word and whether it still waits (amber) or is done.
export const noteStatus = (n) => (n.ticket ? { text: `about #${n.ticket}`, open: true } : n.delivered ? { text: "delivered", open: false } : { text: "waiting", open: true });
