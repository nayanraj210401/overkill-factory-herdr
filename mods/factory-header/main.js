import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { theme, layout, shared, nextCommand, checking } from "herdr";
import { activePage, keyRange } from "./lib/pages.js";
import { openTarget, openFile } from "./lib/fileview.js";
import { currentTicket } from "./lib/model.js";
import { status, pickedTicket } from "./lib/store.js";

// Breadcrumb (factory › page) and the keys that work everywhere in factory mode.
// ⌘O lands here (every page shows the header) and opens the file the shown page selected.
export default class FactoryHeader extends View {
  init(_props, cx) {
    if (checking()) return;
    cx.spawn(async (cx) => {
      for (;;) {
        if ((await nextCommand()).endsWith("open")) await openFile(openTarget(activePage(layout()).id));
        cx.notify();
      }
    });
  }

  render() {
    const t = theme();
    const p = activePage(layout());
    const s = status();
    const name = s?.factory.name ?? "factory";
    const ticket = p.id === "ticket" && s ? currentTicket(s.tickets, pickedTicket()) : null;
    const title = ticket ? `#${ticket.id} ${ticket.title}` : p.title;
    return h_flex().size_full().px(16).gap(6).items_center().bg(t.canvas).border_b(1).border_color(t.border).text_size(14)
      .child(div().flex_none().text_color(t.muted).child(`${name} ›`))
      .child(div().id("crumb-title").flex_1().min_w_0().truncate().font_semibold().text_color(t.foreground).tooltip(title).child(title))
      .child(div().flex_none().text_size(12).text_color(t.dim).child(`${keyRange()} pages · ⌘⇧F back to Herdr`));
  }
}
