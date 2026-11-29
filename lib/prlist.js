// The Pull requests page's model (ticket #10018): status.json's `prs` (the data layer, lib/prs.js)
// folded by fromStatus into the rows the page lists; fixtures/acme-api/prs.json follows the row shape.
// Pure, no Herdr imports, so the page, the sidebar's badge and `node --test` share it.

export const STATES = ["open", "draft", "conflict"];
export const CI = ["pass", "fail", "running", "none"];
export const GROUPS = [["authored", "Authored"], ["review", "Review requested"], ["other", "Others"]];
export const CHIPS = ["Needs you", "CI failing", "Has ticket", "Drafts"];
export const SORTS = ["Updated", "Size", "Ticket"];
export const TABS = ["Summary", "Timeline"];

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isStr = (v) => typeof v === "string" && v.length > 0;
const isInt = (v) => Number.isInteger(v) && v >= 0;
const isTime = (v) => isStr(v) && !Number.isNaN(Date.parse(v));

function pr(p, i, errors) {
  const bad = (m) => errors.push(`prs[${i}].${m}`);
  if (!isObj(p)) return errors.push(`prs[${i}]: not an object`);
  if (!isStr(p.repo)) bad("repo: needs the slug (acme/api)");
  if (!Number.isInteger(p.number)) bad("number: needs an integer");
  if (!isStr(p.title)) bad("title: needs text");
  if (!isStr(p.author)) bad("author: needs text");
  if (!STATES.includes(p.state)) bad(`state: needs ${STATES.join("|")}`);
  if (!CI.includes(p.ci)) bad(`ci: needs ${CI.join("|")}`);
  if (!GROUPS.some(([k]) => k === p.group)) bad(`group: needs ${GROUPS.map(([k]) => k).join("|")}`);
  if (p.ticket != null && !Number.isInteger(p.ticket)) bad("ticket: needs a ticket id or null");
  if (!Array.isArray(p.labels) || !p.labels.every(isStr)) bad("labels: needs [text]");
  if (!isTime(p.created_at) || !isTime(p.updated_at)) bad("created_at, updated_at: need ISO times");
  if (p.ready != null && !(isObj(p.ready) && isInt(p.ready.passed) && isInt(p.ready.total))) bad("ready: needs {passed, total} or null");
  if (!isInt(p.additions) || !isInt(p.deletions) || !isInt(p.files)) bad("additions, deletions, files: need counts");
  if (!isStr(p.head)) bad("head: needs the branch name");
  if (p.body != null && typeof p.body !== "string") bad("body: needs text or null");
  if (!Array.isArray(p.timeline) || !p.timeline.every((e) => isObj(e) && isTime(e.at) && isStr(e.text) && ["ok", "bad", "info"].includes(e.kind))) bad("timeline: needs [{at, kind: ok|bad|info, text}]");
}

// One line per problem; [] means valid.
export function validatePrs(doc) {
  if (!isObj(doc)) return ["prs.json: not a JSON object"];
  const errors = [];
  if (doc.version !== 1) errors.push(`version: expected 1, got ${JSON.stringify(doc.version)}`);
  if (!Array.isArray(doc.prs)) errors.push("prs: needs an array");
  else {
    doc.prs.forEach((p, i) => pr(p, i, errors));
    const keys = doc.prs.map((p) => `${p?.repo}#${p?.number}`);
    const dup = keys.find((k, i) => keys.indexOf(k) !== i);
    if (dup) errors.push(`prs: ${dup} appears twice`);
  }
  return errors;
}

// The file's text to { doc, error, missing }; no file is not an error, the data layer hasn't written one.
export function parsePrs(text) {
  if (text == null) return { doc: null, error: null, missing: true };
  try {
    const doc = JSON.parse(text);
    const errors = validatePrs(doc);
    return errors.length ? { doc: null, error: `prs.json: ${errors[0]}`, missing: false } : { doc, error: null, missing: false };
  } catch (e) {
    return { doc: null, error: `prs.json: ${e.message}`, missing: false };
  }
}

export const key = (p) => `${p.repo}#${p.number}`;
export const size = (p) => p.additions + p.deletions;
export const readyToMerge = (p) => p.state === "open" && p.ci !== "fail" && (p.review === "approved" || (!!p.ready && p.ready.passed === p.ready.total));

// What waits on you: failing CI, a review asked of you, or a PR ready to merge.
export const needsYou = (p) => p.ci === "fail" || p.group === "review" || p.review === "changes_requested" || readyToMerge(p);

// The sidebar badge: open PRs that need you.
export const badgeCount = (doc) => (doc?.prs ?? []).filter(needsYou).length;

const CHIP_TEST = {
  "Needs you": needsYou,
  "CI failing": (p) => p.ci === "fail",
  "Has ticket": (p) => p.ticket != null,
  Drafts: (p) => p.state === "draft",
};

// Search matches the title, #number, author and labels; `label:bug` matches labels only.
export function matches(p, q, chips) {
  const s = (q ?? "").trim().toLowerCase();
  if (s) {
    const m = s.match(/^label:(.*)$/);
    const hay = m ? p.labels.join(" ") : `${p.title} #${p.number} ${p.author} ${p.labels.join(" ")}`;
    if (!hay.toLowerCase().includes(m ? m[1].trim() : s)) return false;
  }
  return [...(chips ?? [])].every((c) => CHIP_TEST[c]?.(p) ?? true);
}

const SORT = {
  Updated: (a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at),
  Size: (a, b) => size(b) - size(a),
  Ticket: (a, b) => (b.ticket ?? -1) - (a.ticket ?? -1),
};

// The list: PRs that pass search and chips, grouped Authored / Review requested / Others, each
// group sorted. `all` is that order, the one j and k walk.
export function shapePrs(doc, { q = "", chips = [], sort = "Updated" } = {}) {
  const kept = (doc?.prs ?? []).filter((p) => matches(p, q, chips));
  const groups = GROUPS.map(([k, title]) => ({ key: k, title, prs: kept.filter((p) => p.group === k).sort(SORT[sort] ?? SORT.Updated) })).filter((g) => g.prs.length);
  return { groups, all: groups.flatMap((g) => g.prs) };
}

export function age(iso, now = Date.now()) {
  const m = Math.max(0, Math.round((now - Date.parse(iso)) / 60000));
  return m < 60 ? `${m}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
}

export const ciText = (p) => ({ pass: "All checks passed", fail: "A check is failing", running: "Checks running", none: "No checks" }[p.ci]);
export const ciMark = (p) => ({ pass: "✓", fail: "✗", running: "●", none: "–" }[p.ci]);

// The Summary tab's lines: Ready rules, labels and the description, as Markdown for TextView.
export function summaryText(p) {
  const out = [];
  if (p.ready) out.push(`**Ready rules** · ${p.ready.passed} of ${p.ready.total}`);
  out.push(`**Labels** ${p.labels.length ? p.labels.map((l) => `\`${l}\``).join(" ") : "none"}`);
  out.push(p.body?.trim() || "No description.");
  return out.join("\n\n");
}

// The Timeline tab: newest first, one row each.
export const timelineRows = (p, now = Date.now()) =>
  [...p.timeline].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).map((e) => ({ age: age(e.at, now), kind: e.kind, text: e.text }));

// status.json's prs (lib/prs.js's shape) as page rows. The data layer has no created time, body or
// events, so the Timeline lists what it does know: checks, review, ready rules and the ticket.
export function fromStatus(prs) {
  return (prs ?? []).map((p) => {
    const at = p.updated_at ?? new Date(0).toISOString();
    const ev = [
      [p.ci === "fail" ? "bad" : p.ci === "pass" ? "ok" : "info", `**checks** ${ciText(p).toLowerCase()}${p.ci_fail ? `: ${p.ci_fail}` : ""}`],
      ...(p.review ? [[p.review === "approved" ? "ok" : p.review === "changes_requested" ? "bad" : "info", `**review** ${p.review.replace("_", " ")}`]] : []),
      ...(p.ready === "failing" ? [["bad", "**ready rules** not all met"]] : []),
      ...(p.ticket != null ? [["info", `**factory** ticket #${p.ticket}`]] : []),
    ];
    return {
      repo: p.repo, number: p.number, title: p.title, url: p.url, author: p.author ?? "unknown",
      state: p.draft ? "draft" : "open", ci: p.ci, group: "authored", ticket: p.ticket ?? null,
      labels: p.labels ?? [], created_at: at, updated_at: at, ready: null, review: p.review ?? null,
      additions: p.additions, deletions: p.deletions, files: p.files, head: p.branch ?? "",
      body: p.closes?.length ? `Closes ${p.closes.map((n) => `#${n}`).join(", ")}` : null,
      timeline: ev.map(([kind, text]) => ({ at, kind, text })),
    };
  });
}
