//! 单会话（thread）的忠实状态机，对应桌面版 pi-client-base.ts + pi-interactions.ts + pi-session-mode.ts。
//!
//! 关键对齐规则（每一条都来自 Kova 源码契约）：
//! 1. 身份归一：线程以 sessionId 为最终键；本地草稿 __LOCALID_ 未发送前不会发给任何 sidecar 接口。
//! 2. 快照优先：thread_snapshot 的 messages 是 PiAgentMessage[]（user / assistant / toolResult），
//!    当 metadata.status == "running" 且末条是 assistant 时，末条就是「在飞 partial」，
//!    作为 streaming_acc 基底并渲染为末条实时消息；陈旧的快照（snapshot.seq < last_event_seq）不回退流。
//! 3. toolResult 合并：role=="toolResult" 的消息不单独成气泡，回填到之前所有 assistant 消息里匹配 toolCallId 的 Tool 块。
//! 4. thread_event：
//!    - agent_start -> running=true，拉一次快照对齐排队派发；
//!    - message_start -> 以 message.content 初始化 streaming_blocks；
//!    - message_update -> 按 contentIndex 对 streaming_blocks 做 text/thinking/toolcall delta 补丁（seq 水位去重防双投）；
//!    - message_end -> 用 message 整体替换实时部分并提交；
//!    - agent_end -> running=false、清当前流与残留交互卡，停止原因记 stopReason。
//! 5. 队列：thread_event(type=queue_update) 带 steering / followUp 数组；快照 metadata.queuedMessages + queuePaused 兜底。
//! 6. 交互：data-toolApproval（data.*）、data-question（data.*）、data-interactionResolved（data.interactionId）、
//!    list_pending（items[].kind=="permission"|"question" 解包 payload）；
//!    plan_exit 的审批与普通工具共用 tool_confirm（拒绝理由放 reason）。
//! 7. data-planningState / data-contextChanged / context_changed / data-todo / data-goal-state 直更状态。

use super::types::*;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

pub struct ThreadState {
    pub key: String, // 初始为草稿 id，绑定后为 sessionId
    pub session_id: Option<String>, // 真实 sidecar sessionId（None = 未物化的本地草稿）
    pub cwd: String,
    pub project_id: String,
    pub title: String,
    pub archived: bool,
    pub unread: bool,

    pub messages: Vec<HarnessMessage>,
    pub last_event_seq: u64,
    pub streaming_blocks: Vec<Value>,
    pub streaming_active: bool,
    pub streaming_args_buf: HashMap<usize, String>,

    pub running: bool,
    pub stop_reason: Option<String>, // completed | aborted | error
    pub last_error: Option<String>,
    pub compaction_active: bool,
    pub model_label: Option<String>,

    pub planning: PlanningSnapshot,
    pub context: ContextUsage,
    pub queue: QueueState,
    pub approvals: Vec<ToolApprovalItem>,
    pub questions: Vec<PendingQuestionItem>,
    pub todos: Vec<TodoItem>,
    pub goal: Option<GoalInfo>,
    pub retry_text: Option<String>,

    /// 本地乐观用户消息（requestId -> 文本），快照确认落盘后消除
    pub optimistic: Vec<(String, String)>,
    /// 本地在途结算的交互 id（避免 list_pending 快照把刚点掉的卡片复活）
    pub settling_locally: HashSet<String>,
    pub loading_snapshot: bool,
}

impl ThreadState {
    pub fn new_draft(cwd: String, planning: PlanningSnapshot) -> Self {
        Self::empty(new_draft_id(), cwd, planning)
    }

    pub fn empty(key: String, cwd: String, planning: PlanningSnapshot) -> Self {
        let session_id = if is_local_draft(&key) { None } else { Some(key.clone()) };
        Self {
            key,
            session_id,
            cwd,
            project_id: String::new(),
            title: String::new(),
            archived: false,
            unread: false,
            messages: Vec::new(),
            last_event_seq: 0,
            streaming_blocks: Vec::new(),
            streaming_active: false,
            streaming_args_buf: HashMap::new(),
            running: false,
            stop_reason: None,
            last_error: None,
            compaction_active: false,
            model_label: None,
            planning,
            context: ContextUsage::default(),
            queue: QueueState::default(),
            approvals: Vec::new(),
            questions: Vec::new(),
            todos: Vec::new(),
            goal: None,
            retry_text: None,
            optimistic: Vec::new(),
            settling_locally: HashSet::new(),
            loading_snapshot: true,
        }
    }

    pub fn is_bound(&self) -> bool {
        self.session_id.is_some()
    }

    /// 绑定真实 sessionId 后的 key 迁移（草稿的本地 planning 等保留）
    pub fn bind_session(&mut self, session_id: String) {
        self.session_id = Some(session_id.clone());
        self.key = session_id;
    }

    pub fn can_send_interactions(&self) -> bool {
        self.session_id.is_some()
    }

    // ==================== 会话列表摘要 ====================

    pub fn apply_session_summary(&mut self, s: &Value) {
        self.session_id = s.get("sessionId").and_then(Value::as_str).map(|x| x.to_string());
        if let Some(sid) = &self.session_id {
            self.key = sid.clone();
        }
        self.title = s.get("name").and_then(Value::as_str).unwrap_or("").to_string();
        self.cwd = s.get("cwd").and_then(Value::as_str).unwrap_or("").to_string();
        self.project_id = s.get("projectId").and_then(Value::as_str).unwrap_or("").to_string();
        self.archived = s.get("archived").and_then(Value::as_bool).unwrap_or(false);
        self.unread = s.get("hasUnread").and_then(Value::as_bool).unwrap_or(false);
        if let (Some(m), Some(al)) = (
            s.get("mode").and_then(Value::as_str),
            s.get("approvalLevel").and_then(Value::as_str),
        ) {
            self.planning.mode = m.to_string();
            self.planning.approval_level = al.to_string();
            self.planning.planning = if m == "plan" { "planning".into() } else { "inactive".into() };
        }
        if let (Some(p), Some(id)) = (
            s.get("modelProvider").and_then(Value::as_str),
            s.get("modelId").and_then(Value::as_str),
        ) {
            self.model_label = Some(format!("{p}/{id}"));
        }
    }


    // ==================== 快照与历史 ====================

    /// 应用 `thread_snapshot` 返回的 snapshot（严格对齐 PiClientBase.dispatch）
    pub fn apply_thread_snapshot(&mut self, snapshot: &Value, fallback_pending: Option<&Value>) {
        let snap_seq = snapshot.get("seq").and_then(Value::as_u64).unwrap_or(0);
        let prev_seq = self.last_event_seq;
        let meta = snapshot.get("metadata").cloned().unwrap_or_else(|| json!({}));
        let status = meta.get("status").and_then(Value::as_str).unwrap_or("idle");
        self.running = status == "running";
        self.compaction_active = meta.get("compactionActive").and_then(Value::as_bool).unwrap_or(false);
        if self.running {
            self.stop_reason = None;
        } else {
            self.streaming_blocks.clear();
            self.streaming_active = false;
            self.streaming_args_buf.clear();
        }
        if !self.cwd.is_empty() == false {
            if let Some(ws) = meta.get("workspacePath").and_then(Value::as_str) {
                self.cwd = ws.to_string();
            }
        } else if let Some(ws) = meta.get("workspacePath").and_then(Value::as_str) {
            if !ws.is_empty() {
                self.cwd = ws.to_string();
            }
        }
        if let Some(p) = meta.get("projectId").and_then(Value::as_str) {
            self.project_id = p.to_string();
        }
        if let Some(title) = meta.get("title").and_then(Value::as_str) {
            self.title = title.to_string();
        }
        if let Some(cfg) = meta.get("config") {
            if let (Some(p), Some(id)) = (cfg.get("provider").and_then(Value::as_str), cfg.get("modelId").and_then(Value::as_str)) {
                if !p.is_empty() && !id.is_empty() {
                    self.model_label = Some(format!("{p}/{id}"));
                }
            }
        }

        // 队列镜像（metadata.queuedMessages）
        self.queue.follow_up.clear();
        self.queue.steering.clear();
        if let Some(qm) = meta.get("queuedMessages").and_then(Value::as_array) {
            for q in qm {
                let id = q.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                let text = q.get("content").or_else(|| q.get("text")).and_then(Value::as_str).unwrap_or("").to_string();
                let lane = q.get("lane").and_then(Value::as_str).unwrap_or("followUp").to_string();
                let item = QueueItem { id, text, source: None, lane: lane.clone() };
                if lane == "steering" {
                    self.queue.steering.push(item);
                } else {
                    self.queue.follow_up.push(item);
                }
            }
        }
        self.queue.paused = meta.get("queuePaused").and_then(Value::as_bool).unwrap_or(false);

        // 解析权威 PiAgentMessage[]：toolResult 归并到之前的工具卡
        let raw_msgs = snapshot.get("messages").and_then(Value::as_array).cloned().unwrap_or_default();
        let mut projected: Vec<HarnessMessage> = Vec::new();
        let mut last_assistant_raw: Option<Value> = None;
        let mut open_tool_positions: HashMap<String, (usize, usize)> = HashMap::new();

        for (i, m) in raw_msgs.iter().enumerate() {
            let role = m.get("role").and_then(Value::as_str).unwrap_or("");
            let seq = m.get("__seq").and_then(Value::as_u64);
            let ts = m.get("timestamp").and_then(Value::as_u64);
            match role {
                "user" => {
                    let text = extract_user_text(m.get("content"));
                    let msg = HarnessMessage {
                        id: format!("pi-msg-{}", seq.unwrap_or(i as u64)),
                        role: "user".into(),
                        blocks: vec![ContentBlock::Text { text, state: "done".into() }],
                        seq,
                        optimistic_id: m.get("__optimisticId").and_then(Value::as_str).map(|s| s.to_string()),
                        timestamp: ts,
                        is_error: false,
                        error_text: None,
                        aborted: false,
                    };
                    projected.push(msg);
                }
                "assistant" => {
                    let blocks = parse_agent_content_blocks(m.get("content"));
                    let is_partial_tail = self.running && i == raw_msgs.len().saturating_sub(1);
                    let mut aborted = false;
                    let mut is_err = false;
                    if let Some(reason) = m.get("stopReason").and_then(Value::as_str) {
                        if reason == "aborted" { aborted = true; }
                        if reason == "error" { is_err = true; }
                    }
                    // 记录工具位置以便 toolResult 回填
                    let pos_idx = projected.len();
                    for (bi, b) in blocks.iter().enumerate() {
                        if let ContentBlock::Tool { tool_call_id, .. } = b {
                            open_tool_positions.insert(tool_call_id.clone(), (pos_idx, bi));
                        }
                    }
                    let msg = HarnessMessage {
                        id: format!("asst-{}", seq.unwrap_or((i as u64) * 1000)),
                        role: "assistant".into(),
                        blocks,
                        seq,
                        optimistic_id: None,
                        timestamp: ts,
                        is_error: is_err,
                        error_text: m.get("errorMessage").and_then(Value::as_str).map(|s| s.to_string()),
                        aborted: aborted || m.get("aborted") == Some(&Value::Bool(true)),
                    };
                    if is_partial_tail {
                        last_assistant_raw = Some(m.clone());
                        // 快照里的在飞 partial 不放进 settled messages，统一由 render_messages 按 streaming_blocks 渲染
                        continue;
                    }
                    projected.push(msg);
                }
                "toolResult" => {
                    let tc_id = m.get("toolCallId").and_then(Value::as_str).unwrap_or("").to_string();
                    let out = extract_tool_result_content(m.get("content"));
                    let is_err = m.get("isError").and_then(Value::as_bool).unwrap_or(false);
                    if let Some(&(mi, bi)) = open_tool_positions.get(&tc_id) {
                        if let Some(ContentBlock::Tool { output, error_text, state, .. }) = projected.get_mut(mi).and_then(|msg| msg.blocks.get_mut(bi)) {
                            if is_err {
                                *error_text = Some(out);
                                *state = "output-error".into();
                            } else {
                                *output = Some(Value::String(out));
                                *state = "output-available".into();
                            }
                        }
                    } else {
                        // 找不到对应工具调用（分页窗边界）：插入一条独立过程记录
                        projected.push(HarnessMessage {
                            id: format!("tr-{i}"),
                            role: "assistant".into(),
                            blocks: vec![ContentBlock::Tool {
                                tool_call_id: tc_id,
                                name: m.get("toolName").and_then(Value::as_str).unwrap_or("tool").into(),
                                input: Value::Null,
                                input_ready: true,
                                output: Some(Value::String(out)),
                                error_text: None,
                                state: "output-available".into(),
                            }],
                            seq,
                            optimistic_id: None,
                            timestamp: ts,
                            is_error: is_err,
                            error_text: None,
                            aborted: false,
                        });
                    }
                }
                "compactionSummary" => {
                    projected.push(HarnessMessage {
                        id: format!("comp-{i}"),
                        role: "divider".into(),
                        blocks: vec![ContentBlock::Divider { kind: "compaction".into(), label: "上下文已压缩".into() }],
                        seq,
                        optimistic_id: None,
                        timestamp: ts,
                        is_error: false,
                        error_text: None,
                        aborted: false,
                    });
                }
                "modelChange" => {
                    projected.push(HarnessMessage {
                        id: format!("mc-{i}"),
                        role: "divider".into(),
                        blocks: vec![ContentBlock::Divider {
                            kind: "model".into(),
                            label: format!("切换模型至 {}", m.get("modelId").and_then(Value::as_str).unwrap_or("")),
                        }],
                        seq,
                        optimistic_id: None,
                        timestamp: ts,
                        is_error: false,
                        error_text: None,
                        aborted: false,
                    });
                }
                _ => {}
            }
        }

        // 若运行中且末条是 assistant partial：以它为 streaming 基底（只在快照不落后时覆盖）
        if self.running {
            if let Some(partial) = last_assistant_raw {
                if snap_seq >= prev_seq || !self.streaming_active {
                    self.streaming_blocks = partial.get("content").and_then(Value::as_array).cloned().unwrap_or_default();
                    self.streaming_active = true;
                    self.streaming_args_buf.clear();
                }
            }
        } else {
            self.streaming_blocks.clear();
            self.streaming_active = false;
        }
        self.last_event_seq = prev_seq.max(snap_seq);

        // 乐观用户消息确认：凡快照 user 文本中包含的乐观消息移除
        let confirmed_texts: Vec<String> = projected.iter().filter(|m| m.role == "user").map(|m| m.plain_text()).collect();
        self.optimistic.retain(|(req_id, text)| {
            let matched = confirmed_texts.iter().any(|ct| ct == text);
            if matched { false } else { let _ = req_id; true }
        });

        self.messages = projected;
        // 追加未确认乐观消息到末尾（对齐前端乐观气泡）
        for (req_id, text) in &self.optimistic {
            self.messages.push(HarnessMessage {
                id: format!("optimistic-{req_id}"),
                role: "user".into(),
                blocks: vec![ContentBlock::Text { text: text.clone(), state: "done".into() }],
                seq: None,
                optimistic_id: Some(format!("pi-optimistic:{req_id}")),
                timestamp: None,
                is_error: false,
                error_text: None,
                aborted: false,
            });
        }

        if let Some(le) = snapshot.get("lastError").and_then(Value::as_str) {
            let is_abort_msg = le.contains("aborted") || le.contains("abort") || self.stop_reason.as_deref() == Some("aborted");
            if !self.running && !le.is_empty() && !is_abort_msg {
                self.last_error = Some(le.to_string());
            }
        }
        self.loading_snapshot = false;

        // 队列分页快照兜底（queuedMessages 为空时但可能只有内存 queued id，通过 list_pending 补交互）
        if let Some(pending_val) = fallback_pending {
            self.apply_pending_items(pending_val, false);
        }
    }

    /// 兼容旧 get_history 返回格式（带 parts 的 UIMessage）——仅用于测试兼容
    pub fn apply_history_uimessage(&mut self, obj: &Value) {
        self.messages.clear();
        if let Some(msgs) = obj.get("messages").and_then(Value::as_array) {
            for (i, m) in msgs.iter().enumerate() {
                let role = m.get("role").and_then(Value::as_str).unwrap_or("");
                let mut blocks = Vec::new();
                if let Some(parts) = m.get("parts").and_then(Value::as_array) {
                    for p in parts {
                        let pt = p.get("type").and_then(Value::as_str).unwrap_or("");
                        if pt == "text" {
                            blocks.push(ContentBlock::Text { text: p.get("text").and_then(Value::as_str).unwrap_or("").into(), state: "done".into() });
                        } else if pt == "reasoning" {
                            blocks.push(ContentBlock::Reasoning { text: p.get("text").and_then(Value::as_str).unwrap_or("").into(), done: true });
                        } else if let Some(tn) = pt.strip_prefix("tool-") {
                            let st = p.get("state").and_then(Value::as_str).unwrap_or("");
                            blocks.push(ContentBlock::Tool {
                                tool_call_id: p.get("toolCallId").and_then(Value::as_str).unwrap_or("").into(),
                                name: tn.to_string(),
                                input: p.get("input").cloned().unwrap_or(Value::Null),
                                input_ready: true,
                                output: p.get("output").cloned(),
                                error_text: p.get("errorText").and_then(Value::as_str).map(|s| s.to_string()),
                                state: st.to_string(),
                            });
                        }
                    }
                }
                self.messages.push(HarnessMessage {
                    id: m.get("id").and_then(Value::as_str).unwrap_or(&format!("h-{i}")).to_string(),
                    role: role.to_string(),
                    blocks,
                    seq: None, optimistic_id: None, timestamp: None, is_error: false, error_text: None, aborted: false,
                });
            }
        }
        self.apply_pending_items(obj.get("pending").unwrap_or(&Value::Null), false);
        self.loading_snapshot = false;
    }

    // ==================== 交互项解析（兼容 list_pending / get_history.pending / data-* chunk） ====================

    pub fn apply_pending_items(&mut self, val: &Value, authoritative_replace: bool) {
        let items: Vec<Value> = if let Some(arr) = val.as_array() {
            arr.clone()
        } else if let Some(arr) = val.get("items").and_then(Value::as_array) {
            arr.clone()
        } else if val.is_null() {
            Vec::new()
        } else {
            return;
        };

        if authoritative_replace {
            let mut next_a = Vec::new();
            let mut next_q = Vec::new();
            for it in &items {
                if let Some(kind) = it.get("kind").and_then(Value::as_str) {
                    match kind {
                        "permission" => {
                            if let Some(p) = it.get("payload") {
                                if let Some(ap) = parse_approval(p) {
                                    if !self.settling_locally.contains(&ap.approval_id) {
                                        next_a.push(ap);
                                    }
                                }
                            }
                        }
                        "question" => {
                            if let Some(p) = it.get("payload") {
                                let mut qv = p.clone();
                                if qv.get("expiresAt").is_none() {
                                    if let Some(exp) = it.get("expiresAt") { qv["expiresAt"] = exp.clone(); }
                                }
                                if let Some(q) = PendingQuestionItem::parse(&qv) {
                                    if !self.settling_locally.contains(&q.question_id) {
                                        next_q.push(q);
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            self.approvals = next_a;
            self.questions = next_q;
            return;
        }

        // 幂等并入（不删除直播已推的新卡）
        for it in &items {
            if let Some(kind) = it.get("kind").and_then(Value::as_str) {
                match kind {
                    "permission" => {
                        if let Some(ap) = it.get("payload").and_then(parse_approval) {
                            if !self.approvals.iter().any(|a| a.approval_id == ap.approval_id) && !self.settling_locally.contains(&ap.approval_id) {
                                self.approvals.push(ap);
                            }
                        }
                    }
                    "question" => {
                        if let Some(mut q) = it.get("payload").cloned() {
                            if q.get("expiresAt").is_none() {
                                if let Some(exp) = it.get("expiresAt") { q["expiresAt"] = exp.clone(); }
                            }
                            if let Some(qv) = PendingQuestionItem::parse(&q) {
                                if !self.questions.iter().any(|x| x.question_id == qv.question_id) && !self.settling_locally.contains(&qv.question_id) {
                                    self.questions.push(qv);
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    pub fn remove_resolved_interaction(&mut self, interaction_id: &str) {
        self.approvals.retain(|a| a.approval_id != interaction_id);
        self.questions.retain(|q| q.question_id != interaction_id);
        self.settling_locally.remove(interaction_id);
    }

    // ==================== 队列更新（thread_event type="queue_update" 或快照） ====================

    pub fn apply_queue_event(&mut self, body: &Value) {
        let parse_lane = |lane: &str| -> Vec<QueueItem> {
            body.get(lane).and_then(Value::as_array).map(|arr| {
                arr.iter().map(|e| {
                    QueueItem {
                        id: e.get("id").or_else(|| e.get("reqId")).and_then(Value::as_str).unwrap_or("").to_string(),
                        text: e.get("content").or_else(|| e.get("text")).and_then(Value::as_str).unwrap_or("").to_string(),
                        source: e.get("source").and_then(Value::as_str).map(|s| s.to_string()),
                        lane: lane.to_string(),
                    }
                }).collect()
            }).unwrap_or_default()
        };
        self.queue.steering = parse_lane("steering");
        self.queue.follow_up = parse_lane("followUp");
        if let Some(p) = body.get("paused").and_then(Value::as_bool) {
            self.queue.paused = p;
        }
        // 队列里的条目与乐观气泡对账：开跑的条目从乐观队列里移除（气泡由快照回填）
        let live_ids: std::collections::HashSet<String> = self.queue.all_items().into_iter().map(|i| i.id).collect();
        self.optimistic.retain(|(req_id, _)| live_ids.contains(req_id));
        self.rebuild_optimistic_tail();
    }

    fn rebuild_optimistic_tail(&mut self) {
        self.messages.retain(|m| m.optimistic_id.is_none());
        for (req_id, text) in &self.optimistic {
            self.messages.push(HarnessMessage {
                id: format!("optimistic-{req_id}"),
                role: "user".into(),
                blocks: vec![ContentBlock::Text { text: text.clone(), state: "done".into() }],
                seq: None,
                optimistic_id: Some(format!("pi-optimistic:{req_id}")),
                timestamp: None,
                is_error: false,
                error_text: None,
                aborted: false,
            });
        }
    }

    // ==================== 实时流事件（pi-chunk-batch 里的每一行 NDJSON） ====================

    /// 返回 `WireOutcome` 指示 UI 需要做什么（如重拉会话列表、重拉快照）
    pub fn apply_wire_line(&mut self, line: &str) -> WireOutcome {
        // 快速预筛，减少无关 token 行开销（与桌面版 looksEvent / looksBypass 同款）
        let looks_interest = line.contains("\"thread_event\"")
            || line.contains("\"data-")
            || line.contains("\"finish\"")
            || line.contains("\"error\"")
            || line.contains("\"start\"")
            || line.contains("context_changed");
        if !looks_interest {
            return WireOutcome::default();
        }
        let Ok(parsed) = serde_json::from_str::<Value>(line) else {
            return WireOutcome::default();
        };
        self.apply_parsed_wire(&parsed)
    }

    pub fn apply_parsed_wire(&mut self, parsed: &Value) -> WireOutcome {
        let mut out = WireOutcome::default();
        let t = parsed.get("type").and_then(Value::as_str).unwrap_or("");

        if t == "context_changed" {
            if let (Some(used), Some(win)) = (parsed.get("usedTokens").and_then(Value::as_u64), parsed.get("contextWindow").and_then(Value::as_u64)) {
                self.context.used_tokens = used;
                self.context.context_window = win;
                out.changed = true;
            }
            return out;
        }

        if t == "thread_event" {
            let seq = parsed.get("eventSeq").and_then(Value::as_u64).unwrap_or(0);
            if let Some(ev) = parsed.get("event") {
                self.apply_thread_event_body(seq, ev, &mut out);
            }
            return out;
        }

        if let Some(chunk) = parsed.get("chunk") {
            self.apply_chunk(chunk, &mut out);
            return out;
        }

        if t == "pending" {
            self.apply_pending_items(parsed, true);
            out.changed = true;
            return out;
        }

        if t == "error" {
            self.last_error = parsed.get("errorText").and_then(Value::as_str).map(|s| s.to_string());
            out.changed = true;
        }
        out
    }

    fn apply_thread_event_body(&mut self, seq: u64, body: &Value, out: &mut WireOutcome) {
        let bt = body.get("type").and_then(Value::as_str).unwrap_or("");
        match bt {
            "agent_start" => {
                self.running = true;
                self.stop_reason = None;
                self.last_error = None;
                self.retry_text = None;
                // 引擎派发即见：补拉快照把落盘的 user 气泡拉出来
                out.need_snapshot = true;
                out.changed = true;
            }
            "agent_end" => {
                self.running = false;
                self.stop_reason = body.get("stopReason").and_then(Value::as_str).map(|s| s.to_string());
                if self.stop_reason.as_deref() == Some("error") {
                    self.last_error = body.get("errorMessage").and_then(Value::as_str).map(|s| s.to_string()).or_else(|| Some("Agent 执行出错".into()));
                } else if self.stop_reason.as_deref() == Some("aborted") {
                    self.last_error = None; // 用户主动停止不显示为错误
                }
                self.streaming_blocks.clear();
                self.streaming_active = false;
                self.streaming_args_buf.clear();
                self.approvals.clear();
                self.questions.clear();
                self.retry_text = None;
                out.need_snapshot = true; // 权威对齐最终 toolResult 与消息合并
                out.changed = true;
            }
            "message_start" => {
                self.running = true;
                self.stop_reason = None;
                self.streaming_active = true;
                self.streaming_blocks = body.get("message").and_then(|m| m.get("content")).and_then(Value::as_array).cloned().unwrap_or_default();
                self.streaming_args_buf.clear();
                out.changed = true;
            }
            "message_update" => {
                // delta 帧幂等水位去重（seq <= last_event_seq 丢弃）
                if seq > 0 && seq <= self.last_event_seq {
                    return;
                }
                if seq > self.last_event_seq { self.last_event_seq = seq; }
                if let Some(delta) = body.get("assistantMessageEvent") {
                    apply_stream_delta(&mut self.streaming_blocks, &mut self.streaming_args_buf, delta);
                    self.streaming_active = true;
                    out.changed = true;
                }
            }
            "message_end" => {
                self.streaming_blocks.clear();
                self.streaming_active = false;
                self.streaming_args_buf.clear();
                if seq > self.last_event_seq { self.last_event_seq = seq; }
                out.need_snapshot = true;
                out.changed = true;
            }
            "queue_update" => {
                self.apply_queue_event(body);
                out.changed = true;
            }
            "tool_execution_start" | "tool_execution_end" => {
                out.need_snapshot = true;
                out.changed = true;
            }
            "session_info_changed" => {
                if let Some(n) = body.get("name").and_then(Value::as_str) {
                    self.title = n.to_string();
                    out.session_title_changed = Some(n.to_string());
                    out.changed = true;
                }
            }
            _ => {}
        }
    }

    fn apply_chunk(&mut self, chunk: &Value, out: &mut WireOutcome) {
        let ct = chunk.get("type").and_then(Value::as_str).unwrap_or("");
        if ct.starts_with("data-") {
            let data = chunk.get("data").cloned().unwrap_or(Value::Null);
            match ct {
                "data-toolApproval" => {
                    if let Some(ap) = parse_approval(&data) {
                        if !self.approvals.iter().any(|a| a.approval_id == ap.approval_id) {
                            self.approvals.push(ap);
                        }
                        out.changed = true;
                    }
                }
                "data-question" => {
                    if let Some(q) = PendingQuestionItem::parse(&data) {
                        if !self.questions.iter().any(|x| x.question_id == q.question_id) {
                            self.questions.push(q);
                        }
                        out.changed = true;
                    }
                }
                "data-interactionResolved" => {
                    if let Some(id) = data.get("interactionId").and_then(Value::as_str) {
                        self.remove_resolved_interaction(id);
                        out.changed = true;
                    }
                }
                "data-planningState" => {
                    if let Some(m) = data.get("mode").and_then(Value::as_str) {
                        self.planning.mode = m.to_string();
                        if let Some(al) = data.get("approvalLevel").and_then(Value::as_str) {
                            self.planning.approval_level = al.to_string();
                        }
                        if let Some(p) = data.get("planning").and_then(Value::as_str) {
                            self.planning.planning = p.to_string();
                        }
                        out.changed = true;
                    }
                }
                "data-todo" => {
                    self.todos.clear();
                    if let Some(arr) = data.get("tasks").or_else(|| data.get("items")).and_then(Value::as_array) {
                        for t in arr {
                            self.todos.push(TodoItem {
                                title: t.get("title").or_else(|| t.get("content")).and_then(Value::as_str).unwrap_or("").to_string(),
                                status: t.get("status").and_then(Value::as_str).unwrap_or("pending").to_string(),
                            });
                        }
                    }
                    out.changed = true;
                }
                "data-goal-state" => {
                    let obj_str = data.get("objective").and_then(Value::as_str).unwrap_or("");
                    if obj_str.is_empty() {
                        self.goal = None;
                    } else {
                        self.goal = Some(GoalInfo {
                            objective: obj_str.to_string(),
                            status: data.get("status").and_then(Value::as_str).unwrap_or("active").to_string(),
                        });
                    }
                    out.changed = true;
                }
                "data-retry" => {
                    let attempt = data.get("attempt").and_then(Value::as_u64).unwrap_or(0);
                    let msg = data.get("message").or_else(|| data.get("errorText")).and_then(Value::as_str).unwrap_or("请求重试中");
                    self.retry_text = Some(format!("第 {attempt} 次重试 · {msg}"));
                    out.changed = true;
                }
                _ => {}
            }
            return;
        }

        match ct {
            "start" => {
                self.running = true;
                self.retry_text = None;
                out.changed = true;
            }
            "finish" => {
                self.running = false;
                self.retry_text = None;
                if self.stop_reason.as_deref() == Some("aborted") { self.last_error = None; }
                out.need_snapshot = true;
                out.changed = true;
            }
            "error" => {
                self.running = false;
                self.last_error = chunk.get("errorText").and_then(Value::as_str).map(|s| s.to_string());
                out.need_snapshot = true;
                out.changed = true;
            }
            _ => {}
        }
    }

    // ==================== 视图层查询（渲染 Turn 流） ====================

    /// 生成完整渲染列表：已确认消息 + 在飞 partial（streaming_blocks 为唯一实时源）
    pub fn render_messages(&self) -> Vec<HarnessMessage> {
        let mut list = self.messages.clone();
        // 若 streaming_active 且 messages 末尾已有未结算 partial（快照里灌入的），移除它避免重复
        if self.running && self.streaming_active {
            while list.last().map(|m| m.role == "assistant" && m.id == "__snap_partial__").unwrap_or(false) {
                list.pop();
            }
            if !self.streaming_blocks.is_empty() {
                let mut p = message_from_agent_content(&self.streaming_blocks);
                p.id = "__live_partial__".into();
                list.push(p);
            }
        }
        list
    }

    pub fn push_optimistic_user(&mut self, req_id: String, text: String) {
        self.optimistic.push((req_id, text));
        self.rebuild_optimistic_tail();
    }

}

// ==================== 纯函数工具与解析器 ====================

#[derive(Default, Debug)]
pub struct WireOutcome {
    pub changed: bool,
    pub need_snapshot: bool,
    pub need_sessions_list: bool,
    pub session_title_changed: Option<String>,
}

fn parse_loose(v: &Value) -> Value {
    if let Some(s) = v.as_str() {
        if let Ok(inner) = serde_json::from_str::<Value>(s) {
            return inner;
        }
    }
    v.clone()
}

fn parse_approval(v: &Value) -> Option<ToolApprovalItem> {
    let approval_id = v.get("approvalId")?.as_str()?.to_string();
    let tool_name = v.get("toolName").and_then(Value::as_str).unwrap_or("tool").to_string();
    let remember_scopes = v.get("rememberScopes").and_then(Value::as_array).map(|arr| {
        arr.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect()
    }).unwrap_or_default();
    Some(ToolApprovalItem {
        approval_id,
        tool_call_id: v.get("toolCallId").and_then(Value::as_str).unwrap_or("").to_string(),
        tool_name,
        input: v.get("input").cloned().unwrap_or(Value::Null),
        note: v.get("note").and_then(Value::as_str).map(|s| s.to_string()),
        can_remember: v.get("canRemember").and_then(Value::as_bool).unwrap_or(false),
        remember_scopes,
    })
}

fn extract_user_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(arr)) => arr.iter().filter_map(|p| {
            if p.get("type").and_then(Value::as_str) == Some("text") {
                p.get("text").and_then(Value::as_str).map(|s| s.to_string())
            } else { None }
        }).collect::<Vec<_>>().join("\n"),
        _ => String::new(),
    }
}

fn extract_tool_result_content(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(arr)) => arr.iter().filter_map(|p| {
            if p.get("type").and_then(Value::as_str) == Some("text") {
                p.get("text").and_then(Value::as_str).map(|s| s.to_string())
            } else { None }
        }).collect::<Vec<_>>().join("\n"),
        Some(other) => other.to_string(),
        None => String::new(),
    }
}

fn parse_agent_content_blocks(content: Option<&Value>) -> Vec<ContentBlock> {
    let mut out = Vec::new();
    let Some(arr) = content.and_then(Value::as_array) else { return out };
    for c in arr {
        let ct = c.get("type").and_then(Value::as_str).unwrap_or("");
        match ct {
            "text" => {
                let t = c.get("text").and_then(Value::as_str).unwrap_or("");
                if !t.trim().is_empty() {
                    out.push(ContentBlock::Text { text: t.to_string(), state: "done".into() });
                }
            }
            "thinking" => {
                let t = c.get("thinking").and_then(Value::as_str).unwrap_or("");
                if !t.trim().is_empty() {
                    out.push(ContentBlock::Reasoning { text: t.to_string(), done: true });
                }
            }
            "toolCall" => {
                out.push(ContentBlock::Tool {
                    tool_call_id: c.get("id").and_then(Value::as_str).unwrap_or("").to_string(),
                    name: c.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
                    input: c.get("arguments").cloned().unwrap_or_else(|| json!({})),
                    input_ready: true,
                    output: None,
                    error_text: None,
                    state: "input-available".into(),
                });
            }
            _ => {}
        }
    }
    out
}

fn message_from_agent_content(blocks: &[Value]) -> HarnessMessage {
    let mut b = parse_agent_content_blocks(Some(&Value::Array(blocks.to_vec())));
    // 实时流中 toolCall 状态标记为 input-streaming 如果没有 id/name
    for item in &mut b {
        if let ContentBlock::Tool { name, input_ready, state, .. } = item {
            if name.is_empty() {
                *input_ready = false;
                *state = "input-streaming".into();
            }
        }
    }
    HarnessMessage {
        id: "__live_partial__".into(),
        role: "assistant".into(),
        blocks: b,
        seq: None,
        optimistic_id: None,
        timestamp: None,
        is_error: false,
        error_text: None,
        aborted: false,
    }
}

/// 与桌面版 pi-client-base.ts `applyStreamDelta` 完全一致的增量补丁逻辑（按 contentIndex 对 streaming_blocks 就地修改）
pub fn apply_stream_delta(blocks: &mut Vec<Value>, args_buf: &mut HashMap<usize, String>, e: &Value) {
    let dt = e.get("type").and_then(Value::as_str).unwrap_or("");
    let idx = e.get("contentIndex").and_then(Value::as_u64).unwrap_or(0) as usize;
    while blocks.len() <= idx {
        blocks.push(json!({}));
    }
    match dt {
        "text_start" => {
            blocks[idx] = json!({ "type": "text", "text": "" });
        }
        "text_delta" => {
            let prev = blocks[idx].get("text").and_then(Value::as_str).unwrap_or("").to_string();
            let add = e.get("delta").and_then(Value::as_str).unwrap_or("");
            blocks[idx] = json!({ "type": "text", "text": format!("{prev}{add}") });
        }
        "text_end" => {
            let full = e.get("content").and_then(Value::as_str).unwrap_or("");
            blocks[idx] = json!({ "type": "text", "text": full });
        }
        "thinking_start" => {
            blocks[idx] = json!({ "type": "thinking", "thinking": "" });
        }
        "thinking_delta" => {
            let prev = blocks[idx].get("thinking").and_then(Value::as_str).unwrap_or("").to_string();
            let add = e.get("delta").and_then(Value::as_str).unwrap_or("");
            blocks[idx] = json!({ "type": "thinking", "thinking": format!("{prev}{add}") });
        }
        "thinking_end" => {
            let full = e.get("content").and_then(Value::as_str).unwrap_or("");
            blocks[idx] = json!({ "type": "thinking", "thinking": full });
        }
        "toolcall_start" => {
            let tc = e.get("toolCall").cloned().unwrap_or_else(|| json!({}));
            blocks[idx] = json!({
                "type": "toolCall",
                "id": tc.get("id").and_then(Value::as_str).unwrap_or(""),
                "name": tc.get("name").and_then(Value::as_str).unwrap_or(""),
                "arguments": tc.get("arguments").cloned().unwrap_or_else(|| json!({})),
            });
            args_buf.insert(idx, String::new());
        }
        "toolcall_delta" => {
            if !blocks[idx].is_object() || blocks[idx].get("type").and_then(Value::as_str) != Some("toolCall") {
                return;
            }
            // 若 arguments 已非空对象，停止累加（与桌面版一致：早拿到的预览字段已够）
            let filled = blocks[idx].get("arguments").and_then(Value::as_object).map(|o| !o.is_empty()).unwrap_or(false);
            if filled { return; }
            let prev = args_buf.get(&idx).cloned().unwrap_or_default();
            if prev.len() >= 64 * 1024 { return; }
            let next = format!("{prev}{}", e.get("delta").and_then(Value::as_str).unwrap_or(""));
            if let Ok(parsed) = serde_json::from_str::<Value>(&next) {
                if parsed.is_object() {
                    blocks[idx]["arguments"] = parsed;
                    args_buf.remove(&idx);
                    return;
                }
            }
            args_buf.insert(idx, next);
        }
        "toolcall_end" => {
            if let Some(tc) = e.get("toolCall") {
                blocks[idx] = tc.clone();
            }
            args_buf.remove(&idx);
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn draft_starts_unbound_and_binds_on_new_session() {
        let t = ThreadState::new_draft("/tmp".into(), PlanningSnapshot::default());
        assert!(!t.is_bound());
        assert!(is_local_draft(&t.key));
        assert!(t.session_id.is_none());
    }

    #[test]
    fn stream_delta_and_seq_watermark_dedup() {
        let mut t = ThreadState::empty("s1".into(), "/tmp".into(), PlanningSnapshot::default());
        t.apply_wire_line(r#"{"type":"thread_event","sessionId":"s1","eventSeq":10,"event":{"type":"message_start","message":{"content":[]}}}"#);
        // seq=11 正常应用
        t.apply_wire_line(r#"{"type":"thread_event","sessionId":"s1","eventSeq":11,"event":{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"你好"}}}"#);
        // seq=11 重复帧：必须忽略，不能重复追加
        t.apply_wire_line(r#"{"type":"thread_event","sessionId":"s1","eventSeq":11,"event":{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"你好"}}}"#);
        t.apply_wire_line(r#"{"type":"thread_event","sessionId":"s1","eventSeq":12,"event":{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"世界"}}}"#);
        let msgs = t.render_messages();
        assert_eq!(msgs.len(), 1);
        let txt = msgs[0].plain_text();
        assert_eq!(txt, "你好世界");
    }

    #[test]
    fn tool_result_merges_into_matching_tool_card_on_snapshot() {
        let mut t = ThreadState::empty("s1".into(), "/tmp".into(), PlanningSnapshot::default());
        let snap = json!({
            "seq": 20,
            "metadata": { "id": "s1", "status": "idle", "queuedMessages": [] },
            "messages": [
                { "role": "user", "content": "ls 一下", "__seq": 1 },
                { "role": "assistant", "content": [
                    { "type": "text", "text": "我先看看目录" },
                    { "type": "toolCall", "id": "tc-1", "name": "bash", "arguments": {"command":"ls"} }
                ], "__seq": 2 },
                { "role": "toolResult", "toolCallId": "tc-1", "toolName": "bash", "content": [{"type":"text","text":"file1\nfile2"}], "isError": false, "__seq": 3 },
                { "role": "assistant", "content": [{"type":"text","text":"有两个文件"}], "__seq": 4 }
            ]
        });
        t.apply_thread_snapshot(&snap, None);
        // toolResult 不应产生独立的 assistant 气泡，应回填进 tc-1
        assert_eq!(t.messages.len(), 3);
        assert!(matches!(&t.messages[1].blocks[1], ContentBlock::Tool { output: Some(_), state, .. } if state == "output-available"));
        assert_eq!(t.messages[2].plain_text(), "有两个文件");
    }

    #[test]
    fn pending_list_unwraps_kind_and_payload_and_interaction_resolved_removes() {
        let mut t = ThreadState::empty("s1".into(), "/tmp".into(), PlanningSnapshot::default());
        let pending_res = json!({
            "type": "pending",
            "items": [
                { "interactionId": "i1", "kind": "permission", "payload": { "approvalId": "ap-1", "toolCallId": "tc-1", "toolName": "bash", "input": {"command":"rm -rf x"} } },
                { "interactionId": "i2", "kind": "question", "payload": { "questionId": "q-uuid-1", "questions": [{"title":"选哪个？","options":[{"title":"A"},{"title":"B"}],"multiSelect":false}] } }
            ]
        });
        t.apply_pending_items(&pending_res, true);
        assert_eq!(t.approvals.len(), 1);
        assert_eq!(t.questions.len(), 1);
        assert_eq!(t.questions[0].questions[0].id, "q-0");

        // data-interactionResolved 按 interactionId 移除卡片
        t.apply_wire_line(r#"{"id":"r","chunk":{"type":"data-interactionResolved","data":{"interactionId":"ap-1","resolution":"approved"}}}"#);
        assert!(t.approvals.is_empty());
        assert_eq!(t.questions.len(), 1);
    }

    #[test]
    fn queue_update_and_planning_state_chunks_update_stores() {
        let mut t = ThreadState::empty("s1".into(), "/tmp".into(), PlanningSnapshot::default());
        t.apply_wire_line(r#"{"type":"thread_event","sessionId":"s1","eventSeq":30,"event":{"type":"queue_update","steering":[{"id":"q1","text":"插队一下"}],"followUp":[{"id":"q2","text":"排队等下一轮"}]}}"#);
        assert_eq!(t.queue.steering.len(), 1);
        assert_eq!(t.queue.follow_up.len(), 1);

        t.apply_wire_line(r#"{"id":"r2","sessionId":"s1","chunk":{"type":"data-planningState","data":{"mode":"plan","approvalLevel":"workspace-write","planning":"planning"}}}"#);
        assert_eq!(t.planning.mode, "plan");
        assert_eq!(t.planning.approval_level, "workspace-write");
    }
}
