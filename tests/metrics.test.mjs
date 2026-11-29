import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validateMetrics, headlineTiles, reviewTiles, minutes, chartsFor, chartCards, chartAsset, prRow, PALETTE } from "../lib/metrics.js";

const doc = JSON.parse(readFileSync(new URL("../fixtures/acme-api/metrics.json", import.meta.url), "utf8"));

test("the sample metrics.json keeps the contract", () => {
  assert.deepEqual(validateMetrics(doc), []);
  assert.deepEqual(validateMetrics({}), ["needs {ranges}"]);
});

test("tiles compare with the period before, knowing lower is better", () => {
  const r = { prs_opened: 3, prs_merged: 4, quality: [{ reverted: 1 }],
    headline: { time_to_pr_min: [50, 84], cost_per_pr_usd: [2.5, 2], interactions_per_pr: [1, 1], revert_rate: [0.25, 0] } };
  assert.deepEqual(headlineTiles(r, "7").map((x) => [x.value, x.sub]), [
    ["50m", "better than 1.4h"], ["$2.50", "worse than $2.00"], ["1", "same as the 7 days before"], ["25%", "1 of 4 merged PRs"],
  ]);
  const none = { ...r, prs_opened: 0, headline: { ...r.headline, time_to_pr_min: [0, 0] } };
  assert.deepEqual(headlineTiles(none, "30")[0], { label: "Time to PR", value: "–", sub: "no PRs the 30 days before" });
});

test("durations", () => {
  assert.deepEqual([minutes(45), minutes(90), minutes(3000)], ["45m", "1.5h", "2.1d"]);
});

test("charts per tab: every time series the sample has, opened vs merged together, spend parts stacked", () => {
  const byTab = (tab) => chartsFor(doc.ranges["7"]).filter((c) => c.tab === tab).map((c) => `${c.id}:${c.kind}:${c.series.length}`);
  assert.deepEqual(byTab("Throughput"), ["time-to-pr:line:1", "prs:line:2", "interactions:line:1"]);
  assert.deepEqual(byTab("Cost"), ["spend:line:1", "tokens:line:1", "by-agent:stacked:3", "by-model:stacked:2"]);
  assert.deepEqual(byTab("Quality"), ["reverts:line:1", "first-try:line:1"]);
  assert.deepEqual(byTab("Reviews"), ["review-minutes:line:1"]);
  assert.deepEqual(byTab("Learning"), ["target:line:1"]);
  assert.deepEqual(byTab("Benchmarks"), []);
});

test("a metrics.json from before the per-day series still gets the charts it has data for", () => {
  const { opened_per_day, time_to_pr_per_day, usd_by_agent_per_day, usd_by_model_per_day, revert_rate_per_day, first_try_per_day, tokens_in_per_day, target_per_day, reviews, ...old } = doc.ranges["7"];
  assert.deepEqual(chartsFor(old).map((c) => c.id), ["interactions", "spend"]);
});

test("spend by model folds past five into Other, biggest first; nothing spent is one flat series", () => {
  const days = ["2026-11-20", "2026-11-21"];
  const r = { ...doc.ranges["7"], days, merged_per_day: [0, 0], first_try_per_day: [null, null], usd_by_model_per_day: [1, 2, 3, 4, 5, 6].map((n) => ({ name: `m${n}`, values: [n, null] })), usd_by_agent_per_day: [] };
  const charts = Object.fromEntries(chartsFor(r).map((c) => [c.id, c]));
  assert.deepEqual(charts["by-model"].series.map((s) => [s.name, s.values]), [["m6", [6, null]], ["m5", [5, null]], ["m4", [4, null]], ["m3", [3, null]], ["Other", [3, 0]]]);
  assert.equal(charts["by-model"].value, "$21.00");
  assert.deepEqual(charts["by-agent"].series, [{ name: "Spend", values: [0, 0] }]);
  assert.equal(charts["by-agent"].note, "nothing spent yet");
  assert.equal(charts["first-try"].value, "–");
});

test("cards: headline, legend colours for the appearance, a dashed key for the budget, the image path", () => {
  const cards = chartCards(doc, "7", "Throughput", "dark", (f) => `x/${f}`);
  const prs = cards.find((c) => c.id === "prs");
  assert.deepEqual(prs.legend, [{ name: "Opened", color: PALETTE.dark[0] }, { name: "Merged", color: PALETTE.dark[1] }]);
  assert.equal(prs.image, `x/${doc.charts["7"].prs.dark}`);
  assert.deepEqual(cards.find((c) => c.id === "time-to-pr").legend, []); // one series: the title names it
  const light = chartCards(doc, "30", "Cost", "light", (f) => f);
  const tokens = light.find((c) => c.id === "tokens");
  assert.deepEqual(tokens.legend, [{ name: "Input tokens", color: PALETTE.light[0] }, { name: "Daily budget", color: null }]);
  assert.equal(tokens.image, doc.charts["30"].tokens.light);
  assert.match(tokens.image, /^30-tokens-light-[0-9a-f]{10}\.svg$/);
  assert.equal(chartCards({ ranges: doc.ranges }, "7", "Cost", "light", (f) => f)[0].image, null); // not drawn yet
});

test("chart paths are relative to Herdr's folder: the sample in place, a real factory through its link", () => {
  assert.equal(chartAsset("/u/.config/herdr-app/factory-data/acme-api", "/u/.config/herdr-app", "7-a.svg"), "factory-data/acme-api/charts/7-a.svg");
  assert.equal(chartAsset("/u/.factory/acme-api", "/u/.config/herdr-app", "7-a.svg"), "factory-charts/acme-api/7-a.svg");
});

test("learning: the sample's experiments keep the contract, and a broken arm or shift is caught", () => {
  assert.equal(doc.learning.experiments.length, 2);
  const l = doc.learning;
  assert.deepEqual(validateMetrics({ ...doc, learning: null }), []);
  const arm = { ...l.experiments[0].arms[0], floor: "maybe" };
  const bad = { ...doc, learning: { ...l, experiments: [{ ...l.experiments[0], arms: [arm] }], shifts: [{ ...l.shifts[0], at: 5 }] } };
  assert.deepEqual(validateMetrics(bad), [
    "learning.experiments[0].arms[0]: needs floor (ok, below, unknown) and in_force",
    "learning.shifts[0]: needs at, key, context, from, to, override (or null) and why",
  ]);
  assert.deepEqual(validateMetrics({ ...doc, learning: { target: "cost_per_pr" } }).length > 0, true);
});

test("the Quality series are optional: an old metrics.json validates, a half-written one doesn't", () => {
  const r = { headline: { time_to_pr_min: [0, 0], cost_per_pr_usd: [0, 0], interactions_per_pr: [0, 0], revert_rate: [0, 0] }, days: ["a", "b"], merged_per_day: [0, 0] };
  assert.deepEqual(validateMetrics({ ranges: { 7: r } }), []);
  const full = { ...r, headline: { ...r.headline, comments_per_pr: [1, null], change_requests_per_pr: [0, 0], ci_pass_rate: [0.5, null] },
    comments_per_day: [1, null], change_requests_per_day: [0, 0], ci_pass_rate_per_day: [null, 1], ci_failures_per_day: [0, 2],
    ci_by_check: [{ name: "test", fails: 2, rate: 0.5 }],
    recent_prs: [{ ticket: 1, pr: 4, title: "t", blueprint: "quick", comments: 1, change_requests: 0, rounds: 1, ci_pass: null, first_try: true, reverted: false }] };
  assert.deepEqual(validateMetrics({ ranges: { 7: full } }), []);
  assert.deepEqual(validateMetrics({ ranges: { 7: { ...full, ci_failures_per_day: [0] } } }), ["ranges.7.ci_failures_per_day: needs one number (or null) per day"]);
  assert.equal(validateMetrics({ ranges: { 7: { ...full, recent_prs: [{ ticket: 1 }] } } }).length, 1);
});

test("the four Quality charts appear only when their series exist; a recent PR reads as one line", () => {
  assert.equal(chartsFor(doc.ranges["7"]).some((c) => c.id === "ci-pass-rate"), false);
  const days = doc.ranges["7"].days;
  const flat = (v) => days.map(() => v);
  const r = { ...doc.ranges["7"], headline: { ...doc.ranges["7"].headline, ci_pass_rate: [0.8, null], comments_per_pr: [1.5, null], change_requests_per_pr: [0, null] },
    ci_pass_rate_per_day: flat(null), ci_failures_per_day: flat(1), comments_per_day: flat(2), change_requests_per_day: flat(0) };
  const quality = chartsFor(r).filter((c) => c.tab === "Quality");
  assert.deepEqual(quality.map((c) => c.id), ["reverts", "first-try", "ci-pass-rate", "ci-failures", "comments-per-pr", "change-requests"]);
  assert.deepEqual(quality.slice(2).map((c) => c.value), ["80%", String(days.length), "1.5", "0"]);
  assert.deepEqual(prRow({ ticket: 3, pr: 12, title: "Fix login", blueprint: "quick", comments: 1, change_requests: 0, rounds: 2, ci_pass: false, first_try: false, reverted: true }),
    { ticket: 3, text: "#12 · Fix login · quick · 1 comment · 0 change requests · 2 rounds · CI fail · retried · reverted", bad: true });
});

test("the Reviews tab: tiles are shares of the comments with an outcome, and the minutes chart carries the daily limit", () => {
  const r = doc.ranges["7"];
  assert.deepEqual(reviewTiles(r).map((x) => [x.label, x.value]), [
    ["Kept unchanged", "58%"], ["Accepted", "8%"], ["Pushed back", "8%"], ["Edited or deleted", "33%"], ["Missed", "0"], ["Verdict agreement", "75%"], ["Cost per review", "310k tokens"],
  ]);
  assert.deepEqual(reviewTiles({}), []);
  assert.deepEqual(reviewTiles({ reviews: { ...r.reviews, comments: { ...r.reviews.comments, settled: 0 } } }).slice(0, 2).map((x) => x.value), ["–", "–"]);
  const card = chartsFor(r).find((c) => c.id === "review-minutes");
  assert.deepEqual(card.ref, { name: "Daily limit", value: 45 });
  assert.equal(chartsFor({ ...r, reviews: { ...r.reviews, minutes_cap: undefined } }).find((c) => c.id === "review-minutes").ref, undefined);
});

test("a malformed reviews section is named", () => {
  const bad = structuredClone(doc);
  bad.ranges["7"].reviews.minutes_per_day.pop();
  delete bad.ranges["30"].reviews.verdicts.agreed;
  assert.deepEqual(validateMetrics(bad), ["ranges.7.reviews.minutes_per_day: needs one number per day", "ranges.30.reviews.verdicts.agreed: needs a number"]);
});

test("tool-call cards: per PR on Throughput, output and calls by tool on Cost; absent in an older metrics.json", () => {
  const days = ["2026-11-20", "2026-11-21"];
  const r = { ...doc.ranges["7"], days, merged_per_day: [0, 0], first_try_per_day: [null, null],
    headline: { ...doc.ranges["7"].headline, tool_calls_per_pr: [42, 50] }, tool_calls_per_day: [40, 44], tool_output_kb_per_day: [10.5, 20],
    calls_by_tool_per_day: [{ name: "Bash", values: [3, 4] }, { name: "Read", values: [1, 1] }] };
  const cards = Object.fromEntries(chartsFor(r).map((c) => [c.id, c]));
  assert.deepEqual([cards["tool-calls"].tab, cards["tool-calls"].value], ["Throughput", "42"]);
  assert.deepEqual([cards["tool-output"].tab, cards["tool-output"].value], ["Cost", "31 KB"]);
  assert.deepEqual([cards["calls-by-tool"].kind, cards["calls-by-tool"].value, cards["calls-by-tool"].series.length], ["stacked", "9", 2]);
  assert.equal(validateMetrics({ ranges: { 7: { ...r, tool_calls_per_day: [1] } } }).filter((e) => e.includes("tool_calls_per_day")).length, 1);
  assert.equal(chartsFor(doc.ranges["7"]).some((c) => c.id.startsWith("tool-")), false);
});
