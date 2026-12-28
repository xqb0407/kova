#![allow(dead_code, unused_imports, unused_variables)]
//! Kova Native GPUI —— 对齐 Electron 桌面版的原生客户端（直连 native-host，不走 ACP）。

#[path = "theme.rs"]
mod theme;
#[path = "fonts.rs"]
mod fonts;
#[path = "icons.rs"]
mod icons;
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
mod harness;
mod chat_state;
mod panel_state;
mod markdown_view;
mod app_v3;

use gpui::{point, prelude::*, px, size, Bounds, Hsla, TitlebarOptions, WindowBounds, WindowOptions};

pub fn black(alpha: f32) -> Hsla {
    theme::black(alpha)
}
pub fn file_icon_small(label: &str, side: f32) -> gpui::AnyElement {
    activity::file_icon(label, side)
}

fn main() {
    let light = std::env::var("KOVA_LIGHT_MODE").map(|v| v != "0").unwrap_or(true);
    gpui_platform::application().run(move |cx: &mut gpui::App| {
        theme::set_light(light);
        let bounds = Bounds::centered(None, size(px(1480.), px(920.)), cx);
        let opts = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            titlebar: Some(TitlebarOptions {
                title: None,
                appears_transparent: true,
                traffic_light_position: Some(point(px(20.), px(16.))),
            }),
            ..Default::default()
        };
        let weak_for_reg: std::rc::Rc<std::cell::RefCell<Option<gpui::WeakEntity<app_v3::KovaApp>>>> =
            std::rc::Rc::new(std::cell::RefCell::new(None));
        let weak_slot = weak_for_reg.clone();
        let handle = cx.open_window(opts, move |window, cx| {
            let e = cx.new(|cx| app_v3::KovaApp::new(window, cx));
            *weak_slot.borrow_mut() = Some(e.downgrade());
            e
        }).unwrap();
        if let Some(weak) = weak_for_reg.borrow().clone() {
            app_v3::instances_registry().lock().unwrap().push(weak);
        }
        drop(handle);

        let registry = app_v3::instances_registry();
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
