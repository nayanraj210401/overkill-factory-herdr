import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { fakeFor } from "./fake-gpui.mjs";

// The V2 Ticket page's real render() for a watched PR (mods/factory-ticket/babysit.js) against tests/fake-gpui.mjs,
// on the four sample tickets 10004..10007 (watch, round, ask, away).
const FAKE = pathToFileURL("tests/fake-gpui.mjs").href;
const LIB = pathToFileURL("lib/").href;
const EMPTY = `data:text/javascript,${encodeURIComponent("export default null;")}`;
registerHooks({
  resolve(spec, ctx, next) {
    if (fakeFor(spec)) return { url: fakeFor(spec), shortCircuit: true };
    if (spec === "./sample.js" || spec === "./sample-reviews.js" || spec === "./sample-prs.js" || spec === "./lib/cli.js") return { url: EMPTY, shortCircuit: true };
    if (spec.startsWith("./lib/") && ctx.parentURL?.includes("/mods/")) return next(new URL(spec.slice(6), LIB).href, ctx);
    if (spec === "./chat/host.js" && ctx.parentURL?.includes("/mods/factory-ticket/")) return next(pathToFileURL("mods/factory-chat/chat/host.js").href, ctx);
    if (spec === "../lib/cli.js") return { url: EMPTY, shortCircuit: true };
    if (spec.startsWith("../lib/") && ctx.parentURL?.includes("/mods/")) return next(new URL(spec.slice(7), LIB).href, ctx);
    return next(spec, ctx);
  },
});

const { fake, cx, find, text } = await import(FAKE);
const { TicketV2 } = await import("../mods/factory-ticket/v2.js");

const status = JSON.parse(readFileSync("fixtures/acme-api/status.json", "utf8"));
const dir = (id) => `fixtures/acme-api/tickets/${id}`;
const files = (id) => Object.fromEntries(["STATUS.md", "SLICES.md", "EVIDENCE.md", "GATES.md", "PR.md", "REVIEW-ROUND-1.md"].map((f) => {
  try { return [f, readFileSync(`${dir(id)}/${f}`, "utf8")]; } catch { return [f, null]; }
}));
function draw(ticket, tab, { source = "fixture", extra = {}, prep = () => {}, sx = {}, mem = null, rows = null } = {}) {
  const s = { ...structuredClone(status), source, ui: { v2: true }, ...sx };
  fake.status = s;
  const v2 = new TicketV2();
  v2.init();
  if (mem) v2.memory = mem;
  prep(v2);
  const page = { files: { ...files(ticket.id), ...extra }, runTab: tab, handle: cx.focus_handle(), refresh() {} };
  if (rows) { v2.render(page, ticket, s, cx); v2.chat.rows = rows; } // the host reads the sessions on its first frame; give it its rows after
  const tree = v2.render(page, ticket, s, cx);
  const all = find(tree, () => true);
  return { v2, all, ids: new Set(all.map(({ n }) => n.calls.id?.[0]).filter(Boolean)), words: all.map(({ n }) => text(n)).join("\n") };
}
const t = (id, o = {}) => ({ ...structuredClone(status.tickets.find((x) => x.id === id)), ...o });
const WATCH = 10004, ROUND = 10005, ASK = 10006, AWAY = 10007;

test("watch: the banner, the head chip and the watching row; no round card, no escalation", () => {
  const { ids, words } = draw(t(WATCH), null);
  assert.match(words, /Nothing is running · watching PR #512\s+checked .*CI green.*no review comments yet.*the merge is yours/);
  assert.match(words, /PR\s+#512 · watched · CI green/);
  assert.match(words, /Watching PR #512\./);
  assert.ok(ids.has("your-move"), "the merge card stays");
  for (const id of ["bs-round", "bs-move", "st-bs-tag"]) assert.ok(!ids.has(id), id);
});

test("round: fixing banner, the strip tag, the round card, no Your move", () => {
  const { ids, words } = draw(t(ROUND), null);
  assert.match(words, /Babysitter is fixing 2 comments/);
  assert.match(words, /↺ review round 1 · babysitter/);
  for (const id of ["bs-round", "bs-c-1", "bs-c-2", "bs-c-3", "bs-round-file"]) assert.ok(ids.has(id), id);
  assert.match(words, /“This should read the owner note/);
  assert.match(words, /daemon\/split\.ts:14/);
  assert.match(words, /decided by babysitter · ● fixing/);
  assert.match(words, /handed round 1 to the babysitter/, "said only because a journal row says it");
  for (const id of ["bs-move", "your-move"]) assert.ok(!ids.has(id), id);
});

test("ask: only the escalation gets Your move, with two options, a box and Answer & continue", () => {
  const { ids, words } = draw(t(ASK), null);
  assert.match(words, /A review comment needs you/);
  for (const id of ["bs-move", "bs-opt-1", "bs-opt-2", "bs-answer", "bs-answer-box"]) assert.ok(ids.has(id), id);
  assert.ok(!ids.has("your-move"), "the merge card waits until the comment is settled");
  assert.match(words, /Push back/);
  assert.match(words, /Do it in this PR/);
  assert.match(words, /decided by babysitter · \? needs you/);
});

test("ask: Answer & continue runs `factory label` for the picked option, then `factory msg` with the box", async () => {
  const ran = [];
  const { v2, all } = draw(t(ASK), null, { source: "daemon", prep: (v) => { v.cli = async (args) => { ran.push(args); return { code: 0, stdout: "", stderr: "" }; }; v.bsPick = 2; } });
  v2.bsInput.value = () => "yes, but only for new tickets";
  const btn = all.find(({ n }) => n.calls.id?.[0] === "bs-answer").n;
  btn.calls.on_click[0]({}, cx);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(ran, [["label", "10006", "C3", "fix"], ["msg", "10006", "Re C3 (prompts/groom.md:12): yes, but only for new tickets"]]);
});

test("away: the settled banner, the Away row with the agreement and Correct it", async () => {
  const { ids, words, all } = draw(t(AWAY), null);
  assert.match(words, /Round 1 settled · watching PR #515/);
  assert.match(words, /Away: pushed back on prompts\/groom\.md:12/);
  assert.match(words, /your past verdicts agree 91% \(needs 85%\)/);
  assert.ok(ids.has("bs-3-fix") || [...ids].some((i) => /^bs-\d+-fix$/.test(i)), "Correct it");
  assert.match(words, /Correct it/);
  assert.ok(ids.has("your-move"), "the merge is still yours");
  assert.ok(!ids.has("st-bs-tag"), "the round is closed");
  const ran = [];
  const d = draw(t(AWAY), null, { source: "daemon", prep: (v) => { v.cli = async (args) => { ran.push(args); return { code: 0, stdout: "", stderr: "" }; }; } });
  d.all.find(({ n }) => /^bs-\d+-fix$/.test(n.calls.id?.[0] ?? "")).n.calls.on_click[0]({}, cx);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(ran, [["label", "10007", "C3", "fix"]]);
});

test("after a correction the row says you set it, and the Away row is gone", () => {
  const x = t(AWAY);
  x.round.away_pushbacks = 0;
  Object.assign(x.round.comments[2], { verdict: "fix", decided_by: "you", state: "fixing" });
  const { words } = draw(x, null);
  assert.match(words, /You set C3 on prompts\/groom\.md:12 to fix/);
  assert.doesNotMatch(words, /Away: pushed back/);
});

test("the run panel: PR · review replaces Brief, with the watch, the round and who decides", () => {
  const { ids, words } = draw(t(ROUND), "brief");
  assert.match(words, /PR · review/);
  for (const id of ["bs-pr", "bs-watch", "bs-rounds", "bs-who", "bs-round"]) assert.ok(ids.has(id), id);
  assert.match(words, /watched by the daemon/i);
  assert.match(words, /away\.min_agreement/);
  assert.doesNotMatch(words, /review\.min_agreement/);
  assert.doesNotMatch(draw(t(412), null).words, /PR · review/, "other tickets keep Brief");
});

test("Memory: Your review verdicts only when the round carries the agreement", () => {
  assert.match(draw(t(ROUND), "memory").words, /Your review verdicts[\s\S]*91%/);
  const x = t(ROUND); delete x.round.agreement;
  assert.doesNotMatch(draw(x, "memory").words, /Your review verdicts/);
});

test("Sessions: the babysitter row comes from the real sessions rows", async () => {
  const cli = await import("../lib/samplecli.js");
  const rows = JSON.parse((await cli.sampleCli(["sessions", String(ROUND), "--json"], async (rel) => readFileSync(`fixtures/acme-api/${rel}`, "utf8"), "/r")).stdout);
  const { ids, words } = draw(t(ROUND), "sessions", { rows });
  assert.match(words, /babysitter · babysit/);
  assert.match(words, /global agent/);
  assert.ok(ids.size > 0);
});

test("Budget card: the round line shows only with a round budget, in the open detail", () => {
  const open = (x) => draw(x, "brief", { prep: (v) => { v.budOpen = true; } });
  assert.match(open(t(ROUND)).words, /Review round[\s\S]*review\.round_budget[\s\S]*babysitter · round 1/);
  const x = t(ROUND); delete x.round.budget;
  assert.doesNotMatch(open(x).words, /review\.round_budget/);
});

test("Activity: the round's opening is a daemon row", () => {
  const { words } = draw(t(ROUND), "activity");
  assert.match(words, /opened review round 1 \(3 comments\)/);
});

test("a peer-review ticket and a ticket with no watched PR keep their own pages", () => {
  const a = draw(t(10003), null).ids;
  assert.ok(!a.has("bs-round") && !a.has("st-bs-tag"));
  assert.ok(!draw(t(412), null).words.includes("watching PR"));
});
