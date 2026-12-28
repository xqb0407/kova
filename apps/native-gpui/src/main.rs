#![allow(dead_code, unused_imports, unused_variables)]
//! Kova Native GPUI —— 连接 native-host 的原生桌面端（不走 ACP，与 Electron 版数据共享）。

#[path = "theme.rs"]
mod theme;
#[path = "fonts.rs"]
mod fonts;
#[path = "selection.rs"]
mod selection;
#[path = "reveal.rs"]
mod reveal;
#[path = "activity.rs"]
mod activity;
#[path = "popover.rs"]
mod popover;
#[path = "traffic_lights.rs"]
mod traffic_lights;

#[path = "components/syntax.rs"]
mod syntax;
#[path = "components/input.rs"]
mod input;
#[path = "components/markdown/mod.rs"]
mod markdown;
#[path = "components/markdown/model.rs"]
mod markdown_model;
#[path = "components/terminal.rs"]
mod terminal;
#[path = "components/modal.rs"]
mod modal;

mod bridge;
mod chat_state;
mod markdown_view;
mod app_ui;

use gpui::{prelude::*, Hsla, px, size, Bounds, TitlebarOptions, WindowBounds, WindowOptions};

pub fn black(alpha: f32) -> Hsla {
    theme::black(alpha)
}
pub fn file_icon_small(label: &str, side: f32) -> gpui::AnyElement {
    activity::file_icon(label, side)
}

fn main() {
    gpui_platform::application().run(|cx: &mut gpui::App| {
        theme::set_light(false);
        let bounds = Bounds::centered(None, size(px(1360.), px(880.)), cx);
        let opts = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            titlebar: Some(TitlebarOptions {
                title: Some("Kova Native".into()),
                appears_transparent: false,
                traffic_light_position: None,
            }),
            ..Default::default()
        };
        let weak_for_reg: std::rc::Rc<std::cell::RefCell<Option<gpui::WeakEntity<app_ui::KovaApp>>>> = std::rc::Rc::new(std::cell::RefCell::new(None));
        let weak_slot = weak_for_reg.clone();
        let handle = cx.open_window(opts, move |window, cx| {
            let e = cx.new(|cx| app_ui::KovaApp::new(window, cx));
            *weak_slot.borrow_mut() = Some(e.downgrade());
            e
        })
            .unwrap();
        if let Some(weak) = weak_for_reg.borrow().clone() {
            app_ui::instances_registry().lock().unwrap().push(weak);
        }
        drop(handle);
        let registry = app_ui::instances_registry();
        cx.on_app_quit(move |cx| {
            let list = registry.lock().unwrap().clone();
            for weak in list {
                let _ = weak.update(cx, |app, _| app.shutdown_bridge());
            }
            async {}
        })
        .detach();
        cx.on_window_closed(|cx, _win| {
            if cx.windows().is_empty() {
                cx.quit();
            }
        })
        .detach();
        cx.activate(true);
    });
}
