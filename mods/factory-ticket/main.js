import { View, div } from "gpui-kit";
import { h_flex, v_flex, TextView } from "gpui-base";
import { theme, shared, setShared, readTextFile, nextCommand, checking, props, exec, notify } from "herdr";
import { v2UI, parseStatusMd, TICKET_TABS, compact, currentTicket, crossRepoCards, repoBadge, prLinks, prColor, watchNote, stageDetail, stageRounds, questionCards, sharedLinks, ANSWER_HOW, TALK_HOW } from "./lib/model.js";
import { root, status, state, peekAgent, act, pickedTicket, draft, readReviews, openedReview, closeReview } from "./lib/store.js";
import { keyAction } from "./lib/keys.js";
import { cliCommand, talkable } from "./lib/actions.js";
import CLI from "./lib/cli.js"; // written by scripts/sync.sh
import { V2_FILES } from "./lib/ticketv2.js";
import { tabOf, RUN_TABS, PANEL_KEY, panelOpen, leadOn, leadStatus } from "./lib/ticketchat.js";
import { TicketV2 } from "./v2.js";
import { REVIEW_RUN_TABS } from "./lib/ticketreview.js";
import { DraftPage } from "./draft.js";
import { DRAFT_ID } from "./lib/draft.js";
import { REVIEW_TABS, reviewTab, verdictText, key as prKey, label as prLabel, findingsTally } from "./lib/reviews.js";

// One ticket: its stage timeline (STATUS.md) and its Markdown as numbered tabs,
// beside the live agent terminal once M2 starts agents (docs/layouts/02-ticket.png).
export default class FactoryTicket extends View {
  init(_props, cx) {
    this.id = null;
    this.files = {};
    this.tab = "1";
    this.runTab = "blueprint"; // the V2 page's run panel tab (lib/ticketchat.js RUN_TABS); ⌘⌥1–6 pick it
    this.handle = cx.focus_handle();
    this.v2 = new TicketV2(); // the V2_UI page (v2.js); drawn only while the gate is on
    this.v2.init();
    this.draftPage = new DraftPage(cx); // the blank new-ticket page (draft.js), drawn while the draft is picked
    // Props only smoke runs pass: open on a tab, and on the Memory tab run a search or open the editor.
    const p = props() ?? {};
    if (p.tab) { this.tab = String(p.tab); this.runTab = RUN_TABS[Number(p.tab) - 1]?.id ?? "blueprint"; }
    if (p.session) this.v2.chat.first = Number(p.session); // the chat's session to open on (smoke runs)
    if (p.rtab) this.runTab = p.rtab; // a review ticket's tab (smoke runs)
    this.v2.seed = { search: p.search ?? null, edit: Boolean(p.edit), budget: Boolean(p.budget) };
    if (!checking()) cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        // ⌘⌥1–6: the V2 page's run panel tabs (it opens the panel); the old page's own tabs 1–4.
        const m = c.match(/tab-(\d)$/);
        if (v2UI(status())) { if (tabOf(c)) { this.runTab = this.v2.review ? REVIEW_RUN_TABS[RUN_TABS.findIndex((x) => x.id === tabOf(c))]?.id ?? tabOf(c) : tabOf(c); setShared(PANEL_KEY, true); } }
        else if (m && Number(m[1]) < 5) this.tab = m[1];
        // ⌘⌥0: the V2 page's run panel, open or closed (kept per viewer).
        if (c.endsWith("chat-panel") && v2UI(status())) setShared(PANEL_KEY, !panelOpen(shared(PANEL_KEY)));
        cx.notify();
      }
    });
  }

  load(id, cx) {
    if (this.id !== id) this.files = {};
    this.id = id;
    this.at = state().at;
    cx.spawn(async (cx) => {
      const dir = `${root()}/tickets/${id}`;
      for (const name of ["STATUS.md", ...TICKET_TABS.map((t) => t.file), ...(v2UI(status()) ? V2_FILES : []), ...(leadOn(status()) ? ["LEAD.md"] : []), ...(v2UI(status()) && status()?.tickets?.find((x) => x.id === id)?.round?.n ? [`REVIEW-ROUND-${status().tickets.find((x) => x.id === id).round.n}.md`] : [])]) this.files[name] = await readTextFile(`${dir}/${name}`);
      if (this.id === id) cx.notify();
    });
  }

  // Refresh: the daemon's tick now (usage, agents, the PR on GitHub), then re-read the files.
  refresh(ticket, cx) {
    if (this.refreshing) return;
    this.refreshing = true;
    cx.notify();
    cx.spawn(async (cx) => {
      const c = cliCommand(CLI, root(), ["refresh", String(ticket.id)]);
      const r = await exec(c.command, c.args, { timeout: 60000 }).catch((e) => ({ code: 1, stderr: String(e) }));
      this.refreshing = false;
      if (r.code) notify({ title: "Refresh failed", body: String(r.stderr || r.stdout || "").trim().slice(0, 300), level: "error" });
      this.at = null; // re-read STATUS.md and the tabs on the next render
      cx.notify();
    });
  }

  // A review opened from the Reviews page: the same page, with the review's own tabs.
  renderReview(k, cx) {
    const t = theme();
    if (this.reviewKey !== k) {
      this.reviewKey = k; this.rtab = "1"; this.noise = false; this.rev = null;
      cx.spawn(async (cx) => { this.rev = (await readReviews()).doc; cx.notify(); });
    }
    const p = this.rev?.prs.find((x) => prKey(x) === k);
    const tab = (x) => div().id(`rtab-${x.key}`).px(10).py(4).rounded(6).cursor_pointer()
      .bg(x.key === this.rtab ? t.selected : t.background).text_color(x.key === this.rtab ? t.foreground : t.muted)
      .hover((st) => st.bg(t.hover)).on_click((_e, cx2) => { this.rtab = x.key; cx2.notify(); }).child(`${x.key} ${x.title}`);
    return v_flex().id("review").size_full().p(16).gap(10).rounded(10).bg(t.background).border(1).border_color(t.border).overflow_y_scroll()
      .track_focus(this.handle).on_mouse_down("left", () => this.handle.focus())
      .on_key_down((e, cx2) => {
        if (/^[1-5]$/.test(e.key) && !e.modifiers.platform && !e.modifiers.control) this.rtab = e.key;
        else if (e.key === "h") this.noise = !this.noise;
        else if (e.key === "o" && p) exec("open", [p.url]);
        else if (e.key === "escape") return closeReview();
        else return;
        cx2.stop_propagation(); cx2.notify();
      })
      .child(div().text_size(17).font_semibold().text_color(t.foreground).child(p ? `${prLabel(p)} ${p.title}` : k))
      .when(!p, (el) => el.child(div().text_color(t.dim).child("This PR is no longer waiting on you.")))
      .when(!!p, (el) => el
        .child(div().text_color(t.muted).child(`${verdictText(p)} · ${findingsTally(p)} · ${p.pending_review ? "Pending on GitHub" : "Nothing drafted on GitHub"}${p.cost ? ` · ${compact(p.cost.tokens)} tokens` : ""}`))
        .child(h_flex().gap(4).children(REVIEW_TABS.map(tab)).child(div().flex_1()).child(div().text_size(11.5).text_color(t.dim).child("1–5 tabs · h nits · o GitHub · esc back")))
        .child(TextView.markdown(`md-review-${k}-${this.rtab}-${this.noise}`, reviewTab(p, this.rtab, this.noise))));
  }

  render(cx) {
    const rk = openedReview();
    if (rk) return this.renderReview(rk, cx);
    this.reviewKey = null;
    const t = theme();
    const s = status();
    if (s && v2UI(s) && pickedTicket() === DRAFT_ID && draft()) return this.draftPage.render(s.factory.name, s, cx);
    this.draftPage.leave();
    const ticket = s && currentTicket(s.tickets, props()?.ticket ?? pickedTicket()) // ticket: a prop only smoke.sh passes;
    if (!ticket) return div().size_full().bg(t.background);
    // The daemon rewrites these files with each status.json, so re-read on every reload.
    if (ticket.id !== this.id || state().at !== this.at) this.load(ticket.id, cx);
    if (v2UI(s)) return this.v2.render(this, ticket, s, cx);
    if (Number(this.tab) >= 5) this.tab = "1"; // the gate went off on V2's The ask or Memory tab
    const { summary, stages } = parseStatusMd(this.files["STATUS.md"]);
    const dot = (state) => div().size(12).flex_none().mt(3).rounded_full()
      .bg(state === "done" ? t.done : state === "now" ? t.working : t.raised).border(1).border_color(state === "next" ? t.border : t.background);
    const tab = TICKET_TABS.find((x) => x.key === this.tab);
    const button = (id, label, primary, onClick) => div().id(id).px(10).py(6).rounded(6).cursor_pointer().on_click(onClick)
      .bg(primary ? t.done : t.background).text_color(primary ? t.background : t.foreground).border(1).border_color(primary ? t.done : t.border)
      .hover((s) => s.opacity(0.88)).child(label);
    const body = this.files[tab.file];
    const cards = crossRepoCards(ticket);
    const badge = repoBadge(s, ticket);
    // A cross-repo ticket: a card per repo, in its repos' order, and the check across them.
    const repoCard = (c) => v_flex().id(`repo-${c.slug}`).flex_1().min_w_0().p(12).gap(4).rounded(8).bg(t.surface).border(1)
      .border_color(c.role === "lead" ? t.accent : t.border)
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().font_semibold().text_color(t.foreground).child(c.slug))
        .child(div().px(8).py(1).rounded(10).text_size(11.5).border(1).border_color(c.role === "lead" ? t.accent : t.border)
          .text_color(c.role === "lead" ? t.accent : t.muted).child(c.role)))
      .child(div().text_color(t.muted).truncate().child(c.branch))
      .child(div().pt(4).font_semibold().text_color(t.foreground).child(c.pr))
      .child(div().text_color(c.merged ? t.done : t.muted).child(c.order));
    const cross = cards && v_flex().gap(8)
      .child(h_flex().gap(8).items_center().children(cards.flatMap((c, i) => [...(i ? [div().text_color(t.dim).child("→")] : []), repoCard(c)])))
      .child(v_flex().id("cross-check").p(12).gap(2).rounded(8).border(1).border_color(t.border)
        .child(div().font_semibold().text_color(t.foreground).child("Cross-repo check"))
        .child(div().text_color(t.muted).child("factory.yaml's cross_check runs with every branch checked out together."))
        .child(div().text_color(t.muted).child(`Ready only when all ${cards.length} PRs and this check pass; m merges them in order.`)));
    // The ticket's files an agent shared on claude.ai: each opens in the browser.
    const links = sharedLinks(ticket);
    const sharedRow = links.length > 0 && h_flex().id("shared").gap(6).flex_wrap().items_center()
      .child(div().text_size(12).text_color(t.muted).child("Shared on claude.ai"))
      .children(links.map((l) => div().id(`shared-${l.file}`).px(8).py(2).rounded(6).border(1).border_color(t.border).text_size(12)
        .text_color(t.accent).cursor_pointer().hover((st) => st.bg(t.hover)).on_click(() => exec("open", [l.url])).child(l.label)));
    // The Pull request row: each PR with its state, a click opens it on GitHub, and the watch note.
    const prs = prLinks(ticket, s.factory.repo);
    const watch = watchNote(ticket);
    const prRow = prs.length > 0 && h_flex().id("pull-request").gap(8).flex_wrap().items_center()
      .child(div().text_size(12).text_color(t.muted).child(prs.length > 1 ? "Pull requests" : "Pull request"))
      .children(prs.map((l) => h_flex().id(`pr-${l.slug}`).gap(6).px(8).py(2).rounded(6).border(1).border_color(t.border).items_center()
        .when(!!l.url, (el) => el.cursor_pointer().hover((st) => st.bg(t.hover)).on_click(() => exec("open", [l.url])))
        .child(div().font_semibold().text_color(t.foreground).child(prs.length > 1 ? `${l.slug}#${l.number}` : `#${l.number}`))
        .child(div().text_size(12).text_color(prColor(t, l.state)).child(l.word))
        .when(!!l.url, (el) => el.child(div().text_size(12).text_color(t.accent).child("open ↗")))))
      .when(!!watch && ticket.state === "ready", (el) => el.child(div().id("pr-watch").px(8).py(2).rounded(10).border(1).border_color(t.border).text_size(12).text_color(t.muted).child(watch)));
    const live = Boolean(ticket.terminal);
    const questions = questionCards(ticket);
    // Questions are answered in the asking agent's terminal: the live one, or a fresh one (talk it through).
    const waiting = live && (ticket.needs?.kind === "attention" || (ticket.state === "grooming" && ticket.needs?.kind === "question"));
    const talk = talkable(ticket);
    const actions = [
      ...(waiting ? [button("answer", "Answer in terminal  e", true, () => peekAgent(ticket))] : []),
      ...(ticket.state === "ready" && ticket.pr ? [
        button("merge", cards ? `Merge ${cards.length} PRs in order  m` : `Merge PR #${ticket.pr.number}  m`, true, () => act({ kind: "merge" }, ticket)),
        button("send-back", "Send back  x", false, () => act({ kind: "send-back" }, ticket))] : []),
      ...(talk ? [button("answer", "Talk it through  u", true, () => act({ kind: "answer" }, ticket))] : []),
      ...(ticket.state === "parked" && !talk ? [button("answer", "Answer and restart  u", true, () => act({ kind: "answer" }, ticket))] : []),
      ...(!["grooming", "queued"].includes(ticket.state) ? [button("diff", "Diff  d", false, () => act({ kind: "diff" }, ticket))] : []),
      button("refresh", this.refreshing ? "Refreshing…" : "Refresh", false, () => this.refresh(ticket, cx)),
      ...(ticket.state === "running" || ticket.state === "paused" ? [button("pause", ticket.state === "paused" ? "Resume  p" : "Pause  p", false, () => act({ kind: "pause" }, ticket))] : []),
    ];
    // Several questions: numbered as the A1: answers are, each with its kind and who answers.
    const questionBox = questions.length > 0 && v_flex().id("questions").p(12).gap(8).rounded(8).bg(t.surface).border(1).border_color(t.blocked)
      .child(div().font_semibold().text_color(t.foreground).child(`${questions.length} question${questions.length > 1 ? "s" : ""} waiting`))
      .children(questions.map((q) => h_flex().gap(10).items_start()
        .child(div().w(28).flex_none().font_semibold().text_color(t.blocked).child(q.label))
        .child(v_flex().flex_1().min_w_0().gap(1)
          .child(div().text_color(t.foreground).child(q.text))
          .child(div().text_size(12).text_color(q.kind === "product" ? t.muted : t.accent).child(q.reply ? `${q.who} · reply ${q.reply}` : q.who)))))
      .child(div().text_size(12).text_color(t.dim).child(waiting ? "The agent is asking you in its terminal: press e to answer there." : talk ? TALK_HOW : ANSWER_HOW));
    return h_flex().size_full().gap(8).text_size(13)
      .track_focus(this.handle).on_mouse_down("left", () => this.handle.focus())
      .on_key_down((e, cx) => {
        // Bare 1-4 switch tabs here, as in the mockup; action keys act on this ticket.
        if (/^[1-4]$/.test(e.key) && !e.modifiers.platform && !e.modifiers.control) { this.tab = e.key; cx.stop_propagation(); cx.notify(); return; }
        const a = keyAction(e);
        if (a && a.kind !== "move" && a.kind !== "open") { act(a, ticket); cx.stop_propagation(); }
      })
      .child(v_flex().id("ticket").flex_1().min_w_0().h_full().p(16).gap(10).rounded(10).bg(t.background).border(1).border_color(t.border).overflow_y_scroll()
        .child(h_flex().gap(10).items_center()
          .child(div().text_size(17).font_semibold().text_color(t.foreground).child(`#${ticket.id} ${ticket.title}`))
          .when(!!badge, (el) => el.child(div().px(8).py(1).rounded(10).border(1).border_color(t.accent).text_size(12).text_color(t.accent).child(badge))))
        .child(div().text_color(t.muted).child(summary || `${ticket.state} · no STATUS.md yet`))
        .when(!!leadStatus(s), (el) => { const ls = leadStatus(s); return el.child(h_flex().id("lead-status").gap(8).items_center().text_size(12)
          .child(div().text_color(t.muted).child("Ticket lead")).child(div().text_color(ls.on ? t.done : t.dim).child(ls.text))); })
        .when(!!prRow, (el) => el.child(prRow))
        .when(Boolean(ticket.warning), (el) => el.child(div().id("budget-warning").px(10).py(6).rounded(6).border(1).border_color(t.blocked).text_color(t.blocked).child(`Budget: ${ticket.warning}`)))
        .when(!live && actions.length > 0, (el) => el.child(h_flex().gap(8).flex_wrap().children(actions)))
        .when(!!questionBox, (el) => el.child(questionBox))
        .when(!!cross, (el) => el.child(cross))
        .child(v_flex().gap(10).pt(4)
          .children(stages.map((st) => h_flex().gap(12)
            .child(dot(st.state))
            .child(v_flex().flex_1().min_w_0()
              .child(h_flex().gap(8).items_center()
                .child(div().font_semibold().text_color(st.state === "next" ? t.dim : t.foreground).child(st.name))
                .when(Boolean(stageRounds(st)), (el) => el.child(div().text_size(12).text_color(t.muted).child(stageRounds(st)))))
              .when(Boolean(stageDetail(st, ticket).text), (el) => el.child(div().text_color(stageDetail(st, ticket).warn ? t.blocked : t.muted).child(stageDetail(st, ticket).text))))
            .when(Boolean(st.time), (el) => el.child(div().text_color(st.state === "now" ? t.accent : t.muted).child(st.state === "now" ? `${st.time} so far` : st.time))))))
        .child(div().h(1).bg(t.border).my(4))
        .child(h_flex().gap(4)
          .children(TICKET_TABS.map((x) => div().id(`tab-${x.key}`).px(10).py(4).rounded(6).cursor_pointer()
            .bg(x.key === this.tab ? t.selected : t.background).text_color(x.key === this.tab ? t.foreground : t.muted)
            .hover((st) => st.bg(t.hover)).on_click((_e, cx) => { this.tab = x.key; cx.notify(); })
            .child(`${x.key} ${x.title}`)))
          .child(div().flex_1())
          .child(div().text_size(11.5).text_color(t.dim).child("⌘⌥1–4")))
        .when(!!sharedRow, (el) => el.child(sharedRow))
        .child(body ? TextView.markdown(`md-${ticket.id}-${tab.file}`, body) : div().text_color(t.dim).child(`No ${tab.file} yet.`)))
      // The live column exists only while an agent runs; otherwise the page gets the width.
      .when(live, (el) => el.child(v_flex().w(380).flex_none().h_full().p(14).gap(8).rounded(10).bg(t.surface).border(1).border_color(t.border).text_color(t.muted)
        .child(div().text_color(t.foreground).child(`${ticket.stage ?? ticket.state} · ${compact(ticket.tokens.input)} in · ${compact(ticket.tokens.output)} out`))
        .child(div().text_color(waiting ? t.blocked : t.dim).child(waiting ? `${ticket.stage ?? "Its agent"} asks you in ${ticket.terminal}.` : `Agent running in ${ticket.terminal}.`))
        .child(div().flex_1())
        .when(!waiting, (el) => el.child(div().id("peek").px(10).py(6).rounded(6).border(1).border_color(t.accent).text_color(t.accent)
          .cursor_pointer().hover((s) => s.bg(t.hover)).on_click(() => peekAgent(ticket)).child("Open live terminal  e")))
        .children(actions)));
  }
}
