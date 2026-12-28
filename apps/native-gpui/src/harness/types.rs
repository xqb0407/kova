//! Kova harness 协议数据结构（对齐 packages/pi-runtime/src/types.ts 与 pi-protocol）。
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub fn new_uuid() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

pub fn new_draft_id() -> String {
    format!("__LOCALID_{}", new_uuid())
}

pub fn is_local_draft(id: &str) -> bool {
    id.starts_with("__LOCALID_")
}

/// 权限档（与 pi-protocol APPROVAL_LEVELS 一致）
pub const APPROVAL_LEVELS: [&str; 5] = ["ask", "workspace-write", "auto-edit", "review", "auto"];
/// 权限档下拉里可见项（桌面版隐藏 auto-edit）
pub const VISIBLE_APPROVAL_LEVELS: [&str; 4] = ["ask", "workspace-write", "review", "auto"];

pub fn approval_label(level: &str) -> &'static str {
    match level {
        "ask" => "主动询问",
        "workspace-write" => "工作区内自动",
        "auto-edit" => "自动编辑",
        "review" => "AI 审查",
        "auto" => "完全访问",
        _ => "主动询问",
    }
}

pub fn mode_label(mode: &str) -> &'static str {
    match mode {
        "agent" => "执行",
        "plan" => "计划",
        "ask" => "问答",
        "goal" => "目标",
        "team" => "团队",
        _ => "执行",
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum ContentBlock {
    Text { text: String, state: String },
    Reasoning { text: String, done: bool },
    Tool {
        tool_call_id: String,
        name: String,
        input: Value,
        input_ready: bool,
        output: Option<Value>,
        error_text: Option<String>,
        state: String, // input-streaming | input-available | output-available | output-error
    },
    Divider { kind: String, label: String },
}

#[derive(Clone, Debug)]
pub struct HarnessMessage {
    pub id: String,
    pub role: String, // user | assistant | divider
    pub blocks: Vec<ContentBlock>,
    pub seq: Option<u64>,
    pub optimistic_id: Option<String>,
    pub timestamp: Option<u64>,
    pub is_error: bool,
    pub error_text: Option<String>,
    pub aborted: bool,
}

impl HarnessMessage {
    pub fn has_tool_calls(&self) -> bool {
        self.blocks.iter().any(|b| matches!(b, ContentBlock::Tool { .. }))
    }

    pub fn plain_text(&self) -> String {
        self.blocks
            .iter()
            .filter_map(|b| match b {
                ContentBlock::Text { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n")
    }
}

/// 待审批请求（对齐 PendingToolApprovalView）
#[derive(Clone, Debug)]
pub struct ToolApprovalItem {
    pub approval_id: String,
    pub tool_call_id: String,
    pub tool_name: String,
    pub input: Value,
    pub note: Option<String>,
    pub can_remember: bool,
    pub remember_scopes: Vec<String>,
}

impl ToolApprovalItem {
    pub fn is_plan_exit(&self) -> bool {
        self.tool_name == "plan_exit"
    }
}

/// 提问选项（对齐 QuestionOptionView）
#[derive(Clone, Debug)]
pub struct QuestionOptionView {
    pub title: String,
    pub description: Option<String>,
}

/// 提问项（对齐 QuestionView，组件 id 按数组下标生成 q-<i> / o-<j>）
#[derive(Clone, Debug)]
pub struct QuestionView {
    pub id: String, // q-<index>
    pub title: String,
    pub options: Vec<QuestionOptionView>,
    pub multi_select: bool,
    pub allow_other: bool,
    pub other_placeholder: String,
    pub free_text: bool,
    pub free_text_placeholder: String,
}

#[derive(Clone, Debug)]
pub struct PendingQuestionItem {
    pub question_id: String,
    pub questions: Vec<QuestionView>,
    pub expires_at: Option<String>,
}

impl PendingQuestionItem {
    pub fn parse(view: &Value) -> Option<Self> {
        let question_id = view.get("questionId")?.as_str()?.to_string();
        let qs = view.get("questions")?.as_array()?;
        let mut questions = Vec::new();
        for (i, q) in qs.iter().enumerate() {
            let title = q.get("title").and_then(Value::as_str).unwrap_or("").to_string();
            let mut options = Vec::new();
            if let Some(opts) = q.get("options").and_then(Value::as_array) {
                for o in opts {
                    options.push(QuestionOptionView {
                        title: o.get("title").and_then(Value::as_str).unwrap_or("").to_string(),
                        description: o.get("description").and_then(Value::as_str).map(|s| s.to_string()),
                    });
                }
            }
            let free_text = q.get("freeText").and_then(Value::as_bool).unwrap_or(false);
            let allow_other = if free_text {
                false
            } else {
                q.get("allowOther").and_then(Value::as_bool).unwrap_or(true)
            };
            questions.push(QuestionView {
                id: format!("q-{i}"),
                title,
                options,
                multi_select: q.get("multiSelect").and_then(Value::as_bool).unwrap_or(false),
                allow_other,
                other_placeholder: q.get("otherPlaceholder").and_then(Value::as_str).unwrap_or("输入其它回答…").to_string(),
                free_text,
                free_text_placeholder: q.get("freeTextPlaceholder").and_then(Value::as_str).unwrap_or("输入你的回答…").to_string(),
            });
        }
        Some(Self {
            question_id,
            questions,
            expires_at: view.get("expiresAt").and_then(Value::as_str).map(|s| s.to_string()),
        })
    }
}

/// 队列条目（真实 requestId 即 id）
#[derive(Clone, Debug)]
pub struct QueueItem {
    pub id: String,
    pub text: String,
    pub source: Option<String>,
    pub lane: String, // "steering" | "followUp"
}

#[derive(Default, Clone, Debug)]
pub struct QueueState {
    pub steering: Vec<QueueItem>,
    pub follow_up: Vec<QueueItem>,
    pub paused: bool,
}

impl QueueState {
    pub fn all_items(&self) -> Vec<QueueItem> {
        let mut v = self.steering.clone();
        v.extend(self.follow_up.clone());
        v
    }

    pub fn is_empty(&self) -> bool {
        self.steering.is_empty() && self.follow_up.is_empty()
    }

    pub fn len(&self) -> usize {
        self.steering.len() + self.follow_up.len()
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct PlanningSnapshot {
    pub mode: String,
    pub approval_level: String,
    pub planning: String,
}

impl Default for PlanningSnapshot {
    fn default() -> Self {
        Self {
            mode: "agent".into(),
            approval_level: "ask".into(),
            planning: "inactive".into(),
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct ContextUsage {
    pub used_tokens: u64,
    pub context_window: u64,
}

#[derive(Clone, Debug)]
pub struct TodoItem {
    pub title: String,
    pub status: String,
}

#[derive(Clone, Debug)]
pub struct GoalInfo {
    pub objective: String,
    pub status: String,
}
