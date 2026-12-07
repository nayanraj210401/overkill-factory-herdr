import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, run, setShared, shared, checking, notify, layout, exec, spaces, nextCommand } from "herdr";
import { repoBadge, warnMark, v2UI, v2Sidebar, factoryRepos } from "./lib/model.js";
import { GLYPH, sidebarView, elapsed, tickMs, rowTitle, threadTarget, chatUnread, seenNext, switcherView } from "./lib/sidebar.js";
import { scopeStatus, repoChoices } from "./lib/scope.js";
import { RowMenu } from "./lib/rowmenu.js";
import { STACK, activePage } from "./lib/pages.js";
import { PICK as PICK_KEY } from "./lib/scope.js";
import { VIEW_KEY, OPEN_KEY } from "./lib/ticketchat.js";
import { draftRow } from "./lib/draft.js";
import { status, liveAgents, draft, openDraft, pickTicket, pickedTicket, act, allFactories, factoryRows, pickRail, repoFilter, setRepoFilter } from "./lib/store.js";

const FOLD = "factory.sidebar.settled"; // Settled unfolded: this viewer's choice, kept in shared.json
const FOLD_WORK = "factory.sidebar.working"; // Working folded (v2 sidebar): the same, off by default
const SWITCH = "factory.sidebar.switcher"; // the factory switcher unfolded: this viewer's choice
const LIST_ASK = "factory.list-ask"; // what the Tickets page should show when it opens (factory-list reads it)
const SEEN = "factory.chat.seen"; // the chat-unread marker: each row's transcript size when this viewer last saw it

const openPicker = () => run("mod.open", { name: "factory-picker" });

const page = (child) => run("layout.select", { stack: STACK, child });
// `view`: "chat" opens it on the V2 page's Chat view (the page reads the ask, lib/ticketchat.js askedView).
const openTicket = (id, view = null) => {
  if (view) setShared(OPEN_KEY, { id, view, at: Date.now() });
  pickTicket(id);
  page("ticket");
};
// The Ticket page shown, and the view it shows (it writes VIEW_KEY while the gate is on).
const ticketPage = () => ({ page: checking() ? null : activePage(layout()).id, view: shared(VIEW_KEY) });
// The Tickets page, with its search focused or a filter chosen.
const openList = (ask) => { setShared(LIST_ASK, { at: Date.now(), ...ask }); page("tickets"); };
// A global agent: Overwatch has its page; the others' live terminal peeks over the page.
function openAgent(r) {
  if (r.agent === "overwatch") return page("overwatch");
  if (r.terminal) return run("terminal.peek", { terminal: r.terminal });
  notify({ title: `The ${r.agent} has no live terminal`, level: "info", timeout: 2500 });
}

// The sidebar under the brand: Search, Waiting on you, Working, the queue's quiet line and
// Settled (lib/sidebar.js). Only what's alive and what waits on you; the rest is on Tickets.
export default class FactoryTickets extends View {
  init(_props, cx) {
    this.menu = new RowMenu(cx);
    this.sizes = {}; // transcript → its bytes at the last look
    if (checking()) return;
    // ⌘G then a / 1..9 (keys.json): All factories, or the nth factory on the rail.
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        const k = c.split(".").pop();
        const rows = factoryRows();
        const n = Number(k.replace("rail-", ""));
        const it = k === "rail-all" ? { all: true } : n >= 1 && n <= 9 ? rows[n - 1] : null;
        if (it) { pickRail(it); setShared(SWITCH, null); }
        cx.notify();
      }
    });
    // The Working timers: every second while one shows seconds, else every 5 s. With the gate on,
    // each look also reads the rows' transcripts' sizes for the chat-unread marker.
    cx.spawn(async (cx) => {
      for (;;) {
        await new Promise((done) => cx.timer.after(this.tick ?? 5000, done));
        await this.look().catch(() => {});
        cx.notify();
      }
    });
  }

  // The chat-unread state: the Waiting on you and Working tickets' live transcripts, sized; the
  // ticket the Chat view shows now counts as read.
  async look() {
    const s = status();
    if (!s || !v2UI(s)) return;
    const v = sidebarView(s, [], Date.now());
    const ids = new Set([...v.waiting, ...v.working].map((r) => r.ticket).filter((id) => id != null));
    const tickets = s.tickets.filter((t) => ids.has(t.id)).map((t) => ({ id: t.id, transcript: t.transcript ?? null }));
    // Herdr's fs has no stat: wc -c sizes them all in one go (a missing file is left out).
    const files = [...new Set(tickets.map((t) => t.transcript).filter(Boolean))];
    const r = files.length ? await exec("wc", ["-c", ...files]).catch(() => null) : null;
    const sizes = {};
    for (const line of String(r?.stdout ?? "").split("\n")) {
      const m = line.match(/^\s*(\d+)\s(.+)$/);
      if (m && files.includes(m[2])) sizes[m[2]] = Number(m[1]);
    }
    this.sizes = sizes;
    const p = ticketPage();
    const viewing = p.page === "ticket" && p.view === "chat" ? pickedTicket() : null;
    const seen = shared(SEEN) ?? {};
    const next = seenNext(seen, tickets, sizes, viewing);
    if (next !== seen) setShared(SEEN, next);
  }

  glyph(t, r) {
    if (r.kind === "work") return r.idle ? div().w(14).flex_none().text_color(t.dim).child("·")
      : div().w(14).flex_none().child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900));
    const color = { ask: t.blocked, ready: t.done, parked: t.ansi1, draft: t.accent }[r.kind] ?? t.dim;
    return div().w(14).flex_none().text_size(12).font_semibold().text_color(color).child(GLYPH[r.kind] ?? "·");
  }

  // The v2 Working row's stage bar (lib/sidebar.js stageBar): done segments, a breathing one for
  // the stage in hand, dim ones to come, and the slice count when the stage builds slices.
  bar(t, b) {
    const seg = (bg, pulse) => div().w(14).h(3).flex_none().rounded(2).bg(bg).when(pulse, (el) => el.loop("opacity", { from: 1, to: 0.35, period: 1600 }));
    return h_flex().gap(3).items_center()
      .children(Array.from({ length: b.done }, () => seg(t.done, false)))
      .child(seg(t.working, true))
      .children(Array.from({ length: b.todo }, () => seg(t.border, false)))
      .when(!!b.label, (el) => el.child(div().pl(2).text_size(10.5).text_color(t.dim).child(b.label)));
  }

  // The v2 row's CI dot (lib/sidebar.js ciDot), beside the stage: green pass, red fail with the
  // failing checks named, amber running, purple merged.
  ci(t, dot) {
    const color = { pass: t.done, fail: t.ansi1, running: t.ansi3, merged: t.ansi5 }[dot.state] ?? t.dim;
    const tip = dot.state === "fail" ? `CI failing: ${dot.fail}` : dot.state === "running" ? "CI running"
      : dot.state === "pass" ? "CI passing" : "merged";
    return div().w(7).h(7).flex_none().rounded_full().bg(color).tooltip(tip)
      .when(dot.state === "running", (el) => el.loop("opacity", { from: 1, to: 0.35, period: 1600 }));
  }

  row(t, s, r, tickets, now) {
    const ticket = r.ticket != null ? tickets.get(`${r.factory ?? ""}:${r.ticket}`) : null;
    const other = !!r.factory && r.factory !== s.factory.name; // All factories: a row of another factory
    const v2 = v2UI(s);
    const bar = v2Sidebar(s) && r.bar ? this.bar(t, r.bar) : null;
    const ci = v2Sidebar(s) && r.ci ? this.ci(t, r.ci) : null;
    const unread = v2 && ticket && !other && r.kind !== "settled" && chatUnread(ticket, shared(SEEN), this.sizes?.[ticket.transcript]);
    const on = r.ticket != null && !other && pickedTicket() === r.ticket;
    const badge = r.factory ? r.factory : ticket ? repoBadge(s, ticket) : null;
    const warn = ticket && r.kind === "work" ? warnMark(ticket) : null;
    const right = r.kind === "work" ? elapsed(r.since, now) : r.age;
    const title = rowTitle(r);
    // The repo badge ("api + web") ends the second line, so the title keeps the first.
    const sub = [r.sub, badge].filter(Boolean).join(" · ");
    const go = () => {
      if (other) return pickRail({ name: r.factory });
      const to = threadTarget(r, { v2, ...ticketPage() });
      return to.ticket != null ? openTicket(to.ticket, to.view) : openAgent(r);
    };
    return v_flex().id(r.key).px(8).py(5).gap(1).rounded(7).cursor_pointer().bg(on ? t.selected : t.chrome)
      .hover((st) => st.bg(t.hover))
      .when(!!ticket, (el) => el.on_hover(this.menu.hover(r.key)).on_mouse_down("right", this.menu.onContext(r.key, ticket, other)))
      .on_click(go)
      .child(h_flex().min_w_0().gap(6).items_center().text_size(13).text_color(t.foreground)
        .child(this.glyph(t, r))
        .child(div().id(`tt-${r.key}`).flex_1().min_w_0().truncate().tooltip(title).child(title))
        .when(!!ci, (el) => el.child(ci))
        .when(!!unread, (el) => el.child(div().id(`unread-${r.key}`).size(7).flex_none().rounded_full().bg(t.accent).tooltip("New in its chat since you last looked")))
        .when(!!warn, (el) => el.child(div().flex_none().px(5).rounded(7).text_size(10.5).border(1).border_color(t.blocked).text_color(t.blocked).child(warn)))
        .when(!!right, (el) => el.child(div().flex_none().text_size(11.5).text_color(r.kind === "work" ? t.working : t.dim).child(right)))
        .when(!!ticket, (el) => el.child(this.menu.dots(t, { rid: r.key, ticket, all: other, open: go }))))
      .when(!!sub, (el) => el.child(h_flex().pl(20).gap(6).items_center().min_w_0()
        .child(div().flex_1().min_w_0().text_size(11.5).text_color(r.kind === "ask" ? t.blocked : t.muted).truncate().child(sub))
        .when(!!r.note, (el) => el.child(div().flex_none().px(5).rounded(7).text_size(10.5).border(1).border_color(t.accent).text_color(t.accent).tooltip(`Your note outweighs the factory's prompts in every brief: ${r.note}`).child("✎ note")))))
      .when(!!bar, (el) => el.child(h_flex().pl(20).pt(3).child(bar)));
  }

  render() {
    const t = theme();
    const s = status();
    if (!s) return div().size_full().bg(t.chrome);
    const now = Date.now();
    const every = allFactories();
    const rail = switcherView(factoryRows(), every, shared(PICK_KEY), s, spaces().find((x) => x.active)?.branch ?? null);
    const repo = repoFilter();
    const scope = scopeStatus({ all: rail.all.on, s, every, repo });
    const v = sidebarView(scope, liveAgents(), now, v2UI(s) && draft() ? draftRow() : null);
    this.tick = tickMs(v.working, now);
    const tickets = new Map(scope.tickets.map((x) => [`${x.factory ?? ""}:${x.id}`, x]));
    const v2bar = v2Sidebar(s);
    const settledOpen = !!shared(FOLD);
    const workingOpen = v2bar ? !!shared(FOLD_WORK) : true;
    const rows = (list) => list.map((r) => this.row(t, s, r, tickets, now));
    const empty = (text) => div().pl(28).py(4).text_size(12).text_color(t.dim).child(text);
    // A group's header; a fold key makes it clickable, its chevron showing the state.
    const head = (id, text, count, color, fold = null, open = false) => h_flex().id(id).px(8).pt(12).pb(3).gap(6).items_center().text_size(12).font_semibold().text_color(color)
      .child(div().flex_1().child(text))
      .child(div().text_color(t.dim).child(fold ? `${count} ${open ? "▾" : "›"}` : String(count)))
      .when(!!fold, (el) => el.cursor_pointer().hover((st) => st.text_color(t.foreground)).on_click(() => setShared(fold, open ? null : true)));
    const search = h_flex().id("search").mx(4).mt(2).px(8).py(5).gap(8).items_center().rounded(7).cursor_pointer().text_size(13).text_color(t.dim)
      .hover((st) => st.bg(t.hover).text_color(t.muted))
      .on_click(() => openList({ search: true }))
      .child(svg("mods/workspace-chrome/search.svg").size(13).flex_none())
      .child(div().flex_1().min_w_0().truncate().child("Search tickets"));
    // A factory with more than one repo: one repo filter under its name; it drives this list, Tickets and Settings' repo scope.
    const repos = rail.all.on ? [] : repoChoices(factoryRepos(s));
    const subs = h_flex().id("repo-filter").flex_wrap().gap(4).pt(5)
      .children([null, ...repos].map((slug) => {
        const on = slug === repo;
        return div().id(`sub-${slug ?? "all"}`).px(8).py(2).rounded(10).border(1).cursor_pointer().text_size(11.5)
          .border_color(on ? t.accent : t.border).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
          .hover((st) => st.text_color(t.foreground)).tooltip(slug ?? "Every repo of this factory")
          .on_click(() => setRepoFilter(slug)).child(slug ? slug.slice(slug.indexOf("/") + 1) : "all repos");
      }));
    // Under the brand: the factory switcher. Folded, one row naming the shown factory (or All
    // factories) with its daemon dot, repo · branch, what waits on you and a chevron; unfolded,
    // a list of every factory under it. Then the repo filter for a factory with more than one repo.
    const h = rail.header;
    const switchOpen = !!shared(SWITCH);
    const dot = (on) => div().size(7).flex_none().rounded_full().bg(on == null ? t.muted : on ? t.done : t.dim);
    const count = (n) => div().flex_none().px(6).rounded(8).text_size(11).font_semibold().bg(t.blocked).text_color(t.background).child(String(n));
    const pick = (it) => { setShared(SWITCH, null); pickRail(it); };
    const choice = (it) => h_flex().id(`switch-${it.all ? "all" : it.name}`).px(8).py(5).gap(8).items_center().rounded(6).cursor_pointer()
      .bg(it.on ? t.selected : t.raised).hover((st) => st.bg(t.hover)).tooltip(it.tip).on_click(() => pick(it))
      .child(it.all ? div().w(7).flex_none().text_size(11).text_color(t.muted).child("∗") : dot(it.daemon))
      .child(v_flex().flex_1().min_w_0()
        .child(div().truncate().text_size(13).text_color(t.foreground).when(it.on, (el) => el.font_semibold()).child(it.name))
        .child(div().truncate().text_size(11).text_color(it.daemon === false ? t.dim : t.muted).child(it.sub)))
      .when(it.waiting > 0, (el) => el.child(count(it.waiting)))
      .when(!!it.key, (el) => el.child(div().flex_none().w(30).text_right().text_size(10.5).text_color(t.dim).child(it.key)));
    const list = v_flex().id("switch-list").mt(4).p(4).gap(1).rounded(8).border(1).border_color(t.border).bg(t.raised)
      .child(choice(rail.all))
      .child(div().mx(8).my(3).h(1).bg(t.border))
      .children(rail.items.map(choice))
      .child(div().mx(8).my(3).h(1).bg(t.border))
      .child(h_flex().id("switch-more").px(8).py(5).gap(8).items_center().rounded(6).cursor_pointer().text_size(12.5).text_color(t.muted)
        .hover((st) => st.bg(t.hover).text_color(t.foreground)).on_click(() => { setShared(SWITCH, null); openPicker(); })
        .child(div().w(7).flex_none().child("+")).child(div().flex_1().child("Add or find a factory")).child(div().text_size(10.5).text_color(t.dim).child("⌘K")));
    const head2 = v_flex().id("rail-header").pt(8).pb(2)
      .child(h_flex().id("switcher").px(8).py(6).gap(8).items_center().rounded(8).cursor_pointer()
        .bg(switchOpen ? t.hover : t.chrome).hover((st) => st.bg(t.hover))
        .tooltip(switchOpen ? "Close the factory list" : "Switch factory (⌘G 1–9, ⌘G A for all)")
        .on_click(() => setShared(SWITCH, switchOpen ? null : true))
        .child(dot(h.daemon))
        .child(v_flex().flex_1().min_w_0()
          .child(div().truncate().text_size(14).font_semibold().text_color(t.foreground).child(h.title))
          .when(!!h.sub, (el) => el.child(div().truncate().text_size(11.5).text_color(t.muted).child(h.sub))))
        .when(h.waiting > 0, (el) => el.child(count(h.waiting)))
        .when(!switchOpen && rail.elsewhere > 0, (el) => el.child(div().size(6).flex_none().rounded_full().bg(t.blocked).tooltip(`${rail.elsewhere} waiting in other factories`)))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(switchOpen ? "▴" : "▾")))
      .when(switchOpen, (el) => el.child(list))
      .when(repos.length > 0, (el) => el.child(subs.px(8)));
    const drafts = [
      head("drafts", "Drafts", v.drafts.length, t.muted),
      ...rows(v.drafts),
    ];
    // "+ New ticket": the blank new-ticket page (lib/draft.js) on the V2 page; the dialog (actions.js newAsk) without it, as `n` on Tickets.
    const newBtn = h_flex().id("new-ticket").mx(4).mt(2).px(8).py(5).gap(8).items_center().rounded(7).cursor_pointer().text_size(13).text_color(t.accent)
      .hover((st) => st.bg(t.hover)).tooltip("Start a new ticket").on_click(() => (v2UI(s) ? (openDraft(), page("ticket")) : act({ kind: "new" })))
      .child(div().w(13).flex_none().text_center().child("+")).child(div().flex_1().min_w_0().truncate().child("New ticket"));
    const waiting = [
      head("waiting", "Waiting on you", v.waiting.length, t.blocked),
      ...rows(v.waiting),
    ];
    const working = [
      head("working", "Working", v.working.length, t.muted, v2bar ? FOLD_WORK : null, workingOpen),
      ...(workingOpen ? (v.working.length ? rows(v.working) : [empty("Nothing running.")]) : []),
    ];
    const settled = [
      head("settled", "Settled", v.settledCount, t.muted, FOLD, settledOpen),
      ...(settledOpen ? (v.settled.length ? rows(v.settled) : [empty("Nothing settled this week.")]) : []),
    ];
    // The v2 sidebar: Waiting on you at the top, Working and Settled pinned to the bottom (a
    // spacer fills the gap when the list is short), the queue line gone. Off keeps today's.
    if (v2bar) return h_flex().id("tickets-rail").size_full().bg(t.chrome).child(v_flex().id("tickets").flex_1().min_w_0().h_full().bg(t.chrome).overflow_y_scroll()
      .child(v_flex().flex_none().w_full().min_h_full().px(8)
        .child(head2)
        .child(search)
        .child(newBtn)
        .when(v.drafts.length > 0, (el) => el.children(drafts))
        .when(v.waiting.length > 0, (el) => el.children(waiting))
        .child(div().flex_1().min_h(12))
        .children([...working, ...settled])
        .child(div().h(8))));
    // One column inside the scroll area: rows keep their height and scroll, never squeeze.
    return h_flex().id("tickets-rail").size_full().bg(t.chrome).child(v_flex().id("tickets").flex_1().min_w_0().h_full().bg(t.chrome).overflow_y_scroll().child(v_flex().flex_none().w_full().px(8)
      .child(head2)
      .child(search)
      .when(v.waiting.length > 0, (el) => el.children(waiting))
      .children(working)
      .when(!!v.quiet, (el) => el.child(div().id("quiet").mt(6).px(8).py(5).rounded(6).cursor_pointer().truncate().text_size(12).text_color(t.dim)
        .hover((st) => st.bg(t.hover).text_color(t.muted))
        .on_click(() => openList({ filter: "queue" }))
        .child(v.quiet.text)))
      .children(settled)
      .child(div().h(8))));
  }
}
