// The ticket row's popup menu (Tickets page, sidebar lists): Open, Rename, Open in IDE, Run on cloud, Settle. Opens on a
// right click or the row's hover "…". The menu itself is pure (ticketMenu, menuKey) so it's tested;
// menuView draws it. Rename and Run on cloud go through the same dialogs as the action keys (act).
import { div } from "gpui-kit";
import { v_flex, Popup } from "gpui-base";
import { cloudAsk, ideAsk, settleAsk } from "./actions.js";
import { act } from "./store.js";

const PICK_FIRST = "Pick a factory first";

// `all`: the row is another factory's (All factories), which Open can reach but the CLI here can't act on.
export function ticketMenu(ticket, all = false) {
  const cloud = all ? PICK_FIRST : cloudAsk(ticket).error?.replace(/^#\d+ /, "") ?? null;
  return [
    { id: "open", label: "Open", reason: null },
    { id: "rename", label: "Rename…", reason: all ? PICK_FIRST : null },
    { id: "ide", label: "Open in IDE", reason: all ? PICK_FIRST : ideAsk(ticket).error?.replace(/^#\d+ /, "") ?? null },
    { id: "cloud", label: "Run on cloud", reason: cloud },
    { id: "settle", label: "Settle…", reason: all ? PICK_FIRST : settleAsk(ticket).error?.replace(/^#\d+ /, "") ?? null },
  ];
}

export const firstEnabled = (items) => Math.max(0, items.findIndex((i) => !i.reason));

// Arrows move over the enabled items (wrapping), Enter picks, Esc closes. null: not a menu key.
export function menuKey(key, items, at) {
  if (key === "escape") return { close: true };
  if (key === "enter") return items[at] && !items[at].reason ? { pick: items[at].id } : {};
  const step = key === "down" || key === "j" ? 1 : key === "up" || key === "k" ? -1 : 0;
  if (!step) return null;
  for (let n = 1; n <= items.length; n++) {
    const i = (at + step * n + items.length * n) % items.length;
    if (!items[i].reason) return { at: i };
  }
  return {};
}

// What a pick does. `open` is the page's own way of opening the row.
export function pickItem(id, ticket, open) {
  if (id === "open") return open();
  act({ kind: id }, ticket);
}

// The menu's body. `handle`: its focus handle (the caller focuses it on open); `on`: { pick(id, cx), close(cx), move(at, cx) }.
export function menuView(t, { rid, items, at, handle, on }) {
  return v_flex().id(`menu-${rid}`).track_focus(handle).w(200).p(4).gap(1).rounded(8).border(1).border_color(t.border).bg(t.popover).text_size(13)
    .on_mouse_down_out((_e, cx) => on.close(cx))
    .on_key_down((e, cx) => {
      const r = menuKey(e.key, items, at);
      if (!r) return;
      cx.stop_propagation();
      if (r.close) on.close(cx);
      else if (r.pick) on.pick(r.pick, cx);
      else if (r.at != null) on.move(r.at, cx);
    })
    .children(items.map((it, i) => v_flex().id(`mi-${rid}-${it.id}`).px(8).py(5).rounded(5).gap(1)
      .when(i === at, (el) => el.bg(t.hover))
      .when(!it.reason, (el) => el.cursor_pointer().hover((st) => st.bg(t.hover)).on_click((_e, cx) => on.pick(it.id, cx)))
      .child(div().text_color(it.reason ? t.dim : t.foreground).child(it.label))
      .when(!!it.reason, (el) => el.child(div().text_size(11).text_color(t.dim).child(it.reason)))));
}

// One per page, made in init(): which row's menu is open, which row the pointer is on, and the two ways in.
export class RowMenu {
  constructor(cx) {
    this.cx = cx;
    this.handle = cx.focus_handle();
    this.open = null; // { rid, at }
    this.hovered = null;
  }

  hover(rid) {
    return (on, cx) => {
      if (on && this.hovered !== rid) { this.hovered = rid; cx.notify(); }
      else if (!on && this.hovered === rid) { this.hovered = null; cx.notify(); }
    };
  }

  show(rid, items, cx) {
    this.open = { rid, at: firstEnabled(items) };
    cx.notify();
    // The popup takes its keyboard once it is painted.
    this.cx.spawn(async (acx) => { await new Promise((done) => acx.timer.after(40, done)); this.handle.focus(); });
  }

  close(cx) { this.open = null; cx?.notify(); }

  // The right click on a row.
  onContext(rid, ticket, all) {
    return (e, cx) => { cx.stop_propagation(); this.show(rid, ticketMenu(ticket, all), cx); };
  }

  // The row's "…": clear only while the pointer is on the row or its menu is open; its popup holds the menu.
  dots(t, { rid, ticket, all, open }) {
    const items = ticketMenu(ticket, all);
    const shown = this.open?.rid === rid;
    const button = div().id(`dots-${rid}`).w(22).h(20).flex_none().rounded(5).flex().items_center().justify_center().cursor_pointer()
      .text_color(t.muted).opacity(shown || this.hovered === rid ? 1 : 0).hover((st) => st.bg(t.hover).text_color(t.foreground))
      .tooltip("More")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); this.show(rid, items, cx); })
      .child("…");
    const on = { close: (cx) => this.close(cx), move: (at, cx) => { this.open = { rid, at }; cx.notify(); },
      pick: (id, cx) => { this.close(cx); pickItem(id, ticket, open); } };
    return Popup.new(`menu-pop-${rid}`, button).flex_none().anchor("bottom_right")
      .when(shown, (el) => el.content(menuView(t, { rid, items, at: this.open.at, handle: this.handle, on })));
  }
}
