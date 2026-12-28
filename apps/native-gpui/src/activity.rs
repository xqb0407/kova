use gpui::{AnyElement, IntoElement, prelude::*, px, rgb, div};

pub fn file_icon(label: &str, side: f32) -> AnyElement {
    let ext = label.rsplit('.').next().unwrap_or("txt").chars().take(4).collect::<String>().to_uppercase();
    div()
        .w(px(side * 1.4))
        .h(px(side))
        .flex()
        .items_center()
        .justify_center()
        .rounded(px(3.))
        .bg(gpui::rgb(0x2b2f38))
        .text_color(gpui::rgb(0xb8c0d0))
        .text_size(px((side * 0.45).max(6.)))
        .child(ext)
        .into_any_element()
}
