//! 等宽与中文字体栈（纯函数，不依赖业务全局）。
use gpui::Font;

pub fn mono() -> String {
    #[cfg(target_os = "macos")]
    {
        "JetBrains Mono".to_string()
    }
    #[cfg(not(target_os = "macos"))]
    {
        "Monospace".to_string()
    }
}

pub fn mono_font() -> Font {
    gpui::font(mono())
}
