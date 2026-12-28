//! 把 Kova 消息文本渲染成 GPUI 组件（封装从 monocode 抽取的 markdown / syntax / mermaid）。
use gpui::{div, prelude::*, px, rgb, AnyElement, FontWeight, SharedString};
use std::ops::Range;
use std::time::Instant;

use crate::markdown::{self, Fence, MarkdownRow, Tone};
use crate::markdown_model::{Block, MarkdownParser};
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
        let total_rows = block_rows.len().max(1);
        for row in &block_rows {
            row_counter += 1;
            let id = SharedString::from(format!("{id_prefix}-r{row_counter}"));
            let el = render_row(row, id, row_counter, total_rows, now);
            col = col.child(el);
        }
    }
    col.into_any_element()
}

fn render_row(row: &MarkdownRow, id: SharedString, _idx: usize, _total: usize, now: Instant) -> AnyElement {
    // 代码块单独包一层带背景/等宽/横向滚动的卡片
    if let markdown::Part::Code { fence, lines } = &row.part {
        return render_code_card(fence, lines.clone());
    }

    let mut wrapper = div()
        .w_full()
        .min_w_0()
        .pl(px(row.indent as f32 * 18.))
        .mt(px(row.gap.min(14.)))
        .flex()
        .items_start()
        .gap(px(4.));

    if let Some(marker) = &row.marker {
        wrapper = wrapper.child(
            div()
                .w(px(22.))
                .flex_shrink_0()
                .text_color(theme::content(0.6))
                .child(marker.clone()),
        );
    }

    if row.quote > 0 {
        wrapper = wrapper.border_l_2().border_color(theme::content(0.18)).pl(px(10.));
    }

    wrapper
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
        "code".into()
    } else {
        fence.language.clone().into()
    };

    div()
        .w_full()
        .max_w_full()
        .overflow_hidden()
        .my(px(4.))
        .rounded(px(8.))
        .border_1()
        .border_color(theme::content(0.1))
        .bg(rgb(0x181a1f))
        .child(
            div()
                .w_full()
                .px(px(12.))
                .py(px(5.))
                .flex()
                .items_center()
                .justify_between()
                .text_size(px(11.))
                .text_color(theme::content(0.5))
                .child(label),
        )
        .child(
            div()
                .w_full()
                .px(px(12.))
                .pb(px(10.))
                .id(SharedString::from(format!("code-scroll-{}", uuid::Uuid::new_v4().simple())))
                .overflow_x_scroll()
                .child(markdown::code_lines(fence, range, highlighted.as_ref(), "", false)),
        )
        .into_any_element()
}
