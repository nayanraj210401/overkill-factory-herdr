// The "Pick a factory" page Blueprint and the Settings repo scope show under All factories: they are per
// factory, so they can't merge. One button per factory; it switches the factory the way the rail does.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme } from "herdr";
import { pickChoices } from "./scope.js";
import { factoryRows, pickRail } from "./store.js";

export function pickOne(title) {
  const t = theme();
  return v_flex().id("pick-one").size_full().p(24).gap(10).bg(t.background).rounded(10).text_size(13)
    .child(div().text_size(18).font_semibold().text_color(t.foreground).child("Pick a factory"))
    .child(div().text_color(t.muted).child(`${title} is per factory, so it can't merge. Pick the one to open:`))
    .child(h_flex().gap(8).flex_wrap().pt(6).children(pickChoices(factoryRows()).map((c) => v_flex().id(`pick-${c.name}`).px(14).py(8).gap(2).rounded(8).border(1).border_color(t.border).bg(t.surface)
      .cursor_pointer().hover((st) => st.bg(t.hover)).on_click(() => pickRail({ name: c.name }))
      .child(div().font_semibold().text_color(t.foreground).child(c.name))
      .when(!!c.sub, (el) => el.child(div().text_size(11.5).text_color(t.dim).child(c.sub))))));
}
