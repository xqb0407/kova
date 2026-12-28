//! 多会话全局状态中枢（对应桌面版 PiClientBase 多路分发 + pi-running + pi-thread-adapter registry）。
//!
//! 职责：
//! - 持有所有已加载的 `ThreadState`（键为 draftId 或真实 sessionId），并维护 `draft_id -> sessionId` 映射；
//! - 全局运行中会话集合 `running_ids`（由 `list_running`、agent_start/agent_end 事件共同维护）；
//! - 分发来自 WS 的 `pi-chunk-batch` 行：
//!     - `thread_event` 按 `sessionId` 路由到对应 ThreadState（后台会话也更新 running/标题/未读）；
//!     - 带 `sessionId` 的旁路 chunk（data-toolApproval / data-question 等）按 `sessionId` 分发；
//!     - 无 `sessionId` 的旧式 `{id, chunk}` 帧用 inflight `requestId -> sessionId` 表回填归属；
//! - 会话列表（SessionSummary）与运行态合并；
//! - 草稿模式：新对话只是创建一个本地 `ThreadState::new_draft`（不调任何 sidecar 接口，不污染会话列表），
//!   首次发送时才触发 create_session 流程，并在拿到真实 sessionId 后 rekey 并发送 prompt。

use super::thread::{ThreadState, WireOutcome};
use super::types::*;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Debug)]
pub struct SessionSummaryItem {
    pub session_id: String,
    pub title: String,
    pub first_message: String,
    pub cwd: String,
    pub project_id: String,
    pub unread: bool,
    pub archived: bool,
    pub modified: String,
    pub message_count: i64,
    pub model_provider: String,
    pub model_id: String,
    pub mode: String,
    pub approval_level: String,
}

impl SessionSummaryItem {
    pub fn display_title(&self) -> String {
        if !self.title.trim().is_empty() {
            return self.title.clone();
        }
        if !self.first_message.trim().is_empty() {
            return self.first_message.chars().take(40).collect();
        }
        "新对话".into()
    }
}

pub struct HarnessStore {
    pub threads: HashMap<String, ThreadState>,
    /// draft_id -> sessionId 绑定关系
    pub draft_to_session: HashMap<String, String>,
    pub active_key: Option<String>, // 当前显示的 thread key（可能是 draft-xxx，也可能是 sessionId）
    pub sessions: Vec<SessionSummaryItem>,
    pub running_ids: HashSet<String>,
    pub global_planning: PlanningSnapshot, // kv pi.mode 全局默认档
    pub global_cwd: String,                // 当前选择的工作区目录（草稿默认 cwd）
    /// 本客户端发起的 prompt：requestId -> sessionId（用于无 sessionId 的旧式 chunk 路由）
    pub inflight_req: HashMap<String, String>,
    /// prompt 在飞期间用户选中的草稿模式快照，待 sessionId 绑定后下发给 sidecar
    pub draft_pending_mode: HashMap<String, PlanningSnapshot>,
}

impl HarnessStore {
    pub fn new() -> Self {
        let mut store = Self {
            threads: HashMap::new(),
            draft_to_session: HashMap::new(),
            active_key: None,
            sessions: Vec::new(),
            running_ids: HashSet::new(),
            global_planning: PlanningSnapshot::default(),
            global_cwd: String::new(),
            inflight_req: HashMap::new(),
            draft_pending_mode: HashMap::new(),
        };
        store.enter_draft();
        store
    }

    /// 进入一个全新的本地草稿（不调用 sidecar，不产生数据库行）
    pub fn enter_draft(&mut self) -> String {
        let draft = ThreadState::new_draft(self.global_cwd.clone(), self.global_planning.clone());
        let key = draft.key.clone();
        self.threads.insert(key.clone(), draft);
        self.active_key = Some(key.clone());
        key
    }

    pub fn active_thread(&self) -> Option<&ThreadState> {
        let k = self.active_key.as_ref()?;
        self.resolve_key(k).and_then(|rk| self.threads.get(&rk))
    }

    pub fn active_thread_mut(&mut self) -> Option<&mut ThreadState> {
        let k = self.active_key.clone()?;
        let rk = self.resolve_key(&k)?;
        self.threads.get_mut(&rk)
    }

    /// 把 draft key 解析为当前真实存储 key（草稿可能已经被物化为 sessionId）
    pub fn resolve_key(&self, key: &str) -> Option<String> {
        if self.threads.contains_key(key) {
            return Some(key.to_string());
        }
        if let Some(sid) = self.draft_to_session.get(key) {
            if self.threads.contains_key(sid) {
                return Some(sid.clone());
            }
        }
        None
    }

    pub fn thread_by_session(&self, session_id: &str) -> Option<&ThreadState> {
        self.threads.get(session_id)
    }

    pub fn thread_by_session_mut(&mut self, session_id: &str) -> Option<&mut ThreadState> {
        self.threads.get_mut(session_id)
    }

    pub fn active_session_id(&self) -> Option<String> {
        self.active_thread().and_then(|t| t.session_id.clone())
    }

    /// 草稿发送第一条消息时调用：物化占位草稿 id（后端生成 sessionId 后调用 bind_draft_to_session）
    pub fn begin_materialize_draft(&mut self, draft_key: &str, req_id: &str, prompt_text: &str) -> bool {
        let Some(draft) = self.threads.get_mut(draft_key) else { return false };
        if draft.is_bound() {
            return false;
        }
        // 草稿的 requestId 先在草稿条目上暂存；拿到 sessionId 后补发 prompt
        draft.optimistic.push((req_id.to_string(), prompt_text.to_string()));
        true
    }

    /// 后端 new_session 返回真实 sessionId 后：把草稿 ThreadState rekey 到 sessionId 下
    pub fn bind_draft_to_session(&mut self, draft_key: &str, session_id: &str, cwd: Option<&str>, project_id: Option<&str>) -> Option<String> {
        let mut draft = self.threads.remove(draft_key)?;
        draft.bind_session(session_id.to_string());
        if let Some(c) = cwd {
            if !c.is_empty() { draft.cwd = c.to_string(); }
        }
        if let Some(p) = project_id {
            self.threads.get_mut(draft_key); // no-op
            draft.project_id = p.to_string();
        }
        draft.loading_snapshot = false;
        self.draft_to_session.insert(draft_key.to_string(), session_id.to_string());

        if let Some(mut pm) = self.draft_pending_mode.remove(draft_key) {
            pm.planning = if pm.mode == "plan" { "planning".into() } else { "inactive".into() };
            draft.planning = pm;
        }
        if self.active_key.as_deref() == Some(draft_key) {
            self.active_key = Some(session_id.to_string());
        }
        self.threads.insert(session_id.to_string(), draft);
        Some(session_id.to_string())
    }

    pub fn select_session(&mut self, session_id: &str) {
        self.active_key = Some(session_id.to_string());
        if !self.threads.contains_key(session_id) {
            let mut t = ThreadState::empty(session_id.to_string(), String::new(), self.global_planning.clone());
            t.loading_snapshot = true;
            // 从会话列表摘要预填元信息
            if let Some(s) = self.sessions.iter().find(|s| s.session_id == session_id) {
                t.cwd = s.cwd.clone();
                t.title = s.title.clone();
            }
            self.threads.insert(session_id.to_string(), t);
        } else if let Some(t) = self.threads.get_mut(session_id) {
            if t.messages.is_empty() {
                t.loading_snapshot = true;
            }
        }
    }

    pub fn apply_sessions_list(&mut self, val: &Value) {
        let obj = if let Some(s) = val.as_str() { serde_json::from_str::<Value>(s).unwrap_or_else(|_| val.clone()) } else { val.clone() };
        let arr = obj.get("sessions").and_then(Value::as_array).cloned().unwrap_or_default();
        let mut list = Vec::new();
        for s in &arr {
            let sid = s.get("sessionId").and_then(Value::as_str).unwrap_or("").to_string();
            if sid.is_empty() { continue; }
            list.push(SessionSummaryItem {
                session_id: sid,
                title: s.get("name").and_then(Value::as_str).unwrap_or("").into(),
                first_message: s.get("firstMessage").and_then(Value::as_str).unwrap_or("").into(),
                cwd: s.get("cwd").and_then(Value::as_str).unwrap_or("").into(),
                project_id: s.get("projectId").and_then(Value::as_str).unwrap_or("").into(),
                unread: s.get("hasUnread").and_then(Value::as_bool).unwrap_or(false),
                archived: s.get("archived").and_then(Value::as_bool).unwrap_or(false),
                modified: s.get("modified").and_then(Value::as_str).unwrap_or("").into(),
                message_count: s.get("messageCount").and_then(Value::as_i64).unwrap_or(0),
                model_provider: s.get("modelProvider").and_then(Value::as_str).unwrap_or("").into(),
                model_id: s.get("modelId").and_then(Value::as_str).unwrap_or("").into(),
                mode: s.get("mode").and_then(Value::as_str).unwrap_or("agent").into(),
                approval_level: s.get("approvalLevel").and_then(Value::as_str).unwrap_or("ask").into(),
            });
        }
        list.sort_by(|a, b| b.modified.cmp(&a.modified));
        self.sessions = list;
    }

    pub fn apply_running_list(&mut self, val: &Value) {
        let obj = if let Some(s) = val.as_str() { serde_json::from_str::<Value>(s).unwrap_or_else(|_| val.clone()) } else { val.clone() };
        self.running_ids = obj.get("sessionIds").and_then(Value::as_array)
            .map(|arr| arr.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect())
            .unwrap_or_default();
        // 同步到各 ThreadState.running（仅限非 streaming 更新时的保守同步）
        for (sid, th) in &mut self.threads {
            if th.session_id.as_deref() == Some(sid.as_str()) && !th.running {
                th.running = self.running_ids.contains(sid);
            }
        }
    }

    pub fn apply_global_mode_kv(&mut self, raw: &str) {
        if let Ok(v) = serde_json::from_str::<Value>(raw) {
            if let Some(m) = v.get("mode").and_then(Value::as_str) {
                if m == "agent" || m == "ask" {
                    self.global_planning.mode = m.to_string();
                }
            }
            if let Some(al) = v.get("approvalLevel").and_then(Value::as_str) {
                self.global_planning.approval_level = al.to_string();
            }
        }
    }

    /// 分发一批 NDJSON 行（来自 `pi-chunk-batch`）。返回受影响的 sessionId 集合（需拉快照的）与是否需刷新会话列表。
    pub fn dispatch_wire_lines(&mut self, lines: &[String]) -> DispatchResult {
        let mut out = DispatchResult::default();

        for line in lines {
            // 全局会话标题即时变更
            if line.contains("\"session_info_changed\"") {
                if let Ok(p) = serde_json::from_str::<Value>(line) {
                    if p.get("type").and_then(Value::as_str) == Some("thread_event") {
                        if let Some(sid) = p.get("sessionId").and_then(Value::as_str) {
                            if let Some(name) = p.get("event").and_then(|e| e.get("name")).and_then(Value::as_str) {
                                for s in &mut self.sessions {
                                    if s.session_id == sid { s.title = name.to_string(); }
                                }
                            }
                        }
                    }
                }
            }

            let Ok(parsed) = serde_json::from_str::<Value>(line) else { continue };

            if parsed.get("type").and_then(Value::as_str) == Some("thread_event") {
                let sid = parsed.get("sessionId").and_then(Value::as_str).unwrap_or("").to_string();
                let ev_type = parsed.get("event").and_then(|e| e.get("type")).and_then(Value::as_str).unwrap_or("");
                if !sid.is_empty() {
                    if ev_type == "agent_start" {
                        self.running_ids.insert(sid.clone());
                    } else if ev_type == "agent_end" {
                        self.running_ids.remove(&sid);
                    }
                    // 若该 sid 尚未在本地 threads 中（例如后台自动化或他窗发起），且是当前活跃线程则创建
                    let key_to_use = if self.threads.contains_key(&sid) {
                        Some(sid.clone())
                    } else if self.active_key.as_deref() == Some(&sid) {
                        let t = ThreadState::empty(sid.clone(), String::new(), self.global_planning.clone());
                        self.threads.insert(sid.clone(), t);
                        Some(sid.clone())
                    } else {
                        None
                    };
                    if let Some(k) = key_to_use {
                        if let Some(t) = self.threads.get_mut(&k) {
                            let wo = t.apply_parsed_wire(&parsed);
                            if wo.need_snapshot { out.need_snapshot.insert(k.clone()); }
                            if wo.changed { out.changed_keys.insert(k); }
                        }
                    }
                }
                continue;
            }

            // chunk 帧（审批、提问、settled 等）
            if let Some(chunk) = parsed.get("chunk") {
                let ct = chunk.get("type").and_then(Value::as_str).unwrap_or("");
                let sid_opt = parsed.get("sessionId").and_then(Value::as_str).map(|s| s.to_string())
                    .or_else(|| parsed.get("id").and_then(Value::as_str).and_then(|rid| self.inflight_req.get(rid).cloned()));

                // finish / error 帧：配对 inflight requestId，触发权威快照拉取
                if ct == "finish" || ct == "error" || ct == "start" {
                    if let Some(rid) = parsed.get("id").and_then(Value::as_str) {
                        if let Some(owner_sid) = self.inflight_req.get(rid).cloned() {
                            if ct != "start" {
                                self.inflight_req.remove(rid);
                            }
                            let target_key = if self.threads.contains_key(&owner_sid) { owner_sid.clone() } else {
                                // 找到 draft_to_session 反向映射
                                self.threads.iter().find(|(_, t)| t.session_id.as_deref() == Some(owner_sid.as_str())).map(|(k, _)| k.clone()).unwrap_or_else(|| owner_sid.clone())
                            };
                            if let Some(t) = self.threads.get_mut(&target_key) {
                                if ct != "start" {
                                    t.running = false;
                                }
                                let _ = t.apply_parsed_wire(&parsed);
                                out.need_snapshot.insert(target_key.clone());
                                out.changed_keys.insert(target_key);
                            }
                        }
                    }
                    if let Some(sid) = sid_opt {
                        if ct == "finish" || ct == "error" {
                            self.running_ids.remove(&sid);
                        }
                    }
                    continue;
                }

                if let Some(sid) = sid_opt {
                    let key_to_use = if self.threads.contains_key(&sid) { Some(sid.clone()) }
                        else if self.active_key.as_deref() == Some(&sid) {
                            self.threads.insert(sid.clone(), ThreadState::empty(sid.clone(), String::new(), self.global_planning.clone()));
                            Some(sid.clone())
                        } else { None };
                    if let Some(k) = key_to_use {
                        if let Some(t) = self.threads.get_mut(&k) {
                            t.apply_parsed_wire(&parsed);
                            out.changed_keys.insert(k);
                        }
                    }
                }
            }

            if parsed.get("type").and_then(Value::as_str) == Some("context_changed") {
                if let Some(sid) = parsed.get("sessionId").and_then(Value::as_str) {
                    if let Some(t) = self.threads.get_mut(sid) {
                        t.apply_parsed_wire(&parsed);
                        out.changed_keys.insert(sid.to_string());
                    }
                }
            }
        }

        out
    }
}

#[derive(Default)]
pub struct DispatchResult {
    pub changed_keys: HashSet<String>,
    pub need_snapshot: HashSet<String>,
}
