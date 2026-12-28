//! 把 Kova 消息文本渲染成对齐桌面版的 GPUI 组件（15px 正文 / 24px 行高、浅灰代码卡）。
use gpui::{div, prelude::*, px, AnyElement, SharedString};
use std::ops::Range;
use std::time::Instant;

use crate::markdown::{self, Fence, MarkdownRow, Tone};
use crate::markdown_model::MarkdownParser;
use crate::syntax::{highlight, HighlightRequest, HighlightedDocument};
use crate::theme;

pub fn render_markdown(text: &str, id_prefix: &str) -> AnyElement {
    let mut parser = MarkdownParser::new();
    parser.set_text(text);
    let tree = parser.display_tree();
    let now = Instant::now();

    let mut col = div().w_full().min_w_0().flex().flex_col().gap(px(6.));
    let mut row_counter = 0usize;

    for top in &tree.blocks {
        let block_rows = markdown::rows(&top.block);
        for row in &block_rows {
            row_counter += 1;
            let id = SharedString::from(format!("{id_prefix}-r{row_counter}"));
            let el = render_row(row, id, now);
            col = col.child(el);
        }
    }
    col.into_any_element()
}

fn render_row(row: &MarkdownRow, id: SharedString, now: Instant) -> AnyElement {
    if let markdown::Part::Code { fence, lines } = &row.part {
        return render_code_card(fence, lines.clone());
    }

    let mut wrapper = div()
        .w_full()
        .min_w_0()
        .pl(px(row.indent as f32 * 16.))
        .mt(px(row.gap.min(12.)))
        .flex()
        .items_start()
        .gap(px(4.));

    if let Some(marker) = &row.marker {
        wrapper = wrapper.child(
            div()
                .w(px(20.))
                .flex_shrink_0()
                .text_color(theme::muted_foreground())
                .text_size(px(15.))
                .child(marker.clone()),
        );
    }

    if row.quote > 0 {
        wrapper = wrapper.border_l_2().border_color(theme::border()).pl(px(12.));
    }

    wrapper
        .text_color(theme::foreground())
        .child(markdown::body(row, id, Tone::Normal, None, now))
        .into_any_element()
}

fn render_code_card(fence: &Fence, range: Range<usize>) -> AnyElement {
    let highlighted: Option<HighlightedDocument> = highlight(HighlightRequest {
        source: &fence.code,
        path: None,
        fence_tag: Some(&fence.language),
    })
    .ok();

    let label: SharedString = if fence.language.is_empty() {
        "text".into()
    } else {
        fence.language.clone().into()
    };
    let scroll_id = SharedString::from(format!("code-{}", uuid::Uuid::new_v4().simple()));

    div()
        .w_full()
        .max_w_full()
        .overflow_hidden()
        .my(px(4.))
        .rounded(px(8.))
        .bg(theme::code_surface())
        .child(
            div()
                .w_full()
                .px(px(12.))
                .py(px(6.))
                .flex()
                .items_center()
                .justify_between()
                .text_size(px(11.))
                .text_color(theme::muted_foreground())
                .child(label),
        )
        .child(
            div()
                .id(scroll_id)
                .w_full()
                .min_w_0()
                .max_w_full()
                .px(px(12.))
                .pb(px(10.))
                .overflow_x_scroll()
                .text_color(theme::foreground())
                .child(markdown::code_lines(fence, range, highlighted.as_ref(), "", false)),
        )
        .into_any_element()
}
