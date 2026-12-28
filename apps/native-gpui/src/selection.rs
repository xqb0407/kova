//! Markdown 文本包装桩：选区能力后续接入 GPUI InteractiveText 原生选区，
//! 这里保持原 wrap 接口兼容，使抽取的 Markdown 组件零改动工作。
use gpui::{AnyElement, SharedString, TextLayout};

#[derive(Clone, Debug, Default)]
pub struct TextSelection {
    pub text_offset: usize,
}

impl TextSelection {
    pub fn has_selection(&self) -> bool {
        false
    }
    pub fn with_text(mut self, _text: SharedString) -> Self {
        self
    }
    pub fn offset(&self, offset: usize) -> Self {
        Self { text_offset: self.text_offset + offset }
    }
    pub fn wrap(
        &self,
        _text: SharedString,
        _layout: TextLayout,
        child: AnyElement,
    ) -> AnyElement {
        child
    }
}

impl TextSelection {
    pub fn with_cursor(self, _cursor: gpui::CursorStyle) -> Self { self }
}
