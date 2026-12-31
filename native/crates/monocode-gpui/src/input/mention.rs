//! Composer.tsx's file mention and Kova directive chips: the `@` is drawn as the
//! file's icon, with a little air before the path; `:file[..]{name=..}` directives
//! collapse to a chip label + icon while editing, and map back to their source
//! range atomically. The editor keeps the original protocol bytes.
use super::*;
use monocode_core::prompt_directive::{self, Segment};
use std::ops::Range;

// An em blank for the icon and a thin one for the gap replace the `@` when
// shaping. Like the command slot, every caret, selection and hit test maps
// through `DisplayLayout`.
const MENTION_SLOT: &str = "\u{2003}\u{2009}";
pub(super) const ICON_SIDE: f32 = 13.;
/// Bytes of the em blank the icon is centered in.
pub(super) const ICON_LEN: usize = '\u{2003}'.len_utf8();

#[derive(Clone)]
pub(super) enum MentionIcon {
    File(SharedString),
    Note,
}
impl MentionIcon {
    /// `@path`, `@"spaced path"`, or `@note/slug`.
    pub fn of(token: &str) -> Option<Self> {
        let path = token.strip_prefix('@')?;
        if path.starts_with("note/") {
            return Some(Self::Note);
        }
        let path = path
            .strip_prefix('"')
            .and_then(|p| p.strip_suffix('"'))
            .map_or_else(|| path.to_owned(), |p| p.replace("\\\"", "\""));
        let name = path.rsplit('/').next().unwrap_or(&path);
        Some(Self::File(
            format!("mi/{}.svg", crate::file_icons::file_icon_name(name)).into(),
        ))
    }
}

#[derive(Clone)]
pub(super) struct DirectiveSlot {
    pub source: Range<usize>,
    pub label: String,
    pub kind: String,
    pub icon: &'static str,
}

impl DirectiveSlot {
    pub(super) fn display_text(&self) -> String {
        // NBSP keeps the chip label from breaking at inner spaces while wrapping.
        format!("{MENTION_SLOT}{}", self.label.replace(' ', "\u{00a0}"))
    }
}

fn directive_icon(kind: &str) -> &'static str {
    match kind {
        "file" | "note" => "file",
        "folder" => "folder",
        "code" => "file-script",
        "library" => "note",
        "command" => "zap",
        "inbox" => "inbox",
        "comment" => "message-square",
        "agent" => "bot",
        "tool" => "hammer",
        "skill" => "sparkles",
        _ => "sparkles",
    }
}

/// 指令芯片配色：对齐 Kova `directiveChipVariants`（深浅主题各一套）。
pub(super) fn chip_colors() -> (gpui::Hsla, gpui::Hsla) {
    if crate::theme::is_light() {
        (
            gpui::rgb(0xdbeafe).into(),
            gpui::rgb(0x1d4ed8).into(),
        )
    } else {
        let mut bg: gpui::Hsla = gpui::rgb(0x1e3a8a).into();
        bg.a = 0.5;
        (bg, gpui::rgb(0x93c5fd).into())
    }
}

#[derive(Clone)]
struct Replacement {
    /// Source offsets after the virtual `/command` prefix, before slot growth.
    start: usize,
    end: usize,
    text: String,
    /// Index into `directives` when this replacement is a chip.
    directive: Option<usize>,
}

/// Source ↔ shaped-text offsets for the command slot, mention slots and
/// directive chips.
#[derive(Clone, Default)]
pub(super) struct DisplayLayout {
    pub command: Option<command::CommandLayout>,
    /// Source offsets of mention `@`s, ascending.
    pub mentions: Vec<(usize, MentionIcon)>,
    pub directives: Vec<DirectiveSlot>,
}
impl DisplayLayout {
    fn pre(&self, at: usize) -> usize {
        self.command.map_or(at, |command| command.to_display(at))
    }
    fn replacements(&self) -> Vec<Replacement> {
        let mut list = Vec::new();
        for (m, _) in &self.mentions {
            let start = self.pre(*m);
            list.push(Replacement {
                start,
                end: start + 1,
                text: MENTION_SLOT.to_string(),
                directive: None,
            });
        }
        for (ix, directive) in self.directives.iter().enumerate() {
            let start = self.pre(directive.source.start);
            let end = self.pre(directive.source.end);
            if start < end {
                list.push(Replacement {
                    start,
                    end,
                    text: directive.display_text(),
                    directive: Some(ix),
                });
            }
        }
        list.sort_by_key(|replacement| replacement.start);
        // Defensive: drop overlapping replacements (a mention inside a chip).
        let mut out: Vec<Replacement> = Vec::with_capacity(list.len());
        for replacement in list {
            if out
                .last()
                .is_some_and(|previous| replacement.start < previous.end)
            {
                continue;
            }
            out.push(replacement);
        }
        out
    }
    pub fn to_display(&self, at: usize) -> usize {
        let base = self.pre(at);
        let mut delta = 0isize;
        for replacement in self.replacements() {
            if base <= replacement.start {
                return (base as isize + delta).max(0) as usize;
            }
            if base < replacement.end {
                let source_len = replacement.end - replacement.start;
                let offset = base - replacement.start;
                let start_display = (replacement.start as isize + delta) as usize;
                return if offset * 2 <= source_len {
                    start_display
                } else {
                    start_display + replacement.text.len()
                };
            }
            delta += replacement.text.len() as isize - (replacement.end - replacement.start) as isize;
        }
        (base as isize + delta).max(0) as usize
    }
    pub fn to_source(&self, at: usize) -> usize {
        let mut delta = 0isize;
        for replacement in self.replacements() {
            let display_start = (replacement.start as isize + delta).max(0) as usize;
            let display_end = display_start + replacement.text.len();
            if at < display_start {
                break;
            }
            if at < display_end {
                let middle = display_start + replacement.text.len() / 2;
                let source = if at <= middle {
                    replacement.start
                } else {
                    replacement.end
                };
                return self.command.map_or(source, |command| command.to_source(source));
            }
            delta += replacement.text.len() as isize - (replacement.end - replacement.start) as isize;
        }
        let base = (at as isize - delta).max(0) as usize;
        self.command.map_or(base, |command| command.to_source(base))
    }
    /// 指令芯片在当前 display 文本里的字节范围（含 icon 占位与前后的隐含留白）。
    pub fn directive_spans(&self) -> Vec<(Range<usize>, &DirectiveSlot)> {
        let mut spans = Vec::new();
        let mut delta = 0isize;
        for replacement in self.replacements() {
            let display_start = (replacement.start as isize + delta).max(0) as usize;
            let display_end = display_start + replacement.text.len();
            if let Some(index) = replacement.directive {
                spans.push((display_start..display_end, &self.directives[index]));
            }
            delta += replacement.text.len() as isize - (replacement.end - replacement.start) as isize;
        }
        spans
    }
    /// Shaped text with each mention `@` swapped for its slot, and each directive
    /// collapsed to `icon + label`.
    pub fn apply(&self, display: SharedString) -> SharedString {
        let replacements = self.replacements();
        if replacements.is_empty() {
            return display;
        }
        if replacements
            .iter()
            .all(|replacement| replacement.directive.is_none())
        {
            let mut text = String::with_capacity(display.len() + replacements.len() * (MENTION_SLOT.len() - 1));
            let mut cursor = 0;
            for (source, _) in &self.mentions {
                let at = self.pre(*source);
                if at < cursor || at + 1 > display.len() || !display.is_char_boundary(at) {
                    continue;
                }
                text.push_str(&display[cursor..at]);
                text.push_str(MENTION_SLOT);
                cursor = at + 1;
            }
            text.push_str(&display[cursor..]);
            return text.into();
        }
        let mut text = String::with_capacity(display.len() + replacements.len() * 4);
        let mut cursor = 0;
        for replacement in &replacements {
            if replacement.start < cursor
                || replacement.start > display.len()
                || replacement.end > display.len()
                || !display.is_char_boundary(replacement.start)
                || !display.is_char_boundary(replacement.end)
            {
                continue;
            }
            text.push_str(&display[cursor..replacement.start]);
            text.push_str(&replacement.text);
            cursor = replacement.end;
        }
        text.push_str(&display[cursor..]);
        text.into()
    }
}

impl Input {
    pub(super) fn display_layout(&self) -> DisplayLayout {
        let command = self.command_layout();
        if self.secret || self.content.is_empty() {
            // The placeholder still sits after a retained mode's slot.
            return DisplayLayout {
                command,
                mentions: Vec::new(),
                directives: Vec::new(),
            };
        }
        let directives: Vec<DirectiveSlot> = if self.content.contains(':') {
            prompt_directive::parse(&self.content)
                .into_iter()
                .filter_map(|segment| match segment {
                    Segment::Directive(directive) => Some(DirectiveSlot {
                        source: directive.range,
                        label: directive.label,
                        kind: directive.kind.clone(),
                        icon: directive_icon(&directive.kind),
                    }),
                    Segment::Text(_) => None,
                })
                .collect()
        } else {
            Vec::new()
        };
        let mut mentions: Vec<_> = self
            .composer_tokens
            .iter()
            .filter(|range| {
                range.end <= self.content.len()
                    && self.content.is_char_boundary(range.start)
                    && self.content.is_char_boundary(range.end)
                    // A leading `/command` owns byte 0.
                    && !(range.start == 0 && command.is_some())
                    && !directives.iter().any(|directive| {
                        range.start < directive.source.end && range.end > directive.source.start
                    })
            })
            .filter_map(|range| Some((range.start, MentionIcon::of(&self.content[range.clone()])?)))
            .collect();
        mentions.sort_by_key(|(at, _)| *at);
        DisplayLayout {
            command,
            mentions,
            directives,
        }
    }
}
