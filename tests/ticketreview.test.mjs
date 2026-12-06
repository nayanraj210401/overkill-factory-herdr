import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { fakeFor } from "./fake-gpui.mjs";
import { validateReviews } from "../lib/reviews.js";
import { isReviewTicket, reviewKeyOf, reviewEntry, reviewState, reviewStages, reviewBanner, reviewBudget, fitRows, reviewMove, intakeRows, findingRows, droppedRows, levelOf, levelNote, reviewLine, reviewRowTitle, reviewChips, prFacts, changedFiles, REVIEW_RUN_TABS } from "../lib/ticketreview.js";
import { sidebarView, rowTitle } from "../lib/sidebar.js";

const status = JSON.parse(readFileSync("fixtures/acme-api/status.json", "utf8"));
const reviews = JSON.parse(readFileSync("fixtures/acme-api/reviews.json", "utf8"));
const bps = JSON.parse(readFileSync("fixtures/acme-api/blueprints.json", "utf8")).blueprints;
const tk = (id) => status.tickets.find((t) => t.id === id);
const [QUEUED, WORKING, READY] = [tk(10001), tk(10002), tk(10003)];

test("the sample's reviews.json holds the contract, and each review ticket's PR names its ticket", () => {
  assert.deepEqual(validateReviews(reviews), []);
  assert.deepEqual([10001, 10002, 10003].map((id) => reviewEntry(tk(id), reviews).number), [612, 618, 605]);
});

test("detection: an entry that names the ticket, else the peer-review blueprint; an ordinary ticket is not one", () => {
  for (const t of [QUEUED, WORKING, READY]) assert.equal(isReviewTicket(t, reviews), true);
  assert.equal(isReviewTicket(tk(412), reviews), false);
  assert.equal(isReviewTicket(tk(409), null), false);
  // no reviews.json yet: the blueprint is enough; a rule that picks another blueprint needs the entry
  assert.equal(isReviewTicket(READY, null), true);
  const other = { ...READY, blueprint: "peer-review-deep" };
  assert.equal(isReviewTicket(other, null), true);
  assert.equal(isReviewTicket({ ...READY, blueprint: "deep" }, null), false);
  assert.equal(isReviewTicket({ ...READY, blueprint: "deep" }, reviews), true);
  assert.deepEqual(reviewKeyOf(READY), { slug: "acme/api", number: 605, title: "Retry failed webhook deliveries" });
  assert.equal(reviewKeyOf(tk(412)), null);
});

test("state: queued, working, ready, stopped, ended", () => {
  assert.deepEqual([QUEUED, WORKING, READY].map(reviewState), ["queued", "working", "ready"]);
  assert.equal(reviewState({ ...WORKING, state: "parked", needs: { kind: "parked", text: "x" } }), "stopped");
  assert.equal(reviewState({ ...READY, state: "closed" }), "ended");
});

test("strip: the blueprint's stages, then Submit · you, which is the end only once the review is ready", () => {
  const bp = bps.find((b) => b.name === "peer-review");
  const names = (rows) => rows.map((r) => `${r.name}:${r.state}`).join(" ");
  assert.equal(names(reviewStages(bp, "queued", null)), "prep:todo story:todo review:todo verify:todo post:todo Submit · you:todo");
  assert.equal(names(reviewStages(bp, "working", "verify")), "prep:done story:done review:done verify:now post:todo Submit · you:todo");
  assert.equal(names(reviewStages(bp, "ready", "post")), "prep:done story:done review:done verify:done post:done Submit · you:you");
  assert.equal(names(reviewStages(null, "stopped", "review")), "prep:done story:done review:park verify:todo post:todo Submit · you:todo");
  assert.match(reviewStages(bp, "queued", null).at(-1).tip, /no human gate/);
  for (const r of reviewStages(bp, "ready", "post")) assert.ok(!/groom|interview|brief|memory/i.test(r.name));
});

test("banner: the over-limit line names what is short, working names the stage and tokens, ready says it waits", () => {
  const q = reviewBanner(QUEUED, reviewEntry(QUEUED, reviews), "queued");
  assert.equal(q.head, "Waiting for you to start");
  assert.match(q.rest, /Does not fit the 5-hour window: short by 40k/);
  assert.equal(q.tone, "ask");
  const w = reviewBanner(WORKING, reviewEntry(WORKING, reviews), "working");
  assert.equal(w.head, "peer-reviewer is working");
  assert.equal(w.rest, "verify · 101k of 440k tokens");
  const r = reviewBanner(READY, reviewEntry(READY, reviews), "ready");
  assert.equal(r.head, "Nothing is running · your review is waiting");
  assert.equal(r.rest, "pending on GitHub, only you can see it · verdict Request changes · risk high");
  // a PR with nothing drafted says so, never "pending"
  assert.match(reviewBanner(READY, { ...reviewEntry(READY, reviews), pending_review: false }, "ready").rest, /^no pending review on GitHub yet/);
  assert.equal(reviewBanner(WORKING, null, "stopped"), null);
  assert.equal(reviewBanner(QUEUED, null, "queued").head, "Queued");
});

test("budget: used against the limit, a tick at the estimate, tokens only; over names the tightest line", () => {
  const q = reviewBudget(reviewEntry(QUEUED, reviews), QUEUED, "queued");
  assert.equal(q.unfit, true);
  assert.equal(q.level, "warn");
  assert.equal(q.right, "does not fit · short by 40k in the 5-hour window");
  assert.equal(q.left, "not started · estimate 180k");
  assert.equal(q.chip, "est. 180k of 440k");
  assert.ok(Math.abs(q.tick - 180 / 440) < 1e-9 && q.fill === 0);
  const w = reviewBudget(reviewEntry(WORKING, reviews), WORKING, "working");
  assert.equal(w.right, "101k of 440k tokens");
  assert.equal(w.left, "96k in · 5k out · estimate 95k");
  assert.equal(w.level, "ok");
  const r = reviewBudget(reviewEntry(READY, reviews), READY, "ready");
  assert.equal(r.left, "172k in · 9k out · estimate was 180k");
  assert.equal(reviewBudget({ ...reviewEntry(READY, reviews), budget: { used: 500000, limit: 440000, estimate: 180000, fits: true } }, null, "working").level, "out");
  assert.equal(reviewBudget({ title: "x" }), null);
  assert.equal(reviewBudget({ budget: { used: 0, limit: null, estimate: 90000, fits: true } }, null, "queued").right, "0 tokens · no per-PR limit set");
});

test("does it fit: only the line reviews.json names fails; the per-PR line is worked out; the rest is not invented", () => {
  const f = fitRows(reviewEntry(QUEUED, reviews));
  assert.deepEqual(f.rows.map((r) => [r.name, r.ok, r.text]), [["the 5-hour window", false, "short by 40k"], ["review.budget.per_pr", true, ""]]);
  assert.match(f.note, /only the tightest limit that fails/);
  const per = fitRows({ budget: { used: 300000, limit: 440000, estimate: 180000, fits: false, short_by: 40000, over: "review.budget.per_pr" } });
  assert.deepEqual(per.rows.map((r) => [r.name, r.ok]), [["review.budget.per_pr", false]]);
  const ok = fitRows(reviewEntry(WORKING, reviews));
  assert.ok(ok.rows.every((r) => r.ok));
  assert.match(ok.note, /^Every limit the daemon knows has room/);
  assert.deepEqual(fitRows({}).rows, []);
});

test("your move: does not fit offers run anyway (the real command), wait, and a skip that is off; ready offers four", () => {
  const q = reviewMove(QUEUED, reviewEntry(QUEUED, reviews), "queued");
  assert.deepEqual(q.buttons.map((b) => [b.id, b.enabled]), [["anyway", true], ["wait", true], ["skip", false]]);
  assert.deepEqual(q.buttons[0].cmd, ["review", "run", "acme/api#612", "--anyway"]);
  assert.match(q.why, /estimate is 180k tokens and the 5-hour window has 140k left, so it is short by 40k/);
  assert.match(q.buttons[2].tip, /No factory command skips/);
  const pr = reviewEntry(READY, reviews);
  const r = reviewMove(READY, pr, "ready", { live: false });
  assert.deepEqual(r.buttons.map((b) => b.id), ["open", "edit", "recheck", "dismiss"]);
  assert.equal(r.buttons[0].url, "https://github.com/acme/api/pull/605");
  assert.equal(r.buttons[1].file, "REVIEW-DRAFT.md");
  assert.equal(r.buttons[2].enabled, false, "no live reviewer session to ask");
  assert.equal(reviewMove(READY, pr, "ready", { live: true }).buttons[2].enabled, true);
  assert.deepEqual(r.buttons[3].action, { kind: "drop" });
  assert.match(r.title, /Your review is ready, pending on GitHub/);
  assert.deepEqual(r.rules.map((x) => x.text), ["4 findings", "every finding has evidence", "verdict Request changes"]);
  assert.equal(reviewMove(WORKING, reviewEntry(WORKING, reviews), "working"), null);
  assert.match(reviewMove(READY, { ...pr, pending_review: false }, "ready").title, /^Nothing is running. Your review is ready\.$/);
});

test("the high-risk note shows only above low risk", () => {
  assert.equal(levelOf(reviewEntry(READY, reviews)), "high");
  assert.equal(levelOf(reviewEntry(WORKING, reviews)), "medium");
  assert.match(levelNote(reviewEntry(READY, reviews)), /Approve verdict goes out as Comment/);
  assert.equal(levelNote({ low_risk: true, risk: { score: 3, reasons: [] } }), null);
  assert.equal(levelOf({ level: "low", low_risk: false, risk: { score: 90, reasons: [] } }), "low");
  const low = reviewMove(READY, { ...reviewEntry(READY, reviews), low_risk: true, risk: { score: 3, reasons: [] } }, "ready");
  assert.doesNotMatch(low.why, /Approve/);
});

test("chat rows: intake with its risk reasons, the not-fit row only while queued; findings carry file:line and evidence", () => {
  const q = intakeRows(QUEUED, reviewEntry(QUEUED, reviews), "queued");
  assert.deepEqual(q.map((r) => r.kind), ["sys", "auto", "auto"]);
  assert.match(`${q[1].bold} ${q[1].rest}`, /80 · high\. 560 changed lines; touches src\/auth\/ \(review.never_low_risk\); no test evidence in the PR body/);
  assert.match(q[2].rest, /needs about 180k tokens and the 5-hour window has 140k left/);
  assert.equal(intakeRows(READY, reviewEntry(READY, reviews), "ready").length, 2);
  assert.equal(intakeRows(READY, null, "ready").length, 1);
  const f = findingRows(reviewEntry(READY, reviews));
  assert.deepEqual(f.map((x) => [x.sev, x.where]), [["blocker", "src/auth/login.ts:88"], ["major", "src/auth/limiter.ts:44"], ["major", null], ["minor", "src/auth/login.ts:112"]]);
  assert.match(f[0].evidence, /limiter.ts:31/);
  assert.deepEqual(droppedRows(reviewEntry(READY, reviews)), [], "the file never carries dropped findings today");
  assert.equal(droppedRows({ dropped: [{ severity: "nit", file: "a.ts", line: 3, text: "name", evidence: "no rule" }] })[0].where, "a.ts:3");
});

test("chips: no from-your-goal chip, the budget chip carries a bar, the size has no invented file count", () => {
  const c = reviewChips(READY, reviewEntry(READY, reviews), "ready");
  assert.deepEqual(c.map((x) => x.id), ["blueprint", "from", "risk", "size", "worktree", "rbud"]);
  assert.equal(c.find((x) => x.id === "risk").value, "72 · high");
  assert.equal(c.find((x) => x.id === "size").value, "+330 −41");
  assert.ok(!c.some((x) => /goal/.test(`${x.label} ${x.value}`)));
  assert.ok(c.find((x) => x.id === "rbud").bud.fill > 0.4);
});

test("the PR tab reads the author's description from INTENT.md; the Changes tab counts findings per file", () => {
  const intake = readFileSync("fixtures/acme-api/tickets/10003/INTENT.md", "utf8");
  const f = prFacts(reviewEntry(READY, reviews), intake);
  assert.match(f.desc, /^Retries a failed webhook delivery/);
  assert.deepEqual(f.checks.map((c) => c.ok), [true, false]);
  assert.equal(prFacts(null, ""), null);
  const files = changedFiles({ files: [{ path: "src/auth/login.ts", add: 3, del: 0, status: "M" }, { path: "x.ts", add: 1, del: 0, status: "A" }] }, reviewEntry(READY, reviews));
  assert.deepEqual(files.map((x) => x.findings), [2, 0]);
  assert.deepEqual(REVIEW_RUN_TABS.map((t) => t.title), ["Blueprint", "Activity", "The PR", "Findings", "Sessions", "Changes"]);
});

test("sidebar: Review owner/repo#n title, with the right second line per state, in the groups it already uses", () => {
  assert.equal(reviewRowTitle(READY), "Review acme/api#605 Retry failed webhook deliveries");
  assert.deepEqual([QUEUED, WORKING, READY].map(reviewLine), ["does not fit the window · run anyway?", "peer-reviewer · verify", "review ready · waiting for you to submit"]);
  const v = sidebarView({ ...status, ui: { v2: true } }, [], Date.parse("2026-11-21T10:00:00Z"));
  const w = v.working.find((r) => r.ticket === 10002), r = v.waiting.find((x) => x.ticket === 10003);
  assert.equal(w.sub, "peer-reviewer · verify");
  assert.equal(r.sub, "review ready · waiting for you to submit");
  assert.equal(rowTitle(r), "Review acme/api#605 Retry failed webhook deliveries");
  assert.equal(rowTitle(v.working.find((x) => x.ticket === 412)), "#412 Rate-limit login");
  // the old sidebar (V2 off) keeps its lines
  const old = sidebarView({ ...status, ui: { v2: false } }, [], Date.parse("2026-11-21T10:00:00Z"));
  assert.equal(old.working.find((x) => x.ticket === 10002).sub, "peer-reviewer · verify");
  assert.equal(old.waiting.find((x) => x.ticket === 10003).sub, "ready to merge");
});

// ── the real render, against the fake Herdr ──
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

function draw(id, tab = "blueprint", extra = {}) {
  const s = { ...structuredClone(status), source: "fixture", ui: { v2: true } };
  fake.status = s;
  const v2 = new TicketV2();
  v2.init();
  v2.reviews = reviews;
  v2.reviewsAt = Date.now();
  const files = Object.fromEntries(["STATUS.md", "INTENT.md"].map((f) => { try { return [f, readFileSync(`fixtures/acme-api/tickets/${id}/${f}`, "utf8")]; } catch { return [f, null]; } }));
  const page = { files: { ...files, ...extra }, runTab: tab, handle: cx.focus_handle(), refresh() {} };
  const tree = v2.render(page, s.tickets.find((x) => x.id === id), s, cx);
  const all = find(tree, () => true);
  return { page, v2, ids: new Set(all.map(({ n }) => n.calls.id?.[0]).filter(Boolean)), words: all.map(({ n }) => text(n)).join("\n") };
}

test("render: the header has the PR title, the chips and the strip; no goal chip, Memory tab or brief bar", () => {
  for (const id of [10001, 10002, 10003]) {
    const { ids, words, page } = draw(id);
    assert.equal(page.review, true);
    for (const x of ["ticket-header", "title-text", "chips", "chip-rbud", "chip-risk", "chip-worktree", "strip", "chat-shell", "chat-panel", "budget-card", "run-tabs"]) assert.ok(ids.has(x), `${id} ${x}`);
    assert.ok(!ids.has("brief-card") && !ids.has("start-paths"));
    assert.match(words, /acme\/api#6/);
    assert.match(words, /Submit · you/);
    for (const w of ["from your goal", "Groom", "Interview", "Memory", "Push to factory"]) assert.ok(!words.includes(w), `${id} says ${w}`);
    for (const tab of ["Blueprint", "Activity", "The PR", "Findings", "Sessions", "Changes"]) assert.ok(words.includes(tab), tab);
  }
});

test("render: queued shows the banner and budget note; the move card is drawn by the chat's flow", () => {
  const { words, ids, v2 } = draw(10001);
  assert.match(words, /Waiting for you to start/);
  assert.match(words, /does not fit · short by 40k in the 5-hour window/);
  assert.ok(ids.has("budget-note"));
  const slot = v2.chat.slot;
  const flow = slot.flow().flatMap((n) => find(n, () => true));
  const fw = flow.map(({ n }) => text(n)).join("\n");
  assert.match(fw, /Run it anyway/);
  assert.match(fw, /Wait for the reset/);
  assert.match(fw, /Skip this PR/);
  const head = slot.head().flatMap((n) => find(n, () => true)).map(({ n }) => text(n)).join("\n");
  assert.match(head, /Queued by intake/);
  assert.match(head, /Intake scored it 80 · high/);
});

test("render: ready draws the findings card and the four buttons; the tabs show the PR, findings and files", () => {
  const { v2, words } = draw(10003);
  assert.match(words, /Nothing is running · your review is waiting/);
  const fw = v2.chat.slot.flow().flatMap((n) => find(n, () => true)).map(({ n }) => text(n)).join("\n");
  for (const w of ["verdict: Request changes", "src/auth/login.ts:88", "evidence: limiter.ts:31", "Open PR to submit", "Edit findings", "Ask the reviewer to re-check…", "Dismiss", "YOUR MOVE"]) assert.ok(fw.includes(w), w);
  assert.ok(fw.includes("Approve verdict goes out as Comment"));
  assert.match(draw(10003, "brief").words, /Retries a failed webhook delivery/);
  assert.match(draw(10003, "findings").words, /Will be posted/i);
  assert.match(draw(10003, "findings").words, /Noise never reaches GitHub/);
  assert.match(draw(10002, "findings").words, /appear here when the post stage writes review.json/);
  assert.match(draw(10003, "changes").words, /Reading the diff/);
  assert.match(draw(10001, "sessions").words, /Sessions|session/i);
  assert.match(draw(10003, "blueprint").words, /Submit is not a blueprint stage/);
});

test("render: working shows the stage in the banner and the strip's stage in hand", () => {
  const { words, v2 } = draw(10002);
  assert.match(words, /peer-reviewer is working/);
  assert.match(words, /101k of 440k tokens/);
  const fw = v2.chat.slot.flow().flatMap((n) => find(n, () => true)).map(({ n }) => text(n)).join("\n");
  assert.ok(!fw.includes("YOUR MOVE"));
});

test("render: Run it anyway runs the real command, only on a real factory", () => {
  const { v2 } = draw(10001);
  const nodes = v2.chat.slot.flow().flatMap((n) => find(n, () => true));
  const btn = nodes.find(({ n }) => n.calls.id?.[0] === "rv-btn-anyway");
  assert.ok(btn, "the button is there");
  assert.equal(btn.n.calls.tooltip[0], "factory review run acme/api#612 --anyway: skips the day's and the plan's budget hold");
  const skip = nodes.find(({ n }) => n.calls.id?.[0] === "rv-btn-skip");
  assert.equal(skip.n.calls.on_click, undefined, "skip has no command, so no click");
});

test("an ordinary ticket draws the usual page", () => {
  const { ids, page } = draw(412);
  assert.equal(page.review, false);
  assert.ok(ids.has("chip-spend") || ids.has("chips"));
});
