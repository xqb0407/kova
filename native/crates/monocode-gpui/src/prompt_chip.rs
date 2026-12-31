//! 用户气泡里的指令芯片（Kova DirectiveText）与 @ 引用转换。
//!
//! - `:file[src/a.ts]{name=file:...}` / `:folder[...]` / `:code[...]` / `:library[...]`
//!   等指令按 Kova 样式渲染成蓝色芯片（图标 + label）；
//! - 原生 composer 的 `@relative/path` 文件提及、以及发送前展开的
//!   `@path (lines 11-16)` 也转成同一套芯片，这样对话框里的芯片发出去后
//!   在用户气泡里保持芯片形态；
//! - 段落正文保留换行与按词换行，芯片作为不可拆分的 inline 块参与 wrap。
use crate::theme::*;
use gpui::{
    AnyElement, FontWeight, HighlightStyle, Hsla, Pixels, SharedString, StyledText, div,
    prelude::*, px, rgb,
};
use monocode_core::prompt_directive::{self, Segment};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ChipKind {
    File,
    Folder,
    Code,
    Library,
    Command,
    Inbox,
    Comment,
    Skill,
    Agent,
    Tool,
    Note,
    Other,
}

impl ChipKind {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::File => "file",
            Self::Folder => "folder",
            Self::Code => "code",
            Self::Library => "library",
            Self::Command => "command",
            Self::Inbox => "inbox",
            Self::Comment => "comment",
            Self::Skill => "skill",
            Self::Agent => "agent",
            Self::Tool => "tool",
            Self::Note => "note",
            Self::Other => "directive",
        }
    }
    fn from_directive(kind: &str) -> Self {
        match kind {
            "file" => Self::File,
            "folder" => Self::Folder,
            "code" => Self::Code,
            "library" => Self::Library,
            "command" => Self::Command,
            "inbox" => Self::Inbox,
            "comment" => Self::Comment,
            "skill" => Self::Skill,
            "agent" => Self::Agent,
            "tool" => Self::Tool,
            "note" => Self::Note,
            _ => Self::Other,
        }
    }
    fn icon(self) -> &'static str {
        match self {
            Self::File | Self::Note => "file",
            Self::Folder => "folder",
            Self::Code => "file-script",
            Self::Library => "note",
            Self::Command => "zap",
            Self::Inbox => "inbox",
            Self::Comment => "message-square",
            Self::Skill | Self::Other => "sparkles",
            Self::Agent => "bot",
            Self::Tool => "hammer",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Chip {
    pub kind: ChipKind,
    pub label: String,
    pub detail: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum VisualSegment {
    Text(String),
    Chip(Chip),
}

fn chip_colors() -> (Hsla, Hsla) {
    if is_light() {
        (rgb(0xdbeafe).into(), rgb(0x1d4ed8).into())
    } else {
        let mut bg: Hsla = rgb(0x1e3a8a).into();
        bg.a = 0.5;
        (bg, rgb(0x93c5fd).into())
    }
}

fn boundary_before(text: &str, at: usize) -> bool {
    match text[..at].chars().next_back() {
        None => true,
        Some(c) => c.is_whitespace() || "([{<\"'".contains(c),
    }
}

fn is_path_like(path: &str) -> bool {
    !path.is_empty()
        && !path.contains('@')
        && (path.starts_with("note/")
            || path.starts_with("mcp/")
            || path.contains('/')
            || path.rsplit('/').next().is_some_and(|leaf| {
                leaf.rsplit_once('.')
                    .is_some_and(|(stem, ext)| !stem.is_empty() && !ext.is_empty())
            }))
}

/// 识别 `@path` / `@"spaced path"`（以及后面跟的 `(lines 2-4)`）。
fn scan_mention(text: &str, start: usize) -> Option<(usize, Chip)> {
    let rest = &text[start + 1..];
    let first = rest.chars().next()?;
    let (raw_path, consumed) = if first == '"' {
        let mut escaped = false;
        let mut end = None;
        for (ix, ch) in rest[1..].char_indices() {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                end = Some(ix + 1);
                break;
            }
        }
        let end = end?;
        let path = rest[1..end].replace("\\\"", "\"");
        (path, 1 + end)
    } else {
        let end = rest
            .char_indices()
            .find(|(_, ch)| ch.is_whitespace())
            .map_or(rest.len(), |(ix, _)| ix);
        let raw = &rest[..end];
        let trimmed = raw.trim_end_matches([',', '.', ';', ':', '!', '?', ')', ']', '}']);
        if trimmed.is_empty() {
            return None;
        }
        (trimmed.to_string(), 1 + trimmed.len())
    };
    if !is_path_like(&raw_path) {
        return None;
    }
    let mut end = start + consumed;
    let mut label = raw_path.clone();
    let mut kind = ChipKind::File;
    let suffix = &text[end..];
    if suffix.starts_with(" (") {
        if let Some(close) = suffix.find(')') {
            let inside = &suffix[2..close];
            let range = if let Some(lines) = inside.strip_prefix("lines ") {
                Some(lines.to_string())
            } else if let Some(line) = inside.strip_prefix("line ") {
                Some(line.to_string())
            } else if let Some(lines) = inside.strip_prefix("deleted lines ") {
                label = format!("{raw_path}:{lines}");
                kind = ChipKind::Code;
                end += close + 1;
                return Some((end, Chip { kind, label, detail: raw_path }));
            } else {
                None
            };
            if let Some(range) = range {
                label = format!("{raw_path}:{range}");
                kind = ChipKind::Code;
                end += close + 1;
            }
        }
    }
    Some((
        end,
        Chip {
            kind,
            label,
            detail: raw_path,
        },
    ))
}

fn push_text(out: &mut Vec<VisualSegment>, text: &str) {
    if text.is_empty() {
        return;
    }
    match out.last_mut() {
        Some(VisualSegment::Text(existing)) => existing.push_str(text),
        _ => out.push(VisualSegment::Text(text.to_string())),
    }
}

/// 把展示文本拆成正文与芯片（指令 + @ 文件提及）。
pub(crate) fn segments(text: &str) -> Vec<VisualSegment> {
    let mut out = Vec::new();
    for segment in prompt_directive::parse(text) {
        match segment {
            Segment::Directive(directive) => out.push(VisualSegment::Chip(Chip {
                kind: ChipKind::from_directive(&directive.kind),
                label: directive.label,
                detail: directive.id,
            })),
            Segment::Text(text) => scan_text_mentions(&text, &mut out),
        }
    }
    out
}

fn scan_text_mentions(text: &str, out: &mut Vec<VisualSegment>) {
    let mut last = 0;
    let mut at = 0;
    while at < text.len() {
        let ch = text[at..].chars().next().unwrap();
        if ch == '@' && boundary_before(text, at) {
            if let Some((end, chip)) = scan_mention(text, at) {
                push_text(out, &text[last..at]);
                out.push(VisualSegment::Chip(chip));
                last = end;
                at = end;
                continue;
            }
        }
        at += ch.len_utf8();
    }
    push_text(out, &text[last..]);
}

pub(crate) fn has_chips(text: &str) -> bool {
    segments(text)
        .iter()
        .any(|segment| matches!(segment, VisualSegment::Chip(_)))
}

/// 测量用：把芯片替换成 label + 估算的内边距，不显示原始协议文本。
pub(crate) fn measure_text(text: &str) -> String {
    let mut out = String::new();
    for segment in segments(text) {
        match segment {
            VisualSegment::Text(text) => out.push_str(&text),
            VisualSegment::Chip(chip) => {
                out.push_str("    ");
                out.push_str(&chip.label);
                out.push_str("    ");
            }
        }
    }
    out
}

pub(crate) fn render(
    text: &str,
    font_size: Pixels,
    line_height: Pixels,
    color: Hsla,
    search_query: &str,
    search_current: bool,
) -> AnyElement {
    let (chip_bg, chip_ink) = chip_colors();
    let mut children: Vec<AnyElement> = Vec::new();
    let mut chip_ix = 0usize;
    for segment in segments(text) {
        match segment {
            VisualSegment::Text(text) => {
                for part in text.split_inclusive(char::is_whitespace) {
                    let word = part.trim_end_matches(char::is_whitespace);
                    if !word.is_empty() {
                        let styles: Vec<(std::ops::Range<usize>, HighlightStyle)> =
                            monocode_core::search::literal_ranges(word, search_query)
                            .into_iter()
                            .map(|range| {
                                (
                                    range,
                                    HighlightStyle {
                                        color: Some(color),
                                        background_color: Some(crate::markdown::search_background(
                                            search_current,
                                        )),
                                        ..Default::default()
                                    },
                                )
                            })
                            .collect();
                        let styled = StyledText::new(word.to_owned()).with_highlights(styles);
                        children.push(
                            div()
                                .max_w_full()
                                .min_w_0()
                                .text_size(font_size)
                                .line_height(line_height)
                                .text_color(color)
                                .child(styled)
                                .into_any_element(),
                        );
                    }
                    if part.ends_with('\n') {
                        children.push(div().w_full().h(px(0.)).into_any_element());
                    } else if part.len() > word.len() {
                        children.push(
                            div()
                                .w(px(f32::from(font_size) * 0.25))
                                .h(px(1.))
                                .flex_shrink_0()
                                .into_any_element(),
                        );
                    }
                }
            }
            VisualSegment::Chip(chip) => {
                let selector = format!("prompt-chip-{}-{chip_ix}", chip.kind.label());
                chip_ix += 1;
                let icon_name = chip.kind.icon();
                let label = chip.label.clone();
                children.push(
                    div()
                        .id(SharedString::from(format!("prompt-chip-{chip_ix}")))
                        .debug_selector(move || selector.clone())
                        .role(gpui::Role::Label)
                        .aria_label(format!("{} {}", chip.kind.label(), label))
                        .flex()
                        .flex_shrink_0()
                        .items_center()
                        .gap(px(3.))
                        .h(px(22.))
                        .max_w(px(460.))
                        .mx(px(3.))
                        .px(px(5.))
                        .rounded(px(5.))
                        .bg(chip_bg)
                        .text_color(chip_ink)
                        .text_size(px(13.))
                        .line_height(px(18.))
                        .font_weight(FontWeight::MEDIUM)
                        .child(
                            crate::theme::icon(icon_name, 13.)
                                .text_color(chip_ink)
                                .flex_shrink_0(),
                        )
                        .child(div().min_w_0().truncate().child(label))
                        .into_any_element(),
                );
            }
        }
    }
    div()
        .w_full()
        .min_w_0()
        .flex()
        .flex_wrap()
        .items_center()
        .children(children)
        .into_any_element()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn directive_and_mention_segments_become_chips() {
        let file = monocode_core::prompt_directive::build_workspace_directive(
            "src/a.ts",
            "/w/src/a.ts",
            false,
        );
        let code = monocode_core::prompt_directive::build_code_directive("src/a.ts", 11, 16, false);
        let segments = segments(&format!(
            "look at {file} then {code} and @src/main.rs (lines 2-4) or @\"docs/My Notes.md\""
        ));
        let chips: Vec<_> = segments
            .iter()
            .filter_map(|segment| match segment {
                VisualSegment::Chip(chip) => Some((chip.kind, chip.label.as_str())),
                _ => None,
            })
            .collect();
        assert_eq!(
            chips,
            vec![
                (ChipKind::File, "src/a.ts"),
                (ChipKind::Code, "src/a.ts:11-16"),
                (ChipKind::Code, "src/main.rs:2-4"),
                (ChipKind::File, "docs/My Notes.md"),
            ]
        );
        assert_eq!(
            measure_text(&format!("x {file} y")),
            "x     src/a.ts     y"
        );
    }

    #[test]
    fn emails_and_plain_text_do_not_become_mentions() {
        assert!(!has_chips("mail me at user@example.com"));
        assert!(!has_chips("see @foo and @bar"));
        assert!(has_chips("open @src/main.rs"));
    }
}
