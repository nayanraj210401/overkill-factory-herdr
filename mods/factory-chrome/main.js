import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, props, nextCommand, checking } from "herdr";
import { compact } from "./lib/model.js";
import { waitingOf, needsChip, sumUsage } from "./lib/sidebar.js";
import { startLoader, state, wake, factoryRows, allFactories, allOn, switchFactory, stepFactory } from "./lib/store.js";

// Top of the sidebar: a thin strip that keeps the window's drag area and the traffic lights' room,
// and holds the amber "N needs you" chip only while something waits (a click goes to the first
// factory that does). With props.footer: the budget bar. The strip is always shown, so it runs
// the one status.json loader for every mod, and takes `factory-chrome.needs-next` / `needs-prev`
// (⌘J and ⇧⌘J in keys.json).
export default class FactoryChrome extends View {
  init(_props, cx) {
    if (props()?.footer) return;
    startLoader(cx);
    if (checking()) return;
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c.endsWith("needs-next")) stepFactory(1);
        else if (c.endsWith("needs-prev")) stepFactory(-1);
        cx.notify();
      }
    });
  }

  // All factories: input and output, summed over every factory, on one line; the bar tracks the higher percentage.
  footerAll(t) {
    const u = sumUsage(allFactories());
    const part = (name, k) => `${name} ${compact(u.used[k])}${u.limit[k] ? ` / ${compact(u.limit[k])} (${Math.round(u.pct[k] * 100)}%)` : ""}`;
    const used = Math.max(u.pct.input ?? 0, u.pct.output ?? 0);
    return v_flex().size_full().px(16).py(8).gap(5).bg(t.chrome).border_t(1).border_color(t.border).text_size(11.5).text_color(t.muted)
      .child(div().child(`Today ${part("in", "input")} · ${part("out", "output")}`))
      .child(div().h(4).w_full().rounded(2).bg(t.raised)
        .child(div().h(4).w(`${Math.min(100, used * 100).toFixed(1)}%`).rounded(2).bg(used > 0.8 ? t.blocked : t.accent)));
  }

  footer(t, s) {
    if (allOn()) return this.footerAll(t);
    const used = s.today.tokens.input / s.today.budget.input;
    return v_flex().size_full().px(16).py(8).gap(5).bg(t.chrome).border_t(1).border_color(t.border).text_size(11.5).text_color(t.muted)
      .child(h_flex().child(div().flex_1().child(`Today ${compact(s.today.tokens.input)} / ${compact(s.today.budget.input)} in`)).child(`$${s.today.usd.toFixed(2)}`))
      .child(div().h(4).w_full().rounded(2).bg(t.raised)
        .child(div().h(4).w(`${Math.min(100, used * 100).toFixed(1)}%`).rounded(2).bg(used > 0.8 ? t.blocked : t.accent)));
  }

  // "N needs you": every factory's waiting count (lib/sidebar.js waitingOf, the rail badge's number),
  // amber from the theme's blocked colour; only drawn when N > 0.
  chip(t) {
    const every = allFactories();
    const c = needsChip(factoryRows().map((r) => ({ name: r.name, waiting: waitingOf(r, every.find((e) => e.factory.name === r.name)) })));
    if (!c) return null;
    return h_flex().id("needs-chip").flex_none().h(20).px(9).gap(5).items_center().rounded(10).bg(t.raised).border_1().border_color(t.blocked)
      .text_size(11.5).font_semibold().text_color(t.blocked).cursor_pointer()
      .hover((st) => st.bg(t.hover))
      .tooltip(`Go to ${c.name}`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()) // not a window drag
      .on_click(() => switchFactory(c.name))
      .child(div().size(6).rounded_full().bg(t.blocked))
      .child(c.text);
  }

  render() {
    const t = theme();
    const { status: s } = state();
    if (props()?.footer) return s ? this.footer(t, s) : div().size_full().bg(t.chrome);
    wake();
    return h_flex().size_full().px(12).items_center().justify_end().bg(t.chrome).children([this.chip(t)].filter(Boolean));
  }
}
