//! Kova 提示词里的指令芯片（directive chip）语法与展示清洗。
//!
//! 对齐桌面端 `defaultDirectiveFormatter` 与 `workspace-reference` / `code-reference`：
//! - 芯片文本：`:type[label]{name=id}`（或以 JSON 引号写 label/name 的形式）；
//! - 工作区文件/文件夹：`:file[rel]{name=file:<encRel>:<encAbs>}`、
//!   `:folder[rel/]{name=folder:<encRel>:<encAbs>}`；发送时芯片原样保留，
//!   路径细节放进 `[[workspace-refs:<boundary>]]` 隐藏块给模型；
//! - 代码选区：`:code[path:11-16]{name=code:path:11-16}`；发送时展开成
//!   `@path (lines 11-16)`；
//! - 展示层剥掉隐藏上下文块与给模型看的注记行，只留下正文与芯片。
use regex::Regex;
use std::sync::OnceLock;

const HIDDEN_BLOCK_PREFIXES: [&str; 7] = [
    "workspace-refs",
    "code-comments",
    "chat-annotations",
    "inbox-ctx",
    "library-refs",
    "library-notes",
    "library-hints",
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Directive {
    pub kind: String,
    pub label: String,
    pub id: String,
    /// 原始 token 文本（非工作区指令展开时原样写回）。
    pub raw: String,
    /// 在源文本中的字节范围。
    pub range: std::ops::Range<usize>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Segment {
    Text(String),
    Directive(Directive),
}

struct Patterns {
    bracket: Regex,
    quoted: Regex,
    blocks: Vec<(Regex, Regex)>,
}

fn patterns() -> &'static Patterns {
    static PATTERNS: OnceLock<Patterns> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        let bracket = Regex::new(
            r#":([A-Za-z0-9_-]+)\[([^\]\n]+)\](?:\{name=([^}\n]+)\})?"#,
        )
        .expect("directive bracket syntax");
        let quoted_value =
            r#""(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]))*""#;
        let quoted = Regex::new(&format!(
            r#":([A-Za-z0-9_-]+)\{{label=({quoted_value})(?: name=({quoted_value}))?\}}"#
        ))
        .expect("directive quoted syntax");
        let blocks = HIDDEN_BLOCK_PREFIXES
            .into_iter()
            .map(|prefix| {
                let start = Regex::new(&format!(
                    r#"\[\[{prefix}(?::[^\]]+)?\]\]"#
                ))
                .expect("hidden block start");
                let full = Regex::new(&format!(
                    r#"\[\[{prefix}(?::[^\]]+)?\]\][\s\S]*?\[\[/{prefix}(?::[^\]]+)?\]\]"#
                ))
                .expect("hidden block full");
                (start, full)
            })
            .collect();
        Patterns {
            bracket,
            quoted,
            blocks,
        }
    })
}

/// 把文本拆成普通文本与指令芯片段；未命中的 `:` 保持纯文本。
pub fn parse(text: &str) -> Vec<Segment> {
    if !text.contains(':') {
        return vec![Segment::Text(text.to_string())];
    }
    let patterns = patterns();
    let mut found: Vec<(usize, usize, Directive)> = Vec::new();
    for captures in patterns.bracket.captures_iter(text) {
        let whole = captures.get(0).unwrap();
        let kind = captures[1].to_string();
        if kind.len() > 64 {
            continue;
        }
        let label = captures[2].to_string();
        if label.chars().count() > 1024 {
            continue;
        }
        let id = captures
            .get(3)
            .map_or_else(|| label.clone(), |m| m.as_str().to_string());
        if id.chars().count() > 65536 {
            continue;
        }
        found.push((
            whole.start(),
            whole.end(),
            Directive {
                kind,
                label,
                id,
                raw: whole.as_str().to_string(),
                range: whole.start()..whole.end(),
            },
        ));
    }
    for captures in patterns.quoted.captures_iter(text) {
        let whole = captures.get(0).unwrap();
        if captures[1].len() > 64 {
            continue;
        }
        let parse_quoted = |m: regex::Match<'_>| {
            serde_json::from_str::<String>(m.as_str())
                .ok()
                .filter(|value| !value.is_empty() && value.chars().count() <= 1024)
        };
        let Some(label) = parse_quoted(captures.get(2).unwrap()) else {
            continue;
        };
        let id = match captures.get(3) {
            Some(captures_id) => match parse_quoted(captures_id) {
                Some(id) => id,
                None => continue,
            },
            None => label.clone(),
        };
        found.push((
            whole.start(),
            whole.end(),
            Directive {
                kind: captures[1].to_string(),
                label,
                id,
                raw: whole.as_str().to_string(),
                range: whole.start()..whole.end(),
            },
        ));
    }
    if found.is_empty() {
        return vec![Segment::Text(text.to_string())];
    }
    found.sort_by_key(|(start, _, _)| *start);
    let mut segments = Vec::new();
    let mut cursor = 0;
    for (start, end, directive) in found {
        if start < cursor {
            continue;
        }
        if start > cursor {
            segments.push(Segment::Text(text[cursor..start].to_string()));
        }
        segments.push(Segment::Directive(directive));
        cursor = end;
    }
    if cursor < text.len() {
        segments.push(Segment::Text(text[cursor..].to_string()));
    }
    segments
}

pub fn has_directives(text: &str) -> bool {
    text.contains(':')
        && parse(text)
            .iter()
            .any(|segment| matches!(segment, Segment::Directive(_)))
}

/// 序列化芯片文本（Kova `defaultDirectiveFormatter.serialize` 的括号形式）。
pub fn serialize(kind: &str, label: &str, id: &str) -> String {
    let label: String = label
        .chars()
        .filter(|c| !c.is_control() && *c != ']')
        .take(1024)
        .collect();
    if label.is_empty() {
        return String::new();
    }
    let id: String = id.chars().filter(|c| !c.is_control() && *c != '}').collect();
    let attrs = if id.is_empty() || id == label {
        String::new()
    } else {
        format!("{{name={id}}}")
    };
    format!(":{kind}[{label}]{attrs}")
}

fn encode_component(value: &str) -> String {
    let mut out = String::new();
    for byte in value.as_bytes() {
        let c = *byte as char;
        if c.is_ascii_alphanumeric() || "-_.!~*'()".contains(c) {
            out.push(c);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn decode_component(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            if at + 2 >= bytes.len() {
                return None;
            }
            let hex = std::str::from_utf8(&bytes[at + 1..at + 3]).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(out).ok()
}

pub fn build_workspace_directive_id(rel: &str, abs: &str, is_dir: bool) -> String {
    format!(
        "{}:{}:{}",
        if is_dir { "folder" } else { "file" },
        encode_component(rel),
        encode_component(abs)
    )
}

pub fn build_workspace_directive(rel: &str, abs: &str, is_dir: bool) -> String {
    let label = if is_dir {
        format!("{}/", rel.trim_end_matches(['/', '\\']))
    } else {
        rel.to_string()
    };
    let id = build_workspace_directive_id(rel, abs, is_dir);
    let kind = if is_dir { "folder" } else { "file" };
    // 工作区引用的 id 可能超过默认 formatter 的 1024 上限，固定括号拼接。
    format!(":{kind}[{}]{{name={id}}}", label.replace(['[', ']'], "()"))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkspaceReference {
    pub rel: String,
    pub abs_path: String,
    pub is_dir: bool,
}

pub fn parse_workspace_directive_id(value: &str) -> Option<WorkspaceReference> {
    let mut parts = value.split(':');
    let kind = parts.next()?;
    let rel = parts.next()?;
    let abs = parts.next()?;
    if parts.next().is_some() || !matches!(kind, "file" | "folder") {
        return None;
    }
    let rel = decode_component(rel)?;
    let abs_path = decode_component(abs)?;
    if rel.is_empty() || abs_path.is_empty() {
        return None;
    }
    Some(WorkspaceReference {
        rel,
        abs_path,
        is_dir: kind == "folder",
    })
}

fn ref_path(abs: &str) -> String {
    if abs.contains('`') {
        format!("\"{}\"", abs.replace('"', "'"))
    } else {
        format!("`{abs}`")
    }
}

fn workspace_reference_line(reference: &WorkspaceReference) -> String {
    let kind = if reference.is_dir {
        "工作区文件夹"
    } else {
        "工作区文件"
    };
    let rel = if reference.is_dir {
        format!("{}/", reference.rel.trim_end_matches(['/', '\\']))
    } else {
        reference.rel.clone()
    };
    let abs = if reference.is_dir {
        format!("{}/", reference.abs_path.trim_end_matches(['/', '\\']))
    } else {
        reference.abs_path.clone()
    };
    let one_line = |text: &str| text.replace(['\r', '\n'], " ");
    format!(
        "[{kind}] {} → {}",
        one_line(&rel),
        ref_path(&one_line(&abs))
    )
}

/// 工作区引用隐藏块（给模型看）：仅当正文里有 file/folder 芯片时返回。
pub fn build_workspace_context_block(text: &str, boundary: &str) -> Option<String> {
    if !text.contains(":file[") && !text.contains(":folder[") {
        return None;
    }
    let mut lines = Vec::new();
    for segment in parse(text) {
        let Segment::Directive(directive) = segment else {
            continue;
        };
        if !matches!(directive.kind.as_str(), "file" | "folder") {
            continue;
        }
        let reference = parse_workspace_directive_id(&directive.id)
            .or_else(|| parse_workspace_directive_id(&directive.label));
        if let Some(reference) = reference {
            let line = workspace_reference_line(&reference);
            if !lines.contains(&line) {
                lines.push(line);
            }
        }
    }
    if lines.is_empty() {
        return None;
    }
    Some(format!(
        "[[workspace-refs:{boundary}]]\n{}\n[[/workspace-refs:{boundary}]]",
        lines.join("\n")
    ))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CodeReference {
    pub path: String,
    pub start_line: usize,
    pub end_line: usize,
    pub deleted: bool,
}

pub fn parse_code_directive_id(value: &str) -> Option<CodeReference> {
    let (value, deleted) = match value.strip_suffix(":old") {
        Some(rest) => (rest, true),
        None => (value, false),
    };
    let value = value.strip_prefix("code:").unwrap_or(value);
    let (path, range) = value.rsplit_once(':')?;
    let (start, end) = match range.split_once('-') {
        Some((start, end)) => (start.parse::<usize>().ok()?, end.parse::<usize>().ok()?),
        None => {
            let line = range.parse::<usize>().ok()?;
            (line, line)
        }
    };
    if path.is_empty() || start == 0 || end < start {
        return None;
    }
    Some(CodeReference {
        path: path.to_string(),
        start_line: start,
        end_line: end,
        deleted,
    })
}

pub fn build_code_directive(path: &str, start_line: usize, end_line: usize, deleted: bool) -> String {
    let path = path.replace('\\', "/");
    let range = if start_line == end_line {
        start_line.to_string()
    } else {
        format!("{start_line}-{end_line}")
    };
    let id = format!("code:{path}:{range}{}", if deleted { ":old" } else { "" });
    serialize("code", &format!("{path}:{range}"), &id)
}

fn format_code_reference(reference: &CodeReference) -> String {
    let path = reference.path.replace('\\', "/");
    let mentionable = !path.is_empty()
        && path.encode_utf16().count() <= 120
        && !path.starts_with('/')
        && !path.chars().any(|c| {
            c.is_whitespace()
                || c == '@'
                || c <= '\u{1f}'
                || ('\u{7f}'..='\u{9f}').contains(&c)
        })
        && path
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != "..");
    let file = if mentionable {
        format!("@{path}")
    } else {
        format!("`{}`", path.replace(['`', '\r', '\n'], "'"))
    };
    let lines = if reference.start_line == reference.end_line {
        format!("line {}", reference.start_line)
    } else {
        format!("lines {}-{}", reference.start_line, reference.end_line)
    };
    format!(
        "{file} ({}{lines})",
        if reference.deleted { "deleted " } else { "" }
    )
}

/// 发送前展开 `:code[...]` → `@path (lines N-M)`；其它芯片原样保留。
pub fn expand_code_directives(text: &str) -> String {
    if !text.contains(":code[") && !text.contains(":code{") {
        return text.to_string();
    }
    let mut out = String::new();
    let mut changed = false;
    for segment in parse(text) {
        match segment {
            Segment::Text(text) => out.push_str(&text),
            Segment::Directive(directive) if directive.kind == "code" => {
                let reference = parse_code_directive_id(&directive.id)
                    .or_else(|| parse_code_directive_id(&directive.label));
                if let Some(reference) = reference {
                    out.push_str(&format_code_reference(&reference));
                    changed = true;
                } else {
                    out.push_str(&directive.raw);
                }
            }
            Segment::Directive(directive) => out.push_str(&directive.raw),
        }
    }
    if changed { out } else { text.to_string() }
}

/// 发送给模型前的统一处理：展开代码芯片 + 追加工作区引用隐藏块。
pub fn prepare_for_model(text: &str) -> String {
    let expanded = expand_code_directives(text);
    let boundary = format!(
        "{:x}{:x}",
        std::process::id(),
        crate::time::now_ms()
    );
    match build_workspace_context_block(&expanded, &boundary) {
        Some(block) => format!("{expanded}\n\n{block}"),
        None => expanded,
    }
}

/// 剥掉给模型看的隐藏上下文块（workspace/code-comments/library/inbox/...）。
pub fn strip_hidden_blocks(text: &str) -> String {
    let mut out = text.to_string();
    for (start, full) in &patterns().blocks {
        if !out.contains("[[") {
            break;
        }
        out = full.replace_all(&out, "").into_owned();
        if let Some(at) = start.find(&out) {
            out.truncate(at.start());
        }
    }
    out.trim_end_matches([' ', '\t'])
        .trim_end()
        .to_string()
}

/// 用户气泡展示文本：剥隐藏块 + 隐藏模型注记行，保留正文与芯片语法。
pub fn display_text(text: &str) -> String {
    // 普通消息不做任何改写：保留原始换行 / 行边界，避免影响流式 row 布局。
    if !text.contains("[[")
        && !text.contains("[图片已缩放")
        && !text.contains("[图片已从 ")
        && !text.contains("[用户附件：")
    {
        return text.to_string();
    }
    let text = strip_hidden_blocks(text);
    if !text.contains('[') {
        return text;
    }
    let mut kept = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim();
        let hidden = (trimmed.starts_with("[图片已缩放：") && trimmed.ends_with(']'))
            || (trimmed.starts_with("[图片已从 ") && trimmed.ends_with(']'))
            || (trimmed.starts_with("[用户附件：")
                && trimmed.ends_with("请用文件工具读取处理]"));
        if !hidden {
            kept.push(line);
        }
    }
    kept.join("\n").trim_end().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_bracket_and_quoted_directives() {
        let text = r#"see :file[src/a.ts]{name=file:src%2Fa.ts:%2Ftmp%2Fa.ts} and :code[src/b.rs:2-4] plus :note{label="a]b" name="n:1"}"#;
        let segments = parse(text);
        assert_eq!(segments.len(), 6);
        let Segment::Directive(file) = &segments[1] else {
            panic!("file directive")
        };
        assert_eq!(file.kind, "file");
        assert_eq!(file.label, "src/a.ts");
        assert_eq!(file.id, "file:src%2Fa.ts:%2Ftmp%2Fa.ts");
        let Segment::Directive(code) = &segments[3] else {
            panic!("code directive")
        };
        assert_eq!(code.id, "src/b.rs:2-4");
        let Segment::Directive(note) = &segments[5] else {
            panic!("quoted directive")
        };
        assert_eq!(note.label, "a]b");
        assert_eq!(note.id, "n:1");
    }

    #[test]
    fn workspace_directive_round_trips_and_builds_context_block() {
        let directive = build_workspace_directive("src/foo bar.ts", "/tmp/a/src/foo bar.ts", false);
        assert!(directive.starts_with(":file[src/foo bar.ts]{name=file:"));
        let block = build_workspace_context_block(&format!("look at {directive}"), "abc").unwrap();
        assert!(block.starts_with("[[workspace-refs:abc]]"));
        assert!(block.contains("[工作区文件] src/foo bar.ts → `/tmp/a/src/foo bar.ts`"));
        assert!(block.ends_with("[[/workspace-refs:abc]]"));
        let folder = build_workspace_directive("src", "/tmp/a/src", true);
        let block = build_workspace_context_block(&folder, "b").unwrap();
        assert!(block.contains("[工作区文件夹] src/ → `/tmp/a/src/`"));
    }

    #[test]
    fn code_directive_expands_to_mention_reference_for_model() {
        let directive = build_code_directive("src/a.ts", 11, 16, false);
        assert_eq!(directive, ":code[src/a.ts:11-16]{name=code:src/a.ts:11-16}");
        assert_eq!(
            expand_code_directives(&format!("read {directive}")),
            "read @src/a.ts (lines 11-16)"
        );
        let deleted = build_code_directive("src/a.ts", 3, 3, true);
        assert_eq!(
            expand_code_directives(&deleted),
            "@src/a.ts (deleted line 3)"
        );
        let prepared = prepare_for_model(&format!(
            "{directive} {}",
            build_workspace_directive("src/a.ts", "/w/src/a.ts", false)
        ));
        assert!(prepared.contains("@src/a.ts (lines 11-16)"));
        assert!(prepared.contains("[[workspace-refs:"));
    }

    #[test]
    fn display_text_strips_hidden_blocks_and_model_notices() {
        let text = "hello :file[a.ts]{name=file:a.ts:%2Fw%2Fa.ts}\n\n[[workspace-refs:x]]\nrefs\n[[/workspace-refs:x]]\n[图片已缩放：2x]\nworld";
        let shown = display_text(text);
        assert!(shown.contains(":file[a.ts]{name=file:a.ts:%2Fw%2Fa.ts}"));
        assert!(!shown.contains("workspace-refs"));
        assert!(!shown.contains("图片已缩放"));
        assert!(shown.ends_with("world"));
        // Unclosed hidden block truncates from the marker.
        assert_eq!(display_text("body\n[[code-comments:y]]\nraw"), "body");
    }
}
