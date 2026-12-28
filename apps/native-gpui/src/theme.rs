//! Kova 主题配色（对齐 Kova 桌面版默认暗色视觉基调；组件层复用的主题函数全部在这里实现）。
use gpui::{div, prelude::*, svg, Hsla, Svg, Rgba};
use std::sync::atomic::{AtomicBool, Ordering};

static IS_LIGHT: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Default)]
pub struct Preferences {
    pub autocorrect: bool,
    pub theme: String,
}

pub const CHAT: u32 = 0x141414;
pub const TEXT: u32 = 0xebebeb;
pub const MUTED: u32 = 0x969696;
pub const ACCENT: u32 = 0x4da3f5;
pub const COLUMN: f32 = 832.;

pub fn is_light() -> bool {
    IS_LIGHT.load(Ordering::Relaxed)
}

pub fn set_light(light: bool) {
    IS_LIGHT.store(light, Ordering::Relaxed);
}

pub fn rgba_from(hex: u32, a: f32) -> Hsla {
    let r: Hsla = gpui::rgb(hex).into();
    Hsla { a, ..r }
}

pub fn accent_color() -> Hsla {
    gpui::rgb(ACCENT).into()
}

pub fn content(alpha: f32) -> Hsla {
    if is_light() {
        rgba_from(0x181818, alpha)
    } else {
        rgba_from(0xebebeb, alpha)
    }
}

pub fn text_selection() -> Hsla {
    rgba_from(ACCENT, 0.32)
}

pub fn background_base() -> Hsla {
    if is_light() {
        rgba_from(0xffffff, 1.0)
    } else {
        rgba_from(CHAT, 1.0)
    }
}

pub fn shell_fill() -> Hsla {
    if is_light() {
        rgba_from(0xf5f5f7, 1.0)
    } else {
        rgba_from(0x111111, 1.0)
    }
}

pub fn pane_fill() -> Hsla {
    if is_light() {
        rgba_from(0xffffff, 1.0)
    } else {
        rgba_from(0x181818, 1.0)
    }
}

pub fn floating_fill() -> Hsla {
    if is_light() {
        rgba_from(0xffffff, 1.0)
    } else {
        rgba_from(0x222222, 1.0)
    }
}

pub fn composer_fill() -> Hsla {
    if is_light() {
        rgba_from(0xf3f3f5, 1.0)
    } else {
        rgba_from(0x1f1f21, 1.0)
    }
}

pub fn composer_border(_focused: bool) -> Hsla {
    content(0.12)
}

pub fn user_bubble_fill() -> Hsla {
    if is_light() {
        rgba_from(0xefefef, 1.0)
    } else {
        rgba_from(0x272729, 1.0)
    }
}

pub fn section_label(label: impl Into<gpui::SharedString>) -> gpui::Div {
    div()
        .text_size(gpui::px(11.))
        .font_weight(gpui::FontWeight::MEDIUM)
        .text_color(content(0.5))
        .child(label.into())
}

pub fn icon(path: &'static str, side: f32) -> Svg {
    svg()
        .path(path)
        .size(gpui::px(side))
        .text_color(content(0.75))
}

pub fn syntax_color(kind: &str) -> Hsla {
    match kind {
        "keyword" => rgba_from(0xc792ea, 1.0),
        "string" => rgba_from(0xc3e88d, 1.0),
        "comment" => rgba_from(0x7d8799, 1.0),
        _ => content(0.85),
    }
}

pub fn diff_background(add: bool) -> Hsla {
    if add {
        rgba_from(0x2ea043, 0.14)
    } else {
        rgba_from(0xf85149, 0.14)
    }
}

pub fn diff_foreground(add: bool) -> Hsla {
    if add {
        rgba_from(0x4ade80, 1.0)
    } else {
        rgba_from(0xf87171, 1.0)
    }
}

impl gpui::Global for Preferences {}

pub fn black(alpha: f32) -> Hsla {
    rgba_from(0x000000, alpha)
}

pub fn icon_button(id: &str, icon_path: &'static str, _side: f32) -> gpui::Stateful<gpui::Div> {
    div().id(gpui::SharedString::from(id.to_string())).w(gpui::px(28.)).h(gpui::px(28.)).flex().items_center().justify_center().rounded(gpui::px(6.)).cursor_pointer().child(icon(icon_path, 16.))
}
