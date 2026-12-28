use gpui::{AnyElement, IntoElement, prelude::*, px, rgb, div};

pub fn file_icon(label: &str, side: f32) -> AnyElement {
    let ext = label.rsplit('.').next().unwrap_or("txt").chars().take(4).collect::<String>().to_uppercase();
    let bg = crate::theme::muted();
    let fg = crate::theme::muted_foreground();
    div()
        .w(px((side * 1.4).max(16.)))
        .h(px(side.max(14.)))
        .flex()
        .items_center()
        .justify_center()
        .rounded(px(3.))
        .bg(bg)
        .text_color(fg)
        .text_size(px((side * 0.45).max(7.)))
        .child(ext)
        .into_any_element()
}
