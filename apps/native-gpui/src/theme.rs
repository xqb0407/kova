//! Kova 主题 token（严格对齐 apps/desktop/app/styles/globals.css 的 :root / .dark 与 DESIGN.md）。
use gpui::{div, prelude::*, svg, Hsla, Svg};

static LIGHT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

#[derive(Clone, Default)]
pub struct Preferences {
    pub autocorrect: bool,
    pub theme: String,
}
impl gpui::Global for Preferences {}

pub const CHAT: u32 = 0x171717;
pub const TEXT: u32 = 0x181818;
pub const MUTED: u32 = 0x737373;
pub const ACCENT: u32 = 0x2f7ef7;

pub fn is_light() -> bool {
    LIGHT.load(std::sync::atomic::Ordering::Relaxed)
}

pub fn set_light(light: bool) {
    LIGHT.store(light, std::sync::atomic::Ordering::Relaxed);
}

pub fn rgba_from(hex: u32, a: f32) -> Hsla {
    let h: Hsla = gpui::rgb(hex).into();
    Hsla { a, ..h }
}

/// --background（浅色纯白 #fff / 深色 oklch(0.145)）
pub fn background() -> Hsla {
    if is_light() { rgba_from(0xffffff, 1.0) } else { rgba_from(0x181818, 1.0) }
}
pub fn background_base() -> Hsla {
    background()
}

/// --surface / --sidebar：侧栏、壳层微灰底（浅色 oklch 0.97~0.985）
pub fn surface() -> Hsla {
    if is_light() { rgba_from(0xf6f6f7, 1.0) } else { rgba_from(0x232323, 1.0) }
}
pub fn shell_fill() -> Hsla {
    surface()
}
pub fn sidebar_fill() -> Hsla {
    surface()
}

/// --foreground（浅色 oklch(0.145) ≈ #181818 / 深色 oklch(0.985)）
pub fn foreground() -> Hsla {
    if is_light() { rgba_from(0x181818, 1.0) } else { rgba_from(0xf8f8f8, 1.0) }
}
/// --muted-foreground：承载信息的次要文字（满色不加透明度，符合 Muted Text Rule）
pub fn muted_foreground() -> Hsla {
    if is_light() { rgba_from(0x737373, 1.0) } else { rgba_from(0xb0b0b0, 1.0) }
}
pub fn placeholder() -> Hsla {
    if is_light() { rgba_from(0xbcbcbc, 1.0) } else { rgba_from(0x8a8a8a, 1.0) }
}

/// --border（浅色 oklch 0.922 / 深色 10% 白）
pub fn border() -> Hsla {
    if is_light() { rgba_from(0xe5e5e5, 1.0) } else { rgba_from(0xffffff, 0.1) }
}
pub fn border_soft() -> Hsla {
    if is_light() { rgba_from(0xe5e5e5, 0.55) } else { rgba_from(0xffffff, 0.06) }
}

/// --hover：rgb(0 0 0 / 0.04)（浅色） / 6% 白（深色）
pub fn hover_bg() -> Hsla {
    if is_light() { rgba_from(0x000000, 0.04) } else { rgba_from(0xffffff, 0.06) }
}

/// --muted（浅色 oklch 0.97）：用户气泡底色 bg-muted、文件 chip 底
pub fn muted() -> Hsla {
    if is_light() { rgba_from(0xf4f4f5, 1.0) } else { rgba_from(0x303030, 1.0) }
}
pub fn selected() -> Hsla {
    hover_bg()
}

/// 主按钮蓝（用户桌面版当前主题强调色，同截图里「发送」「知道了」按钮）
pub fn primary() -> Hsla {
    rgba_from(0x2f7ef7, 1.0)
}
pub fn primary_foreground() -> Hsla {
    rgba_from(0xffffff, 1.0)
}
pub fn accent_color() -> Hsla {
    primary()
}

/// 兼容 monocode 抽取组件使用的 content(alpha)
pub fn content(alpha: f32) -> Hsla {
    if is_light() { rgba_from(0x181818, alpha) } else { rgba_from(0xf8f8f8, alpha) }
}
pub fn pane_fill() -> Hsla {
    if is_light() { rgba_from(0xffffff, 1.0) } else { rgba_from(0x252525, 1.0) }
}
pub fn floating_fill() -> Hsla {
    if is_light() { rgba_from(0xffffff, 1.0) } else { rgba_from(0x2c2c2c, 1.0) }
}
pub fn composer_fill() -> Hsla {
    background()
}
pub fn composer_hairline() -> Hsla {
    if is_light() { rgba_from(0x000000, 0.06) } else { rgba_from(0xffffff, 0.09) }
}
pub fn composer_border(_focused: bool) -> Hsla {
    composer_hairline()
}
pub fn user_bubble_fill() -> Hsla {
    muted()
}
pub fn text_selection() -> Hsla {
    rgba_from(0x2f7ef7, 0.22)
}

/// --code-surface：浅色下 code-mix 4% foreground + background ≈ #f5f5f5
pub fn code_surface() -> Hsla {
    if is_light() { rgba_from(0xf6f6f7, 1.0) } else { rgba_from(0x232323, 1.0) }
}

pub fn black(alpha: f32) -> Hsla {
    rgba_from(0x000000, alpha)
}
pub fn shadow() -> Vec<gpui::BoxShadow> {
    vec![gpui::BoxShadow::new(gpui::px(0.), gpui::px(6.), rgba_from(0x000000, if is_light() { 0.08 } else { 0.4 })).blur_radius(gpui::px(20.))]
}

pub fn section_label(label: impl Into<gpui::SharedString>) -> gpui::Div {
    div()
        .text_size(gpui::px(12.))
        .font_weight(gpui::FontWeight::MEDIUM)
        .text_color(muted_foreground())
        .child(label.into())
}

pub fn icon(path: &'static str, side: f32) -> Svg {
    svg().path(path).size(gpui::px(side)).text_color(muted_foreground())
}

pub fn icon_button(id: &str, icon_path: &'static str, _side: f32) -> gpui::Stateful<gpui::Div> {
    div()
        .id(gpui::SharedString::from(id.to_string()))
        .w(gpui::px(28.))
        .h(gpui::px(28.))
        .flex()
        .items_center()
        .justify_center()
        .rounded(gpui::px(8.))
        .cursor_pointer()
        .hover(|h| h.bg(hover_bg()))
        .child(icon(icon_path, 16.))
}

pub fn syntax_color(kind: &str) -> Hsla {
    match kind {
        "keyword" => rgba_from(0x7c3aed, 1.0),
        "string" => rgba_from(0x15803d, 1.0),
        "comment" => rgba_from(0x8a8a8a, 1.0),
        _ => foreground(),
    }
}

pub fn diff_background(add: bool) -> Hsla {
    if add { rgba_from(0x22c55e, 0.12) } else { rgba_from(0xef4444, 0.12) }
}
pub fn diff_foreground(add: bool) -> Hsla {
    if add { rgba_from(0x16a34a, 1.0) } else { rgba_from(0xdc2626, 1.0) }
}
