//! Kova 会话状态归约（对应桌面版 pi-client-base.ts + pi-interactions.ts 的核心逻辑）。
//!
//! 输入：
//!  - `get_history` 返回的 `{ type: "history", messages: UIMessage[], pending: [...] }`
//!  - `pi-chunk-batch` 里的原始 NDJSON 行：
//!     - `{ "type": "thread_event", "sessionId": ..., "event": { "type": "message_start" | "message_update" | "message_end" | "agent_start" | "agent_end" | ..., ... } }`
//!     - `{ "id": ..., "chunk": { "type": "data-toolApproval" | "finish" | "error" | "text-delta" | ..., ... }, "sessionId": ... }`
//!     - `{ "type": "sessions_changed", ... }` 等自发通知
//!  - `list_pending` 返回的待交互项

use serde_json::{json, Value};

#[derive(Clone, Debug)]
pub struct SessionSummary {
    pub id: String,
    pub title: String,
    pub first_message: String,
    pub cwd: String,
    pub unread: bool,
    pub archived: bool,
    pub updated_at: String,
    pub mode: String,
    pub approval_level: String,
    pub model_label: String,
    pub project_id: String,
    pub app_mode: String,
}

impl SessionSummary {
    pub fn display_title(&self) -> String {
        if !self.title.trim().is_empty() {
            return self.title.trim().to_string();
        }
        let fm = self.first_message.trim();
        if fm.is_empty() {
            return "新会话".into();
        }
        fm.chars().take(36).collect()
    }
}

#[derive(Clone, Debug)]
pub enum Block {
    Text(String),
    Reasoning(String),
    Tool {
        id: String,
        name: String,
        input: Value,
        output: Option<Value>,
        is_error: bool,
    },
}

#[derive(Clone, Debug)]
pub struct ChatMessage {
    pub id: String,
    pub role: String, // "user" | "assistant" | "other"
    pub blocks: Vec<Block>,
}

impl ChatMessage {
    pub fn text_joined(&self) -> String {
        self.blocks
            .iter()
            .filter_map(|b| match b {
                Block::Text(t) => Some(t.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n")
    }
}

#[derive(Clone, Debug)]
pub struct ApprovalRequest {
    pub approval_id: String,
    pub tool_call_id: String,
    pub tool_name: String,
    pub input: Value,
    pub can_remember: bool,
    pub session_id: String,
}

#[derive(Default)]
pub struct ChatState {
    pub sessions: Vec<SessionSummary>,
    pub active_session_id: Option<String>,
    pub cwd: String,
    pub messages: Vec<ChatMessage>,
    pub approvals: Vec<ApprovalRequest>,
    pub running: bool,
    pub last_error: Option<String>,
    pub streaming_text: String,
    pub streaming_thinking: String,
    pub streaming_blocks: Vec<Value>,
    pub last_event_seq: u64,
    pub model_label: String,
    pub mode: String,
    pub approval_level: String,
    pub expanded_tools: std::collections::HashSet<(usize, usize)>,
    pub context_used: u64,
    pub context_window: u64,
    pub app_mode: String,
    /// 用于缓存流式消息编译结果
    pub history_loading: bool,
}

impl ChatState {
    pub fn apply_sessions(&mut self, value: &Value) {
        // pi_request 返回的 value 可能是字符串（JSON 编码）或直接对象
        let obj = parse_loose(value);
        let arr = obj.get("sessions").and_then(Value::as_array).cloned().unwrap_or_default();
        let mut list = Vec::new();
        for s in arr {
            let id = s
                .get("sessionId")
                .and_then(Value::as_str)
                .or_else(|| s.get("id").and_then(Value::as_str))
                .unwrap_or("")
                .to_string();
            if id.is_empty() {
                continue;
            }
            list.push(SessionSummary {
                id,
                title: s.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
                first_message: s
                    .get("firstMessage")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                cwd: s.get("cwd").and_then(Value::as_str).unwrap_or("").to_string(),
                unread: s.get("hasUnread").and_then(Value::as_bool).unwrap_or(false),
                archived: s.get("archived").and_then(Value::as_bool).unwrap_or(false),
                updated_at: s.get("modified").and_then(Value::as_str).unwrap_or("").to_string(),
                mode: s.get("mode").and_then(Value::as_str).unwrap_or("agent").to_string(),
                approval_level: s.get("approvalLevel").and_then(Value::as_str).unwrap_or("ask").to_string(),
                model_label: s.get("modelId").and_then(Value::as_str).map(|id| {
                    let p = s.get("modelProvider").and_then(Value::as_str).unwrap_or("");
                    if p.is_empty() { id.to_string() } else { format!("{p}/{id}") }
                }).unwrap_or_else(|| s.get("model").map(|m| {
                    let p = m.get("provider").and_then(Value::as_str).unwrap_or("");
                    let id = m.get("modelId").and_then(Value::as_str).unwrap_or("");
                    if p.is_empty() { id.to_string() } else { format!("{p}/{id}") }
                }).unwrap_or_default()),
                project_id: s.get("projectId").and_then(Value::as_str).unwrap_or("").to_string(),
                app_mode: s.get("appMode").and_then(Value::as_str).unwrap_or("code").to_string(),

            });
        }
        // 按 modified 倒序排
        list.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        self.sessions = list;
    }

    pub fn select_session(&mut self, session_id: &str) {
        self.active_session_id = Some(session_id.to_string());
        self.expanded_tools.clear();
        if let Some(s) = self.sessions.iter().find(|s| s.id == session_id).cloned() {
            if !s.cwd.is_empty() {
                self.cwd = s.cwd.clone();
            }
            self.mode = s.mode.clone();
            self.approval_level = s.approval_level.clone();
            self.app_mode = s.app_mode.clone();
            if let Some(ml) = s.model_label.strip_prefix("") { if !ml.is_empty() { self.model_label = ml.to_string(); } }
        }
        self.messages.clear();
        self.approvals.clear();
        self.running = false;
        self.last_error = None;
        self.streaming_blocks.clear();
        self.history_loading = true;
    }

    pub fn apply_history(&mut self, value: &Value) {
        let obj = parse_loose(value);
        let mut out = Vec::new();
        if let Some(msgs) = obj.get("messages").and_then(Value::as_array) {
            for m in msgs {
                let role = m.get("role").and_then(Value::as_str).unwrap_or("").to_string();
                let mut blocks = Vec::new();
                if let Some(parts) = m.get("parts").and_then(Value::as_array) {
                    for p in parts {
                        let pt = p.get("type").and_then(Value::as_str).unwrap_or("");
                        if pt == "text" {
                            let text = p.get("text").and_then(Value::as_str).unwrap_or("");
                            if !text.trim().is_empty() {
                                blocks.push(Block::Text(text.to_string()));
                            }
                        } else if pt == "reasoning" {
                            let text = p.get("text").and_then(Value::as_str).unwrap_or("");
                            if !text.trim().is_empty() {
                                blocks.push(Block::Reasoning(text.to_string()));
                            }
                        } else if let Some(tool_name) = pt.strip_prefix("tool-") {
                            let id = p
                                .get("toolCallId")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let state = p.get("state").and_then(Value::as_str).unwrap_or("");
                            let is_error = state == "output-error";
                            blocks.push(Block::Tool {
                                id,
                                name: tool_name.to_string(),
                                input: p.get("input").cloned().unwrap_or(Value::Null),
                                output: p.get("output").cloned().filter(|v| !v.is_null()),
                                is_error,
                            });
                        }
                    }
                }
                if blocks.is_empty() {
                    continue;
                }
                let id = m
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                out.push(ChatMessage { id, role, blocks });
            }
        }
        self.messages = out;
        self.history_loading = false;
        // 回放 pending 交互
        self.approvals.clear();
        if let Some(pending) = obj.get("pending").and_then(Value::as_array) {
            for item in pending {
                if let Some(ap) = parse_pending_item(item, self.active_session_id.as_deref().unwrap_or("")) {
                    self.approvals.push(ap);
                }
            }
        }
        // 若历史里正在运行（存在未收尾的 pending 或快照 running）
        if self.approvals.is_empty() {
            self.running = false;
        }
    }

    pub fn apply_pending_list(&mut self, value: &Value) {
        let obj = parse_loose(value);
        if let Some(items) = obj.get("items").and_then(Value::as_array) {
            self.approvals.clear();
            for item in items {
                if let Some(ap) = parse_pending_item(item, self.active_session_id.as_deref().unwrap_or("")) {
                    self.approvals.push(ap);
                }
            }
        }
    }

    /// 消费一行 `pi-chunk-batch` 原始行。返回是否需要刷新界面。
    pub fn apply_wire_line(&mut self, line: &str) -> bool {
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            return false;
        };
        // 会话列表变化广播：交由上层触发重新拉 list_sessions
        let t = v.get("type").and_then(Value::as_str).unwrap_or("");

        // 1. thread_event：实时增量（text/thinking/toolcall）
        if t == "thread_event" {
            let sid = v.get("sessionId").and_then(Value::as_str).unwrap_or("");
            if let Some(active) = &self.active_session_id {
                if !sid.is_empty() && sid != active {
                    return false;
                }
            }
            if let Some(ev) = v.get("event") {
                return self.apply_thread_event(ev);
            }
            return false;
        }

        // 2. 带 chunk 的流式帧（data-toolApproval / finish / error / text-delta）
        if let Some(chunk) = v.get("chunk") {
            let sid = v
                .get("sessionId")
                .and_then(Value::as_str)
                .unwrap_or_else(|| {
                    // 无 sessionId 字段时只在 active 会话上消费
                    ""
                });
            if !sid.is_empty() && self.active_session_id.as_deref() != Some(sid) {
                return false;
            }
            return self.apply_chunk(chunk);
        }

        if t == "context_changed" {
            if let (Some(used), Some(win)) = (v.get("usedTokens").and_then(Value::as_u64), v.get("contextWindow").and_then(Value::as_u64)) {
                self.context_used = used;
                self.context_window = win;
                return true;
            }
        }
        if t == "context_info" {
            let used = v.get("usedTokens").and_then(Value::as_u64).unwrap_or(0);
            let win = v.get("contextWindow").and_then(Value::as_u64).unwrap_or(0);
            if win > 0 {
                self.context_used = used;
                self.context_window = win;
                return true;
            }
        }
        if t == "list_pending_result" || t == "pending" {
            self.apply_pending_list(&v);
            return true;
        }

        false
    }

    fn apply_thread_event(&mut self, ev: &Value) -> bool {
        let et = ev.get("type").and_then(Value::as_str).unwrap_or("");
        match et {
            "agent_start" => {
                self.running = true;
                self.last_error = None;
                self.streaming_blocks.clear();
                true
            }
            "agent_end" => {
                self.running = false;
                self.commit_streaming();
                self.approvals.clear();
                true
            }
            "message_start" => {
                self.running = true;
                self.streaming_blocks.clear();
                if let Some(content) = ev.get("message").and_then(|m| m.get("content")).and_then(Value::as_array) {
                    for c in content {
                        self.push_stream_block(c.clone());
                    }
                }
                self.rebuild_streaming_message();
                true
            }
            "message_update" => {
                if let Some(delta) = ev.get("assistantMessageEvent") {
                    self.apply_delta(delta);
                    self.rebuild_streaming_message();
                    return true;
                }
                false
            }
            "message_end" => {
                if let Some(msg) = ev.get("message") {
                    self.replace_last_assistant_with_message(msg);
                }
                self.streaming_blocks.clear();
                true
            }
            _ => false,
        }
    }

    fn push_stream_block(&mut self, block: Value) {
        let bt = block.get("type").and_then(Value::as_str).unwrap_or("");
        match bt {
            "text" => {
                if let Some(t) = block.get("text").and_then(Value::as_str) {
                    self.streaming_text.push_str(t);
                }
            }
            "thinking" => {
                if let Some(t) = block.get("thinking").and_then(Value::as_str) {
                    self.streaming_thinking.push_str(t);
                }
            }
            _ => {}
        }
        self.streaming_blocks.push(block);
    }

    fn apply_delta(&mut self, e: &Value) {
        let dt = e.get("type").and_then(Value::as_str).unwrap_or("");
        let idx = e.get("contentIndex").and_then(Value::as_u64).unwrap_or(0) as usize;
        while self.streaming_blocks.len() <= idx {
            self.streaming_blocks.push(json!({}));
        }
        match dt {
            "text_start" => {
                self.streaming_blocks[idx] = json!({ "type": "text", "text": "" });
            }
            "text_delta" => {
                let prev = self.streaming_blocks[idx]
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let add = e.get("delta").and_then(Value::as_str).unwrap_or("");
                self.streaming_blocks[idx] = json!({ "type": "text", "text": format!("{prev}{add}") });
            }
            "text_end" => {
                let full = e.get("content").and_then(Value::as_str).unwrap_or("");
                self.streaming_blocks[idx] = json!({ "type": "text", "text": full });
            }
            "thinking_start" => {
                self.streaming_blocks[idx] = json!({ "type": "thinking", "thinking": "" });
            }
            "thinking_delta" => {
                let prev = self.streaming_blocks[idx]
                    .get("thinking")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let add = e.get("delta").and_then(Value::as_str).unwrap_or("");
                self.streaming_blocks[idx] = json!({ "type": "thinking", "thinking": format!("{prev}{add}") });
            }
            "thinking_end" => {
                let full = e.get("content").and_then(Value::as_str).unwrap_or("");
                self.streaming_blocks[idx] = json!({ "type": "thinking", "thinking": full });
            }
            "toolcall_start" => {
                let tc = e.get("toolCall").cloned().unwrap_or_else(|| json!({}));
                self.streaming_blocks[idx] = json!({
                    "type": "toolCall",
                    "id": tc.get("id").and_then(Value::as_str).unwrap_or(""),
                    "name": tc.get("name").and_then(Value::as_str).unwrap_or(""),
                    "arguments": tc.get("arguments").cloned().unwrap_or_else(|| json!({})),
                });
            }
            "toolcall_delta" => {
                // 流式工具入参增量：只把 delta 缓存在临时字段，等 toolcall_end 换完整 arguments
                let prev = self.streaming_blocks[idx]
                    .get("_rawArgs")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let add = e.get("delta").and_then(Value::as_str).unwrap_or("");
                self.streaming_blocks[idx]["_rawArgs"] = Value::String(format!("{prev}{add}"));
                if let Ok(parsed) = serde_json::from_str::<Value>(&format!("{prev}{add}")) {
                    self.streaming_blocks[idx]["arguments"] = parsed;
                }
            }
            "toolcall_end" => {
                if let Some(tc) = e.get("toolCall") {
                    self.streaming_blocks[idx] = tc.clone();
                }
            }
            "done" => {
                if let Some(msg) = e.get("message") {
                    self.replace_last_assistant_with_message(msg);
                }
            }
            "error" => {
                if let Some(err) = e.get("error") {
                    self.last_error = Some(err.to_string());
                }
            }
            _ => {}
        }
    }

    fn rebuild_streaming_message(&mut self) {
        let mut blocks = Vec::new();
        for b in &self.streaming_blocks {
            let bt = b.get("type").and_then(Value::as_str).unwrap_or("");
            match bt {
                "text" => {
                    let t = b.get("text").and_then(Value::as_str).unwrap_or("");
                    if !t.is_empty() {
                        blocks.push(Block::Text(t.to_string()));
                    }
                }
                "thinking" => {
                    let t = b.get("thinking").and_then(Value::as_str).unwrap_or("");
                    if !t.is_empty() {
                        blocks.push(Block::Reasoning(t.to_string()));
                    }
                }
                "toolCall" => {
                    blocks.push(Block::Tool {
                        id: b.get("id").and_then(Value::as_str).unwrap_or("").to_string(),
                        name: b.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
                        input: b.get("arguments").cloned().unwrap_or_else(|| json!({})),
                        output: None,
                        is_error: false,
                    });
                }
                _ => {}
            }
        }
        self.set_live_stream_message(blocks);
    }

    fn set_live_stream_message(&mut self, blocks: Vec<Block>) {
        let existing_idx = self
            .messages
            .iter()
            .rposition(|m| m.id.starts_with("__live_stream__"));
        if let Some(i) = existing_idx {
            if blocks.is_empty() {
                self.messages.remove(i);
            } else {
                self.messages[i].blocks = blocks;
            }
        } else if !blocks.is_empty() {
            self.messages.push(ChatMessage {
                id: "__live_stream__".into(),
                role: "assistant".into(),
                blocks,
            });
        }
    }

    fn replace_last_assistant_with_message(&mut self, msg: &Value) {
        let mut blocks = Vec::new();
        if let Some(content) = msg.get("content").and_then(Value::as_array) {
            for c in content {
                let ct = c.get("type").and_then(Value::as_str).unwrap_or("");
                match ct {
                    "text" => {
                        let t = c.get("text").and_then(Value::as_str).unwrap_or("");
                        if !t.is_empty() {
                            blocks.push(Block::Text(t.to_string()));
                        }
                    }
                    "thinking" => {
                        let t = c.get("thinking").and_then(Value::as_str).unwrap_or("");
                        if !t.is_empty() {
                            blocks.push(Block::Reasoning(t.to_string()));
                        }
                    }
                    "toolCall" => {
                        blocks.push(Block::Tool {
                            id: c.get("id").and_then(Value::as_str).unwrap_or("").to_string(),
                            name: c.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
                            input: c.get("arguments").cloned().unwrap_or_else(|| json!({})),
                            output: None,
                            is_error: false,
                        });
                    }
                    _ => {}
                }
            }
        }
        if blocks.is_empty() {
            self.set_live_stream_message(Vec::new());
            return;
        }
        let live_idx = self
            .messages
            .iter()
            .rposition(|m| m.id.starts_with("__live_stream__"));
        if let Some(i) = live_idx {
            self.messages[i].id = format!("live-{}", uuid::Uuid::new_v4().simple());
            self.messages[i].blocks = blocks;
        } else {
            self.messages.push(ChatMessage {
                id: format!("msg-{}", uuid::Uuid::new_v4().simple()),
                role: "assistant".into(),
                blocks,
            });
        }
    }

    fn commit_streaming(&mut self) {
        let has_live = self.messages.iter().any(|m| m.id.starts_with("__live_stream__"));
        if has_live {
            self.set_live_stream_message(Vec::new());
        }
        // 注意：正式 toolResult 配对在历史落盘完成前可能要等 get_history；
        // 此处不立即清 running（外层在 agent_end 后调 get_history 对齐 output）。
    }

    fn apply_chunk(&mut self, chunk: &Value) -> bool {
        let ct = chunk.get("type").and_then(Value::as_str).unwrap_or("");
        match ct {
            "data-toolApproval" => {
                if let Some(data) = chunk.get("data") {
                    if let Some(ap) = parse_approval_data(data, self.active_session_id.as_deref().unwrap_or("")) {
                        if !self.approvals.iter().any(|a| a.approval_id == ap.approval_id) {
                            self.approvals.push(ap);
                        }
                        return true;
                    }
                }
                false
            }
            "data-toolApprovalResolved" | "data-interactionResolved" => {
                let id = chunk
                    .get("data")
                    .and_then(|d| d.get("approvalId").or_else(|| d.get("id")))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if !id.is_empty() {
                    self.approvals.retain(|a| a.approval_id != id);
                    return true;
                }
                false
            }
            "tool-output-available" => {
                if let Some(tool_id) = chunk.get("toolCallId").and_then(Value::as_str) {
                    let out = chunk.get("output").cloned().unwrap_or(Value::Null);
                    self.attach_tool_output(tool_id, out, false);
                    return true;
                }
                false
            }
            "tool-output-error" => {
                if let Some(tool_id) = chunk.get("toolCallId").and_then(Value::as_str) {
                    let out = chunk.get("errorText").cloned().unwrap_or(Value::String("error".into()));
                    self.attach_tool_output(tool_id, out, true);
                    return true;
                }
                false
            }
            "finish" => {
                self.running = false;
                self.approvals.clear();
                true
            }
            "error" => {
                self.running = false;
                self.last_error = Some(
                    chunk
                        .get("errorText")
                        .and_then(Value::as_str)
                        .unwrap_or("模型调用出错")
                        .to_string(),
                );
                true
            }
            "text-delta" => {
                // 兼容旧式 {chunk:{type:"text-delta"}} 流
                let delta = chunk
                    .get("delta")
                    .or_else(|| chunk.get("textDelta"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if !delta.is_empty() {
                    self.append_live_text(delta);
                    return true;
                }
                false
            }
            _ => false,
        }
    }

    fn append_live_text(&mut self, delta: &str) {
        if let Some(last) = self.messages.last_mut() {
            if last.id.starts_with("__live_stream__") {
                if let Some(Block::Text(t)) = last.blocks.last_mut() {
                    t.push_str(delta);
                    return;
                }
            }
        }
        self.messages.push(ChatMessage {
            id: "__live_stream__".into(),
            role: "assistant".into(),
            blocks: vec![Block::Text(delta.to_string())],
        });
    }

    fn attach_tool_output(&mut self, tool_call_id: &str, output: Value, is_error: bool) {
        for msg in self.messages.iter_mut().rev() {
            for b in msg.blocks.iter_mut() {
                if let Block::Tool {
                    id, output: slot, is_error: err_slot, ..
                } = b
                {
                    if id == tool_call_id {
                        *slot = Some(output.clone());
                        *err_slot = is_error;
                        return;
                    }
                }
            }
        }
    }

    pub fn optimistic_user_message(&mut self, text: &str) {
        self.messages.push(ChatMessage {
            id: format!("local-{}", uuid::Uuid::new_v4().simple()),
            role: "user".into(),
            blocks: vec![Block::Text(text.to_string())],
        });
        self.running = true;
        self.last_error = None;
    }

    pub fn resolve_approval(&mut self, approval_id: &str) {
        self.approvals.retain(|a| a.approval_id != approval_id);
    }
}

fn parse_approval_data(data: &Value, session_id: &str) -> Option<ApprovalRequest> {
    let approval_id = data.get("approvalId").and_then(Value::as_str)?.to_string();
    Some(ApprovalRequest {
        approval_id,
        tool_call_id: data.get("toolCallId").and_then(Value::as_str).unwrap_or("").to_string(),
        tool_name: data.get("toolName").and_then(Value::as_str).unwrap_or("tool").to_string(),
        input: data.get("input").cloned().unwrap_or(Value::Null),
        can_remember: data.get("canRemember").and_then(Value::as_bool).unwrap_or(false),
        session_id: session_id.to_string(),
    })
}

fn parse_pending_item(item: &Value, fallback_session: &str) -> Option<ApprovalRequest> {
    // list_pending 的 items 结构可能是 { kind: "tool_approval", ... } 或直接含 approvalId
    if let Some(ap) = item.get("approvalId") {
        let v = item.clone();
        let mut v = v;
        if v.get("toolName").is_none() {
            if let Some(tn) = item.get("tool") {
                v["toolName"] = tn.clone();
            }
        }
        let _ = ap;
        return parse_approval_data(&v, fallback_session);
    }
    if let Some(d) = item.get("data") {
        return parse_approval_data(d, fallback_session);
    }
    None
}

pub fn parse_loose(v: &Value) -> Value {
    if let Some(s) = v.as_str() {
        if let Ok(inner) = serde_json::from_str::<Value>(s) {
            return inner;
        }
    }
    v.clone()
}

/// 测试：保证 message_update 的 text_delta 能拼接、thread_event 能触发文本更新
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stream_delta_and_tool_approval_reconstruct_message() {
        let mut st = ChatState {
            active_session_id: Some("s1".into()),
            ..Default::default()
        };
        st.apply_wire_line(r#"{"type":"thread_event","sessionId":"s1","event":{"type":"message_start","message":{"role":"assistant","content":[]}}}"#);
        st.apply_wire_line(r#"{"type":"thread_event","sessionId":"s1","event":{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"你好"}}}"#);
        st.apply_wire_line(r#"{"type":"thread_event","sessionId":"s1","event":{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"世界"}}}"#);
        assert_eq!(st.messages.len(), 1);
        assert_eq!(st.messages[0].text_joined(), "你好世界");

        st.apply_wire_line(r#"{"id":"r1","chunk":{"type":"data-toolApproval","data":{"approvalId":"a1","toolCallId":"tc1","toolName":"bash","input":{"command":"ls"}}},"sessionId":"s1"}"#);
        assert_eq!(st.approvals.len(), 1);
        st.resolve_approval("a1");
        assert!(st.approvals.is_empty());

        st.apply_wire_line(r#"{"type":"thread_event","sessionId":"s1","event":{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"你好世界"}]}}}"#);
        st.apply_wire_line(r#"{"type":"thread_event","sessionId":"s1","event":{"type":"agent_end"}}"#);
        assert!(!st.running);
        assert!(!st.messages.iter().any(|m| m.id.starts_with("__live_stream__")));
        assert_eq!(st.messages[0].text_joined(), "你好世界");
    }
}
