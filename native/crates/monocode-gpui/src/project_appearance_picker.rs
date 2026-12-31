//! Kova 风格「工作区图标」选择器：新建工作区与编辑工作区共用。
//!
//! 对齐桌面端 `ProjectAppearancePicker`：
//! - 触发按钮显示当前项目徽章（图片/头像/彩色吉祥物），未设置时回退文件夹；
//! - 弹出面板单排页签：图标 / 经典 / 趣味 / 机器人 / 涂鸦 / 像素；
//! - 图标档：默认 + 9 个 Kova 主色 swatch + 12 吉祥物 + 146 Bootstrap 线条图标；
//! - 头像档：每种风格 32 个头像，右上「换一批」切换预生成的批次；
//! - 右上「随机」/「恢复默认」与 Kova 同语义；头像与吉祥物/图片互斥。
use crate::popover::{Anchor, AnchorSlot, popover};
use crate::theme::*;
use gpui::{
    AnyElement, App, Context, EventEmitter, FocusHandle, Focusable, Hsla, ObjectFit, Render,
    Role, ScrollHandle, SharedString, Window, div, img, point, prelude::*, px,
    rgb, svg,
};
use monocode_core::project_appearance::{COLORS, ProjectAppearance};
use monocode_core::project_appearance_data as data;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Pane {
    Glyph,
    Avatar(usize),
}

impl Pane {
    fn style_id(self) -> Option<&'static str> {
        match self {
            Self::Glyph => None,
            Self::Avatar(ix) => data::AVATAR_STYLES.get(ix).map(|(id, _)| *id),
        }
    }
    fn label(self) -> &'static str {
        match self {
            Self::Glyph => "图标",
            Self::Avatar(ix) => data::AVATAR_STYLES.get(ix).map(|(_, label)| *label).unwrap_or("头像"),
        }
    }
}

pub(crate) enum Event {
    Changed(ProjectAppearance),
}

pub(crate) struct ProjectAppearancePicker {
    project: String,
    appearance: ProjectAppearance,
    pane: Pane,
    roll: usize,
    open: bool,
    trigger: AnchorSlot,
    region: AnchorSlot,
    focus: FocusHandle,
    grid_scroll: ScrollHandle,
}

impl EventEmitter<Event> for ProjectAppearancePicker {}
impl Focusable for ProjectAppearancePicker {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

fn initial_pane(appearance: &ProjectAppearance) -> Pane {
    if let Some(avatar) = appearance.avatar.as_deref() {
        for (ix, (style, _)) in data::AVATAR_STYLES.iter().enumerate() {
            if avatar.starts_with(&format!("dicebear:{style}:")) {
                return Pane::Avatar(ix);
            }
        }
        return Pane::Avatar(0);
    }
    Pane::Glyph
}

fn hex6_to_u32(value: &str) -> Option<u32> {
    let hex = value.strip_prefix('#').unwrap_or(value);
    (hex.len() == 6)
        .then(|| u32::from_str_radix(hex, 16).ok())
        .flatten()
}

fn mix(a: Hsla, b: Hsla, t: f32) -> Hsla {
    gpui::hsla(
        a.h + (b.h - a.h) * t,
        a.s + (b.s - a.s) * t,
        a.l + (b.l - a.l) * t,
        a.a + (b.a - a.a) * t,
    )
}

fn glyph_asset(value: &str) -> Option<String> {
    if data::is_mascot_glyph(value) {
        return Some(format!("kova/mascot/{value}.svg"));
    }
    value
        .strip_prefix("dicebear:icons:")
        .filter(|name| data::is_dicebear_icon_name(name))
        .map(|name| format!("kova/line/{name}.svg"))
}

fn avatar_asset(value: &str) -> Option<String> {
    if data::AVATAR_PRESET_IDS.contains(&value) {
        return Some(format!("kova/gaze-preset/{value}.svg"));
    }
    let rest = value.strip_prefix("dicebear:")?;
    let mut parts = rest.split(':');
    let style = parts.next()?;
    let _bg = parts.next()?;
    let seed = parts.next()?;
    if parts.next().is_some() || !data::AVATAR_STYLES.iter().any(|(id, _)| *id == style) {
        return None;
    }
    let (roll, index) = if let Some(index) = seed.strip_prefix("icon") {
        (0usize, index.parse::<usize>().ok()?)
    } else {
        let (roll, index) = seed.split_once("icon")?;
        (roll.parse::<usize>().ok()?, index.parse::<usize>().ok()?)
    };
    (roll < data::AVATAR_ROLLS && index < data::AVATAR_CELLS)
        .then(|| format!("kova/{style}/{roll}/{index}.svg"))
}

fn avatar_value(style: &str, roll: usize, index: usize) -> String {
    let seed = if roll == 0 {
        format!("icon{index}")
    } else {
        format!("{roll}icon{index}")
    };
    let bg = data::AVATAR_BACKGROUNDS
        [(seed.as_bytes()[0] as usize + seed.len()) % data::AVATAR_BACKGROUNDS.len()];
    format!("dicebear:{style}:{bg}:{seed}")
}

/// 项目徽章（Kova ProjectBadge）：图片 > 头像 > 着色吉祥物；都没有返回 None。
pub(crate) fn badge(appearance: &ProjectAppearance, side: f32) -> Option<AnyElement> {
    if let Some(path) = appearance.logo.as_ref() {
        return Some(
            crate::image_memory::thumbnail(std::path::PathBuf::from(path))
                .size(px(side))
                .rounded(px((side * 0.18).min(6.)))
                .object_fit(ObjectFit::Cover)
                .flex_shrink_0()
                .into_any_element(),
        );
    }
    if let Some(avatar) = appearance.avatar.as_deref() {
        if let Some(path) = avatar_asset(avatar) {
            return Some(
                img(path)
                    .size(px(side))
                    .rounded(px((side * 0.18).min(6.)))
                    .object_fit(ObjectFit::Cover)
                    .flex_shrink_0()
                    .into_any_element(),
            );
        }
        // 宿主可能有本机未预生成的随机风格头像：用背景色 + 通用图标兜底。
        let bg: Option<Hsla> = avatar
            .strip_prefix("dicebear:")
            .and_then(|rest| rest.split(':').nth(1))
            .and_then(hex6_to_u32)
            .map(|color| rgb(color).into());
        let mut tile = div()
            .size(px(side))
            .flex_shrink_0()
            .rounded(px((side * 0.18).min(6.)))
            .flex()
            .items_center()
            .justify_center();
        tile = match bg {
            Some(color) => tile.bg(color).child(icon("smile", side * 0.62).text_color(gpui::white())),
            None => tile
                .bg(content(0.1))
                .child(icon("smile", side * 0.62).text_color(content(0.8))),
        };
        return Some(tile.into_any_element());
    }
    if let Some(glyph) = appearance.glyph.as_deref()
        && let Some(path) = glyph_asset(glyph)
    {
        let ink = appearance
            .color
            .map(|color| mix(rgb(color).into(), content(1.), 0.18))
            .unwrap_or_else(|| content(0.85));
        let wash = appearance
            .color
            .map(|color| {
                let mut c: Hsla = rgb(color).into();
                c.a = 0.13;
                c
            })
            .unwrap_or_else(|| content(0.08));
        return Some(
            div()
                .size(px(side))
                .flex_shrink_0()
                .rounded(px((side * 0.18).min(6.)))
                .bg(wash)
                .flex()
                .items_center()
                .justify_center()
                .child(
                    svg()
                        .path(path)
                        .size(px(side * 0.8))
                        .text_color(ink)
                        .flex_shrink_0(),
                )
                .into_any_element(),
        );
    }
    None
}

impl ProjectAppearancePicker {
    pub(crate) fn new(
        project: String,
        appearance: ProjectAppearance,
        cx: &mut Context<Self>,
    ) -> Self {
        let pane = initial_pane(&appearance);
        Self {
            project,
            appearance,
            pane,
            roll: 0,
            open: false,
            trigger: AnchorSlot::default(),
            region: AnchorSlot::default(),
            focus: cx.focus_handle(),
            grid_scroll: ScrollHandle::new(),
        }
    }

    pub(crate) fn appearance(&self) -> &ProjectAppearance {
        &self.appearance
    }

    pub(crate) fn close(&mut self, cx: &mut Context<Self>) {
        if self.open {
            self.open = false;
            cx.notify();
        }
    }

    fn changed(&mut self, cx: &mut Context<Self>) {
        self.appearance.normalize();
        cx.emit(Event::Changed(self.appearance.clone()));
        cx.notify();
    }

    fn set_pane(&mut self, pane: Pane, cx: &mut Context<Self>) {
        if self.pane != pane {
            self.pane = pane;
            self.roll = 0;
            self.grid_scroll.set_offset(point(px(0.), px(0.)));
            cx.notify();
        }
    }

    fn pick_glyph(&mut self, value: String, cx: &mut Context<Self>) {
        self.appearance.glyph = Some(value);
        self.appearance.avatar = None;
        self.appearance.logo = None;
        self.appearance.mascot = None;
        self.changed(cx);
    }

    fn pick_avatar(&mut self, value: String, cx: &mut Context<Self>) {
        self.appearance.avatar = Some(value);
        self.appearance.glyph = None;
        self.appearance.logo = None;
        self.appearance.mascot = None;
        self.changed(cx);
    }

    fn set_color(&mut self, color: Option<u32>, cx: &mut Context<Self>) {
        if self.appearance.avatar.is_some() || self.appearance.logo.is_some() {
            return;
        }
        if self.appearance.color != color {
            self.appearance.color = color;
            self.changed(cx);
        }
    }

    /// 清掉内置身份（保留颜色/图片），对应 Kova resetBuiltinIdentity。
    fn reset_identity(&mut self, cx: &mut Context<Self>) {
        self.appearance.glyph = None;
        self.appearance.avatar = None;
        self.appearance.mascot = None;
        self.changed(cx);
    }

    /// 随机一个吉祥物/线条图标 + 预设主色。
    fn randomize_glyph(&mut self, cx: &mut Context<Self>) {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0);
        let total = data::MASCOT_GLYPHS.len() + data::DICEBEAR_ICON_NAMES.len();
        let pick = (nanos as usize) % total;
        let glyph = if pick < data::MASCOT_GLYPHS.len() {
            data::MASCOT_GLYPHS[pick].0.to_string()
        } else {
            format!(
                "dicebear:icons:{}",
                data::DICEBEAR_ICON_NAMES[pick - data::MASCOT_GLYPHS.len()]
            )
        };
        let color = COLORS[((nanos >> 17) as usize) % COLORS.len()];
        self.appearance.glyph = Some(glyph);
        self.appearance.avatar = None;
        self.appearance.logo = None;
        self.appearance.mascot = None;
        self.appearance.color = Some(color);
        self.changed(cx);
    }

    fn shuffle_avatars(&mut self, cx: &mut Context<Self>) {
        self.roll = (self.roll + 1) % data::AVATAR_ROLLS;
        self.grid_scroll.set_offset(point(px(0.), px(0.)));
        cx.notify();
    }

    fn has_builtin_identity(&self) -> bool {
        (self.appearance.glyph.is_some()
            || self.appearance.avatar.is_some()
            || self.appearance.mascot.is_some())
            && self.appearance.logo.is_none()
    }

    fn color_locked(&self) -> bool {
        self.appearance.avatar.is_some() || self.appearance.logo.is_some()
    }

    fn tab_button(&self, pane: Pane, pane_index: usize, cx: &mut Context<Self>) -> AnyElement {
        let active = self.pane == pane;
        div()
            .id(("project-pane", pane_index))
            .debug_selector(move || {
                format!("project-pane-{}", pane.style_id().unwrap_or("glyph"))
            })
            .role(Role::Button)
            .aria_label(format!("{}图标", pane.label()))
            .aria_selected(active)
            .h(px(24.))
            .px(px(6.))
            .flex_shrink_0()
            .rounded(px(6.))
            .flex()
            .items_center()
            .cursor_pointer()
            .text_size(px(11.))
            .line_height(px(16.))
            .text_color(content(if active { 1. } else { 0.55 }))
            .when(active, |d| d.bg(content(0.1)))
            .hover(|s| s.bg(content(0.08)).text_color(content(1.)))
            .child(pane.label())
            .on_click(cx.listener(move |this, _, _, cx| this.set_pane(pane, cx)))
            .into_any_element()
    }

    fn glyph_cell(&self, value: String, label: String, asset: String, cx: &mut Context<Self>) -> AnyElement {
        let active = self.appearance.glyph.as_deref() == Some(value.as_str());
        let ink = self
            .appearance
            .color
            .map(|color| mix(rgb(color).into(), content(1.), 0.18))
            .unwrap_or_else(|| content(0.82));
        let selector = format!("project-glyph-{}", value.replace(':', "-"));
        let pick = value.clone();
        div()
            .id(SharedString::from(format!("project-glyph-cell-{value}")))
            .debug_selector(move || selector.clone())
            .role(Role::Button)
            .aria_label(label)
            .aria_selected(active)
            .cursor_pointer()
            .size(px(34.))
            .flex_shrink_0()
            .rounded(px(8.))
            .border_1()
            .border_color(if active { content(0.4) } else { gpui::transparent_black() })
            .when(active, |d| d.bg(content(0.06)))
            .hover(|s| s.bg(content(0.08)))
            .flex()
            .items_center()
            .justify_center()
            .child(
                svg()
                    .path(asset)
                    .size(px(20.))
                    .text_color(ink)
                    .flex_shrink_0(),
            )
            .on_click(cx.listener(move |this, _, _, cx| this.pick_glyph(pick.clone(), cx)))
            .into_any_element()
    }

    fn avatar_cell(
        &self,
        value: String,
        selector: String,
        asset: String,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let active = self.appearance.avatar.as_deref() == Some(value.as_str());
        let pick = value.clone();
        div()
            .id(SharedString::from(selector.clone()))
            .debug_selector(move || selector.clone())
            .role(Role::Button)
            .aria_label(value)
            .aria_selected(active)
            .cursor_pointer()
            .size(px(36.))
            .flex_shrink_0()
            .overflow_hidden()
            .rounded(px(8.))
            .border_1()
            .border_color(if active { content(0.55) } else { gpui::transparent_black() })
            .hover(|s| s.border_color(content(0.25)))
            .child(
                img(asset)
                    .size_full()
                    .object_fit(ObjectFit::Cover)
                    .flex_shrink_0(),
            )
            .on_click(cx.listener(move |this, _, _, cx| this.pick_avatar(pick.clone(), cx)))
            .into_any_element()
    }

    fn panel(&self, cx: &mut Context<Self>) -> AnyElement {
        let weak = cx.weak_entity();
        let mut tabs = div()
            .flex()
            .items_center()
            .gap(px(4.))
            .child(self.tab_button(Pane::Glyph, 0, cx));
        for ix in 0..data::AVATAR_STYLES.len() {
            tabs = tabs.child(self.tab_button(Pane::Avatar(ix), ix + 1, cx));
        }
        let mut controls = div().ml_auto().flex().items_center().gap(px(4.));
        if self.has_builtin_identity() {
            controls = controls.child(
                div()
                    .id("project-appearance-reset")
                    .debug_selector(|| "project-appearance-reset".into())
                    .role(Role::Button)
                    .aria_label("恢复默认")
                    .cursor_pointer()
                    .size(px(24.))
                    .rounded(px(6.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .hover(|s| s.bg(content(0.08)))
                    .child(icon("rotate-ccw", 14.))
                    .on_click(cx.listener(|this, _, _, cx| this.reset_identity(cx))),
            );
        }
        let is_avatar = matches!(self.pane, Pane::Avatar(_));
        let random_label = if is_avatar { "换一批" } else { "随机" };
        controls = controls.child(
            div()
                .id(if is_avatar {
                    "project-appearance-shuffle"
                } else {
                    "project-appearance-random"
                })
                .debug_selector(move || {
                    if is_avatar {
                        "project-appearance-shuffle".into()
                    } else {
                        "project-appearance-random".into()
                    }
                })
                .role(Role::Button)
                .aria_label(random_label)
                .cursor_pointer()
                .h(px(24.))
                .px(px(6.))
                .rounded(px(12.))
                .flex()
                .items_center()
                .gap(px(4.))
                .text_size(px(11.))
                .text_color(content(0.55))
                .hover(|s| s.bg(content(0.08)).text_color(content(1.)))
                .child(icon(if is_avatar { "refresh-cw" } else { "sparkles" }, 14.))
                .child(random_label)
                .on_click(cx.listener(|this, _, _, cx| {
                    if matches!(this.pane, Pane::Avatar(_)) {
                        this.shuffle_avatars(cx)
                    } else {
                        this.randomize_glyph(cx)
                    }
                })),
        );
        tabs = tabs.child(controls);

        let color_row = {
            let locked = self.color_locked();
            let current = self.appearance.color;
            let mut row = div()
                .mt(px(10.))
                .flex()
                .flex_wrap()
                .items_center()
                .gap(px(8.))
                .when(locked, |d| d.opacity(0.4));
            let mut default_swatch = div()
                .id("project-color-default")
                .debug_selector(|| "project-color-default".into())
                .role(Role::Button)
                .aria_label("默认（跟随主题）")
                .aria_selected(current.is_none())
                .size(px(18.))
                .rounded_full()
                .overflow_hidden()
                .border_1()
                .border_color(content(0.15))
                .flex()
                .child(div().flex_1().h_full().bg(content(0.85)))
                .child(div().flex_1().h_full().bg(content(0.35)));
            if current.is_none() {
                default_swatch = default_swatch.border_color(content(0.85)).border_2();
            }
            if !locked {
                default_swatch = default_swatch.cursor_pointer().on_click(
                    cx.listener(|this, _, _, cx| this.set_color(None, cx)),
                );
            }
            row = row.child(default_swatch);
            for (ix, color) in COLORS.into_iter().enumerate() {
                let selected = current == Some(color);
                let mut swatch = div()
                    .id(("project-color", ix))
                    .debug_selector(move || format!("project-color-{ix}"))
                    .role(Role::Button)
                    .aria_label(format!("项目颜色 #{color:06x}"))
                    .aria_selected(selected)
                    .size(px(18.))
                    .rounded_full()
                    .border_1()
                    .border_color(if selected { content(0.85) } else { content(0.1) })
                    .when(selected, |d| d.border_2())
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(div().size(px(14.)).rounded_full().bg(rgb(color)));
                if !locked {
                    swatch = swatch
                        .cursor_pointer()
                        .on_click(cx.listener(move |this, _, _, cx| this.set_color(Some(color), cx)));
                }
                row = row.child(swatch);
            }
            row.into_any_element()
        };

        let mut grid = div()
            .id("project-appearance-grid")
            .mt(px(8.))
            .h(px(256.))
            .min_h_0()
            .overflow_y_scroll()
            .track_scroll(&self.grid_scroll)
            .flex()
            .flex_wrap()
            .content_start()
            .gap(px(6.))
            .p(px(4.));
        match self.pane {
            Pane::Glyph => {
                for (id, label) in data::MASCOT_GLYPHS {
                    if let Some(asset) = glyph_asset(id) {
                        grid = grid.child(self.glyph_cell(id.to_string(), label.to_string(), asset, cx));
                    }
                }
                for name in data::DICEBEAR_ICON_NAMES {
                    let value = format!("dicebear:icons:{name}");
                    if let Some(asset) = glyph_asset(&value) {
                        grid = grid.child(self.glyph_cell(value, (*name).to_string(), asset, cx));
                    }
                }
            }
            Pane::Avatar(style_ix) => {
                let style = data::AVATAR_STYLES[style_ix].0;
                for index in 0..data::AVATAR_CELLS {
                    let value = avatar_value(style, self.roll, index);
                    if let Some(asset) = avatar_asset(&value) {
                        let selector = format!(
                            "project-avatar-{style}-{}-{index}",
                            self.roll
                        );
                        grid = grid.child(self.avatar_cell(value, selector, asset, cx));
                    }
                }
            }
        }

        let mut panel = div()
            .id("project-appearance-panel-body")
            .role(Role::Group)
            .aria_label("工作区图标与颜色")
            .flex()
            .flex_col()
            .track_focus(&self.focus)
            .on_key_down(cx.listener(|this, event: &gpui::KeyDownEvent, _, cx| {
                if event.keystroke.key == "escape" {
                    this.open = false;
                    cx.stop_propagation();
                    cx.notify();
                }
            }))
            .child(tabs);
        if matches!(self.pane, Pane::Glyph) {
            panel = panel.child(color_row);
        }
        panel = panel.child(grid);

        popover(
            format!("project-appearance-panel-{}", self.project),
            Anchor::Slot(self.trigger.clone()),
        )
        .width(372.)
        .gap(6.)
        .padding(12.)
        .max_height(420.)
        .priority(90)
        .track(self.region.clone())
        .on_dismiss(move |_, cx| {
            let _ = weak.update(cx, |this, cx| {
                this.open = false;
                cx.notify();
            });
        })
        .child(panel)
        .into_any_element()
    }
}

impl Render for ProjectAppearancePicker {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let trigger_label = "工作区图标";
        div()
            .relative()
            .child(
                div()
                    .id("project-appearance-trigger")
                    .debug_selector(|| "project-appearance-trigger".into())
                    .role(Role::Button)
                    .aria_label(trigger_label)
                    .aria_expanded(self.open)
                    .cursor_pointer()
                    .size(px(30.))
                    .flex_shrink_0()
                    .rounded(px(6.))
                    .hover(|s| s.bg(content(0.08)))
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(self.trigger.probe())
                    .child(
                        badge(&self.appearance, 22.)
                            .unwrap_or_else(|| icon("folder", 16.).into_any_element()),
                    )
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.open = !this.open;
                        if this.open {
                            window.focus(&this.focus, cx);
                        }
                        cx.notify();
                    })),
            )
            .when(self.open, |d| d.child(self.panel(cx)))
    }
}

/// 测试/外部使用的渲染辅助：给定外观画徽章（不包底）。
pub(crate) fn render_badge(appearance: &ProjectAppearance, side: f32) -> Option<AnyElement> {
    badge(appearance, side)
}
