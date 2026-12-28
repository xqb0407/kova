//! Kova GPUI 主界面 v3：
//! 布局采用简洁干净的 monocode 式原生骨架，harness 交互与状态 100% 走 harness::store::HarnessStore
//! （与 Kova Electron 桌面版同一套 sidecar 宿主协议：草稿懒物化、thread_snapshot 水位对齐、
//! 队列 queue_*、权限 tool_confirm、提问 question_answer、plan_exit 修改意见、planningState）。

use crate::bridge::{spawn_or_connect, BridgeConfig, BridgeEvent, BridgeHandle, InvokeReceiver};
use crate::harness::store::HarnessStore;
use crate::harness::thread::ThreadState;
use crate::harness::types::*;
use crate::icons;
use crate::input::{self, Input, Submitted};
use crate::markdown_view::render_markdown;
use crate::panel_state::{PanelState, PanelTabKind};
use crate::syntax::{highlight, HighlightRequest};
use crate::terminal::{self, Terminal};
use crate::theme;
use gpui::{
    div, prelude::*, px, rgba, rgb, App, Context, Entity, FocusHandle, Focusable, Hsla,
    KeyDownEvent, ScrollHandle, SharedString, Subscription, Window,
};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

fn home_dir() -> PathBuf {
    PathBuf::from(std::env::var_os("HOME").unwrap_or_else(|| "/tmp".into()))
}

fn find_node_bin() -> String {
    if let Ok(v) = std::env::var("KOVA_NODE_BIN") {
        if !v.is_empty() { return v; }
    }
    for candidate in [
        home_dir().join(".nvm/versions/node/v22.22.0/bin/node"),
        PathBuf::from("/opt/homebrew/bin/node"),
        PathBuf::from("/usr/local/bin/node"),
    ] {
        if candidate.exists() { return candidate.to_string_lossy().to_string(); }
    }
    "node".into()
}

fn find_host_bundle() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("KOVA_HOST_BUNDLE") {
        let pb = PathBuf::from(p);
        if pb.exists() { return Some(pb); }
    }
    if let Ok(exe) = std::env::current_exe() {
        let mut cur = exe.parent().map(PathBuf::from);
        while let Some(dir) = cur {
            let cand = dir.join("apps/native-host/dist/main-native.cjs");
            if cand.exists() { return Some(cand); }
            cur = dir.parent().map(PathBuf::from);
        }
    }
    let default = PathBuf::from("/Users/herther/Desktop/kova-electron-worktrees/gpui-native/apps/native-host/dist/main-native.cjs");
    if default.exists() { return Some(default); }
    None
}

static INSTANCES: std::sync::OnceLock<std::sync::Mutex<Vec<gpui::WeakEntity<KovaApp>>>> = std::sync::OnceLock::new();
pub fn instances_registry() -> &'static std::sync::Mutex<Vec<gpui::WeakEntity<KovaApp>>> {
    INSTANCES.get_or_init(|| std::sync::Mutex::new(Vec::new()))
}

#[derive(Clone, Debug)]
struct ModelOption {
    provider: String,
    model_id: String,
    label: String,
}

/// 标记延迟任务类型（new_session 回调携带草稿上下文，异步完成后下发模式并发送首条 prompt）
struct DeferredDraftSend {
    draft_key: String,
    text: String,
    planning: PlanningSnapshot,
    model: Option<(String, String)>,
}

struct PendingInvoke {
    receiver: InvokeReceiver,
    tag: InvokeTag,
}

enum InvokeTag {
    ListSessions,
    ListRunning,
    ThreadSnapshot(String),
    ListPending(String),
    ContextInfo(String),
    PlanningState(String),
    GlobalModeKv,
    ListModels,
    NewSessionThenPrompt(DeferredDraftSend),
    SendPrompt { session_id: String, req_id: String },
    AbortDone,
    QueueClearForAbort,
    ToolConfirm { approval_id: String },
    QuestionAnswer { question_id: String },
    SetModeFor { target_sid: Option<String> },
    GitStatus,
    GitDiff,
    GitBranch,
    FsDir(String),
    FsRead(String),
    DeleteSession,
    RefreshDone,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum OpenMenu {
    None,
    Permission,
    Model,
    SessionMore,
    Plus,
    Workspace,
    PanelPlus,
}

pub struct KovaApp {
    focus: FocusHandle,
    bridge: Option<BridgeHandle>,
    bridge_boot_rx: Option<std::sync::mpsc::Receiver<anyhow::Result<BridgeHandle>>>,
    booting: bool,
    boot_error: Option<String>,
    store: HarnessStore,
    panel: PanelState,

    // 输入框实体
    composer_input: Entity<Input>,
    search_input: Entity<Input>,
    question_other_input: Entity<Input>, // Question 卡片自定义输入行
    plan_reason_input: Entity<Input>,     // plan_exit 拒绝理由输入行
    search_visible: bool,
    search_query: String,

    // 输入历史（会话内 ↑ 回溯）
    input_history: Vec<String>,
    history_cursor: Option<usize>,

    // 交互表单本地状态
    selected_question_options: HashMap<String, HashSet<usize>>, // key = "<qid>:<index>" 或 questionId
    question_multi_map: HashMap<String, HashSet<usize>>,        // question.id -> 选中的 o-index
    free_text_answers: HashMap<String, String>,

    pending: Vec<PendingInvoke>,
    subscriptions: Vec<Subscription>,
    models: Vec<ModelOption>,
    open_menu: OpenMenu,

    // 面板与显示
    sidebar_collapsed: bool,
    right_panel_open: bool,
    terminal_open: bool,
    terminal_view: Option<Entity<Terminal>>,
    terminal_channel_id: String,
    terminal_id: String,
    expanded_tools: HashSet<String>,
    expanded_turns: HashSet<String>,
    collapsed_groups: HashSet<String>,
    scroll_handle: ScrollHandle,

    // 状态栏与计时
    status_message: String,
    turn_started_at: HashMap<String, Instant>,
    turn_duration_secs: HashMap<String, u64>,
    pending_snapshot_for: HashSet<String>,
    snapshot_throttle: HashMap<String, u64>,
    tick: u64,
    branch_name: String,
    pending_open_session: Option<String>,
}

impl KovaApp {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let composer_input = cx.new(|cx| {
            let mut i = Input::session_composer(cx);
            i.set_placeholder("给 Kova 发送消息…  (@ 引用文件，/ 指令，Shift+Tab 切权限)", cx);
            i.set_min_height(24.);
            i.set_max_height(160.);
            i
        });
        let search_input = cx.new(|cx| Input::search(cx));
        let question_other_input = cx.new(|cx| {
            let mut i = Input::field("自定义回答", "输入其它答案（可选）…", theme::placeholder(), cx);
            i.set_font_size(13.);
            i
        });
        let plan_reason_input = cx.new(|cx| {
            let mut i = Input::field("修改意见", "填写拒绝理由让模型修订计划（留空则直接停止本轮）…", theme::placeholder(), cx);
            i.set_font_size(13.);
            i
        });
        terminal::bind(cx);
        input::bind(cx);

        let mut subs = Vec::new();
        subs.push(cx.subscribe_in(&composer_input, window, |this, input, _: &Submitted, _w, cx| {
            this.submit_composer(input, cx);
        }));

        let mut app = Self {
            focus: cx.focus_handle(),
            bridge: None,
            bridge_boot_rx: None,
            booting: true,
            boot_error: None,
            store: HarnessStore::new(),
            panel: PanelState::new(),
            composer_input,
            search_input,
            question_other_input,
            plan_reason_input,
            search_visible: false,
            search_query: String::new(),
            input_history: Vec::new(),
            history_cursor: None,
            selected_question_options: HashMap::new(),
            question_multi_map: HashMap::new(),
            free_text_answers: HashMap::new(),
            pending: Vec::new(),
            subscriptions: subs,
            models: Vec::new(),
            open_menu: OpenMenu::None,
            sidebar_collapsed: false,
            right_panel_open: false,
            terminal_open: false,
            terminal_view: None,
            terminal_channel_id: String::new(),
            terminal_id: String::new(),
            expanded_tools: HashSet::new(),
            expanded_turns: HashSet::new(),
            collapsed_groups: HashSet::new(),
            scroll_handle: ScrollHandle::new(),
            status_message: "正在连接本地宿主后端…".into(),
            turn_started_at: HashMap::new(),
            turn_duration_secs: HashMap::new(),
            pending_snapshot_for: HashSet::new(),
            snapshot_throttle: HashMap::new(),
            tick: 0,
            branch_name: String::new(),
            pending_open_session: None,
        };

        // 预读全局默认权限档（kv pi.mode，桌面版草稿显示与之一致）
        window.focus(&app.composer_input.read(cx).focus_handle(cx), cx);
        app.start_backend_async();
        app.spawn_pump(cx);
        app
    }

    pub fn shutdown_bridge(&mut self) {
        if let Some(b) = self.bridge.take() {
            b.shutdown();
        }
    }

    // ======================== 后端连接与泵循环 ========================

    fn start_backend_async(&mut self) {
        let (tx, rx) = std::sync::mpsc::channel();
        self.booting = true;
        std::thread::spawn(move || {
            let cfg = BridgeConfig {
                host_bundle: find_host_bundle(),
                data_dir: std::env::var("KOVA_DATA_DIR")
                    .map(PathBuf::from)
                    .unwrap_or_else(|_| home_dir().join("Library/Application Support/com.kova.assistant.dev")),
                credentials_file: std::env::var("KOVA_CREDENTIALS_FILE").ok().map(PathBuf::from),
                connect_port: std::env::var("KOVA_HOST_PORT").ok().and_then(|s| s.parse().ok()),
                token: std::env::var("KOVA_HOST_TOKEN").ok(),
                node_bin: find_node_bin(),
            };
            let _ = tx.send(spawn_or_connect(cfg));
        });
        self.bridge_boot_rx = Some(rx);
    }

    fn spawn_pump(&mut self, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_millis(25)).await;
                if this.update(cx, |this, cx| this.pump_once(cx)).is_err() {
                    break;
                }
            }
        })
        .detach();
    }

    fn pump_once(&mut self, cx: &mut Context<Self>) {
        self.tick += 1;

        // 1. 后端异步启动结果
        if let Some(rx) = &self.bridge_boot_rx {
            match rx.try_recv() {
                Ok(Ok(handle)) => {
                    self.bridge_boot_rx = None;
                    self.bridge = Some(handle);
                    self.booting = false;
                    self.status_message.clear();
                    self.refresh_sessions_and_running();
                    self.request_models();
                    if let Ok(target_sid) = std::env::var("KOVA_OPEN_SESSION_ID") {
                        self.pending_open_session = Some(target_sid);
                    }
                    if let Some(b) = &self.bridge {
                        let rx = b.invoke("kv_get", json!({ "key": "pi.mode" }));
                        self.enqueue(rx, InvokeTag::GlobalModeKv);
                    }
                }
                Ok(Err(e)) => {
                    self.bridge_boot_rx = None;
                    self.booting = false;
                    let msg = format!("{e:#}");
                    self.status_message = format!("连接后端失败：{msg}");
                    self.boot_error = Some(msg);
                }
                Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                    self.bridge_boot_rx = None;
                    self.booting = false;
                }
                Err(std::sync::mpsc::TryRecvError::Empty) => {}
            }
        }

        // 2. 消费 WS 事件（含 pi-chunk-batch / kova-channel）
        let events: Vec<BridgeEvent> = if let Some(b) = &self.bridge {
            b.event_rx.try_iter().take(3000).collect()
        } else {
            Vec::new()
        };
        let mut dirty = false;
        let mut refresh_lists = false;
        let mut need_snapshots: HashSet<String> = HashSet::new();

        for ev in events {
            match ev {
                BridgeEvent::KovaEvent { event, payload } => {
                    if event == "pi-chunk-batch" {
                        if let Some(arr) = payload.as_array() {
                            let lines: Vec<String> = arr.iter().filter_map(|w| w.get("l").and_then(Value::as_str).map(|s| s.to_string())).collect();
                            let active_before_running = self.store.active_thread().map(|t| t.running).unwrap_or(false);
                            let res = self.store.dispatch_wire_lines(&lines);
                            for k in res.changed_keys { let _ = k; dirty = true; }
                            for k in res.need_snapshot { need_snapshots.insert(k); }
                            // 运行开始/结束状态变化：同步列表与计时台账
                            let active_after_running = self.store.active_thread().map(|t| t.running).unwrap_or(false);
                            if active_before_running != active_after_running {
                                refresh_lists = true;
                                let key = self.store.active_key.clone().unwrap_or_default();
                                if active_after_running {
                                    self.turn_started_at.insert(key, Instant::now());
                                } else if let Some(st) = self.turn_started_at.remove(&key) {
                                    self.turn_duration_secs.insert(key, st.elapsed().as_secs().max(1));
                                }
                            }
                            if lines.iter().any(|l| l.contains("sessions_changed")) {
                                refresh_lists = true;
                            }
                        }
                    } else if event == "pi-exit" {
                        self.status_message = "Agent sidecar 已退出，正在自动重启…".into();
                        for t in self.store.threads.values_mut() {
                            t.running = false;
                            t.streaming_active = false;
                        }
                        dirty = true;
                    }
                }
                BridgeEvent::ChannelData { id, data } => {
                    if id == self.terminal_channel_id {
                        if let Some(term) = &self.terminal_view {
                            term.update(cx, |t, cx| {
                                if let Some(arr) = data.as_array() {
                                    if arr.is_empty() {
                                        t.mark_exited(cx);
                                    } else {
                                        let bytes: Vec<u8> = arr.iter().filter_map(|v| v.as_u64().map(|n| n as u8)).collect();
                                        t.feed(&bytes, cx);
                                    }
                                }
                            });
                            dirty = true;
                        }
                    }
                }
                BridgeEvent::UiRequest { ui_req_id, kind, payload } => {
                    self.handle_ui_request(&ui_req_id, &kind, &payload);
                }
                _ => {}
            }
        }

        // 对需要重拉快照的线程发起带节流的快照请求（当前显示的立即拉，后台会话降频）
        for key in need_snapshots {
            let is_active = self.store.active_key.as_deref().map(|ak| self.store.resolve_key(ak).as_deref() == Some(key.as_str())).unwrap_or(false);
            if is_active {
                self.request_snapshot(&key);
            } else {
                let last = self.snapshot_throttle.get(&key).copied().unwrap_or(0);
                if self.tick.saturating_sub(last) > 80 { // ~2s 节流
                    self.snapshot_throttle.insert(key.clone(), self.tick);
                    self.request_snapshot_by_session(&key);
                }
            }
        }

        // 运行中定时兜底轮询队列与列表（对齐桌面版 ensureQueue 轮询），确保切回后台会话不丢队列
        if self.tick % 120 == 0 {
            self.refresh_sessions_and_running();
        }
        if self.tick % 160 == 0 {
            if let Some(t) = self.store.active_thread() {
                if t.is_bound() && (t.running || !t.queue.is_empty() || !t.approvals.is_empty() || !t.questions.is_empty()) {
                    let sid = t.session_id.clone().unwrap();
                    if let Some(b) = &self.bridge {
                        let rx = b.invoke_pi(json!({ "type": "list_pending", "sessionId": sid }));
                        self.enqueue(rx, InvokeTag::ListPending(sid));
                    }
                }
            }
        }

        // 3. 结算 invoke 回调
        let current = std::mem::take(&mut self.pending);
        let mut remaining = Vec::new();
        let mut finished = Vec::new();
        for p in current {
            match p.receiver.try_recv() {
                Ok(res) => finished.push((p.tag, res)),
                Err(std::sync::mpsc::TryRecvError::Empty) => remaining.push(p),
                Err(std::sync::mpsc::TryRecvError::Disconnected) => {}
            }
        }
        self.pending = remaining;
        for (tag, res) in finished {
            self.on_invoke_done(tag, res, cx);
            dirty = true;
        }

        if self.store.active_thread().map(|t| t.running).unwrap_or(false) {
            self.scroll_handle.scroll_to_bottom();
        }
        if refresh_lists {
            self.refresh_sessions_and_running();
        }
        if dirty {
            cx.notify();
        }
    }

    fn enqueue(&mut self, rx: InvokeReceiver, tag: InvokeTag) {
        self.pending.push(PendingInvoke { receiver: rx, tag });
    }

    fn on_invoke_done(&mut self, tag: InvokeTag, res: Result<Value, String>, cx: &mut Context<Self>) {
        match tag {
            InvokeTag::ListSessions => {
                if let Ok(v) = res { self.store.apply_sessions_list(&v); }
                if let Some(psid) = self.pending_open_session.take() {
                    self.store.select_session(&psid);
                    if let Some(b) = &self.bridge { b.invoke("pi_watch_sessions", json!({ "sessions": [psid.clone()] })); }
                    self.request_snapshot(&psid);
                    self.request_pending(&psid);
                }
            }
            InvokeTag::ListRunning => {
                if let Ok(v) = res {
                    let before: HashSet<String> = self.store.running_ids.clone();
                    self.store.apply_running_list(&v);
                    // 把全局 running_ids 写进每个已知 thread 的 running（当本地没有在飞 stream 时）
                    let running_vec: Vec<String> = self.store.running_ids.iter().cloned().collect();
                    for sid in &running_vec {
                        if let Some(t) = self.store.thread_by_session_mut(sid) {
                            if !t.streaming_active {
                                t.running = true;
                            }
                        }
                    }
                    for sid in before.difference(&self.store.running_ids).cloned().collect::<Vec<_>>() {
                        if let Some(t) = self.store.thread_by_session_mut(&sid) {
                            t.running = false;
                            t.streaming_active = false;
                        }
                    }
                }
            }
            InvokeTag::GlobalModeKv => {
                // kv_get 返回 value 为字符串
                if let Ok(Value::String(s)) = res {
                    self.store.apply_global_mode_kv(&s);
                    // 同步到未发送草稿的显示档
                    let global_lv = self.store.global_planning.approval_level.clone();
                    if let Some(d) = self.store.active_thread_mut().filter(|t| !t.is_bound()) {
                        d.planning.approval_level = global_lv;
                    }
                }
            }
            InvokeTag::ThreadSnapshot(sid) => {
                self.pending_snapshot_for.remove(&sid);
                if let Ok(v) = res {
                    let obj = parse_loose(&v);
                    if let Some(snap) = obj.get("snapshot") {
                        if let Some(t) = self.store.thread_by_session_mut(&sid) {
                            t.apply_thread_snapshot(snap, None);
                        }
                    }
                }
            }
            InvokeTag::ListPending(sid) => {
                if let Ok(v) = res {
                    let obj = parse_loose(&v);
                    if let Some(t) = self.store.thread_by_session_mut(&sid) {
                        // 与直播流幂等合并 + 权威替换结合：先把不在 list 中且非在途结算的远端已清项清掉，
                        // 这里直接采用权威整表替换（豁免本地正在点击结算的 id）
                        t.apply_pending_items(&obj, true);
                    }
                }
            }
            InvokeTag::ContextInfo(sid) => {
                if let Ok(v) = res {
                    let obj = parse_loose(&v);
                    if let Some(t) = self.store.thread_by_session_mut(&sid) {
                        t.apply_wire_line(&obj.to_string());
                    }
                }
            }
            InvokeTag::PlanningState(sid) => {
                if let Ok(v) = res {
                    let obj = parse_loose(&v);
                    if let Some(t) = self.store.thread_by_session_mut(&sid) {
                        if let Some(m) = obj.get("mode").and_then(Value::as_str) { t.planning.mode = m.to_string(); }
                        if let Some(al) = obj.get("approvalLevel").and_then(Value::as_str) { t.planning.approval_level = al.to_string(); }
                    }
                }
            }
            InvokeTag::ListModels => {
                if let Ok(v) = res {
                    let obj = parse_loose(&v);
                    if let Some(arr) = obj.get("models").and_then(Value::as_array) {
                        self.models.clear();
                        for m in arr {
                            if m.get("authed").and_then(Value::as_bool) == Some(false) || m.get("enabled").and_then(Value::as_bool) == Some(false) { continue; }
                            let p = m.get("provider").and_then(Value::as_str).unwrap_or("");
                            let id = m.get("id").and_then(Value::as_str).unwrap_or("");
                            if p.is_empty() || id.is_empty() { continue; }
                            let name = m.get("name").and_then(Value::as_str).unwrap_or(id).to_string();
                            self.models.push(ModelOption { provider: p.to_string(), model_id: id.to_string(), label: name });
                        }
                    }
                }
            }
            InvokeTag::NewSessionThenPrompt(defer) => {
                match res {
                    Ok(v) => {
                        let obj = parse_loose(&v);
                        let sid = obj.get("sessionId").and_then(Value::as_str).unwrap_or("").to_string();
                        let real_cwd = obj.get("cwd").and_then(Value::as_str).map(|s| s.to_string());
                        let proj = obj.get("projectId").and_then(Value::as_str).map(|s| s.to_string());
                        if sid.is_empty() {
                            self.status_message = "创建会话返回空 sessionId".into();
                            return;
                        }
                        // 1. 绑定草稿 → 真实 sessionId（保留用户刚输入的乐观消息在 draft 的 optimistic 列表里？草稿里此时还没有乐观条目，直接发 prompt 由 inflight 跟踪）
                        let sid_out = self.store.bind_draft_to_session(&defer.draft_key, &sid, real_cwd.as_deref(), proj.as_deref()).unwrap_or(sid.clone());
                        if let Some(t) = self.store.thread_by_session_mut(&sid_out) {
                            t.planning = defer.planning.clone();
                            t.push_optimistic_user(format!("first-{sid_out}"), defer.text.clone());
                        }
                        // 2. 下发草稿期用户选择的模型与权限/能力模式（保证“草稿期选什么，首轮就跑什么”）
                        if let Some((prov, mid)) = defer.model {
                            if let Some(b) = &self.bridge {
                                b.invoke_pi(json!({ "type": "set_model", "provider": prov, "modelId": mid, "sessionId": sid_out }));
                            }
                        }
                        if let Some(b) = &self.bridge {
                            b.invoke_pi(json!({
                                "type": "set_mode",
                                "mode": defer.planning.mode,
                                "approvalLevel": defer.planning.approval_level,
                                "threadId": sid_out,
                                "sessionId": sid_out,
                            }));
                        }
                        self.send_bound_prompt(&sid_out, defer.text, false);
                        self.refresh_sessions_and_running();
                    }
                    Err(e) => {
                        self.status_message = format!("创建会话失败：{e}");
                        // 失败恢复草稿乐观消息清理
                    }
                }
            }
            InvokeTag::SendPrompt { session_id: _, req_id } => {
                self.store.inflight_req.remove(&req_id);
                if let Err(e) = res {
                    self.status_message = format!("发送失败：{e}");
                    if let Some(t) = self.store.active_thread_mut() {
                        t.running = false;
                        t.optimistic.retain(|(id, _)| id != &req_id);
                    }
                    if let Some(t) = self.store.active_thread_mut() {
                        t.optimistic.retain(|(id, _)| id != &req_id);
                        t.queue.follow_up.retain(|_| true);
                        // 重建列表
                        let copy = t.render_messages();
                        let _ = copy;
                    }
                }
            }
            InvokeTag::AbortDone => {}
            InvokeTag::QueueClearForAbort => {
                // 把排队内容回填输入框（对齐桌面版 cancelRun 行为），并执行中断
                let mut texts: Vec<String> = Vec::new();
                if let Ok(v) = res {
                    let obj = parse_loose(&v);
                    if let Some(items) = obj.get("items").and_then(Value::as_array) {
                        for it in items {
                            if let Some(t) = it.get("text").and_then(Value::as_str) { texts.push(t.to_string()); }
                        }
                    }
                    if texts.is_empty() {
                        if let Some(cl) = obj.get("cleared").and_then(Value::as_array) {
                            for c in cl {
                                if let Some(s) = c.as_str() { texts.push(s.to_string()); }
                            }
                        }
                    }
                }
                if let Some(sid) = self.store.active_session_id() {
                    if let Some(b) = &self.bridge {
                        b.invoke("pi_abort", json!({ "threadId": sid, "sessionId": sid }));
                    }
                    if let Some(t) = self.store.thread_by_session_mut(&sid) {
                        t.queue.follow_up.clear();
                        t.queue.steering.clear();
                    }
                }
                if !texts.is_empty() {
                    let joined = texts.join("\n\n");
                    self.composer_input.update(cx, |inp, cx| inp.set_text(joined, cx));
                }
                self.store.active_thread_mut().map(|t| t.running = false);
                self.store.active_thread_mut().map(|t| t.approvals.clear());
                self.store.active_thread_mut().map(|t| t.questions.clear());
            }
            InvokeTag::ToolConfirm { approval_id } => {
                if let Some(t) = self.store.active_thread_mut() {
                    t.settling_locally.remove(&approval_id);
                }
                if let Err(e) = res {
                    self.status_message = format!("审批操作失败：{e}");
                    if let Some(sid) = self.store.active_session_id() {
                        self.request_pending(&sid);
                    }
                }
            }
            InvokeTag::QuestionAnswer { question_id } => {
                if let Some(t) = self.store.active_thread_mut() {
                    t.settling_locally.remove(&question_id);
                }
                if let Err(e) = res {
                    self.status_message = format!("提交回答失败：{e}");
                    if let Some(sid) = self.store.active_session_id() {
                        self.request_pending(&sid);
                    }
                }
            }
            InvokeTag::SetModeFor { target_sid } => {
                if let Ok(v) = res {
                    let obj = parse_loose(&v);
                    if let Some(sid) = target_sid.or_else(|| self.store.active_session_id()) {
                        if let Some(t) = self.store.thread_by_session_mut(&sid) {
                            if let Some(m) = obj.get("mode").and_then(Value::as_str) { t.planning.mode = m.to_string(); }
                            if let Some(al) = obj.get("approvalLevel").and_then(Value::as_str) { t.planning.approval_level = al.to_string(); }
                        }
                    }
                }
            }
            InvokeTag::GitStatus => {
                if let Ok(v) = res { self.panel.apply_git_status(&v); self.branch_name = self.panel.git_branch.clone(); }
            }
            InvokeTag::GitDiff => {
                if let Ok(v) = res { self.panel.apply_git_diff(&v); }
            }
            InvokeTag::GitBranch => {}
            InvokeTag::FsDir(dir_rel) => {
                if let Ok(v) = res { self.panel.apply_dir_listing(&dir_rel, &v); }
            }
            InvokeTag::FsRead(rel) => {
                if let Ok(v) = res { self.panel.apply_file_content(&rel, &v); }
            }
            InvokeTag::DeleteSession => {
                self.refresh_sessions_and_running();
            }
            InvokeTag::RefreshDone => {}
        }
    }

    fn handle_ui_request(&mut self, ui_req_id: &str, kind: &str, payload: &Value) {
        let response = match kind {
            "dialog_open" => {
                let is_dir = payload.get("properties").and_then(Value::as_array)
                    .map(|arr| arr.iter().any(|v| v.as_str() == Some("openDirectory")))
                    .unwrap_or(false);
                let script = if is_dir { "POSIX path of (choose folder with prompt \"选择工作目录\")" }
                    else { "POSIX path of (choose file with prompt \"选择文件\")" };
                match std::process::Command::new("osascript").args(["-e", script]).output() {
                    Ok(out) if out.status.success() => {
                        let p = String::from_utf8_lossy(&out.stdout).trim().to_string();
                        json!({ "canceled": false, "filePaths": [p] })
                    }
                    _ => json!({ "canceled": true, "filePaths": [] }),
                }
            }
            "dialog_message" => json!({ "response": 0, "checkboxChecked": false }),
            _ => Value::Null,
        };
        if let Some(b) = &self.bridge { b.reply_ui(ui_req_id, response); }
    }
}

impl KovaApp {
    fn refresh_sessions_and_running(&mut self) {
        if let Some(b) = &self.bridge {
            let r1 = b.invoke_pi(json!({ "type": "list_sessions", "limit": 300 }));
            let r2 = b.invoke_pi(json!({ "type": "list_running" }));
            self.enqueue(r1, InvokeTag::ListSessions);
            self.enqueue(r2, InvokeTag::ListRunning);
        }
    }

    fn request_models(&mut self) {
        if let Some(b) = &self.bridge {
            let r = b.invoke_pi(json!({ "type": "list_models" }));
            self.enqueue(r, InvokeTag::ListModels);
        }
    }

    fn request_snapshot(&mut self, key: &str) {
        // key 可能是 draft key，绑定后统一用 sessionId
        let sid = self.store.resolve_key(key)
            .and_then(|k| self.store.threads.get(&k).and_then(|t| t.session_id.clone()))
            .or_else(|| if !is_local_draft(key) { Some(key.to_string()) } else { None });
        if let Some(sid) = sid {
            self.request_snapshot_by_session(&sid);
        }
    }

    fn request_snapshot_by_session(&mut self, sid: &str) {
        if self.pending_snapshot_for.contains(sid) { return; }
        if let Some(b) = &self.bridge {
            self.pending_snapshot_for.insert(sid.to_string());
            let rx = b.invoke_pi(json!({ "type": "thread_snapshot", "sessionId": sid }));
            self.enqueue(rx, InvokeTag::ThreadSnapshot(sid.to_string()));
        }
    }

    fn request_pending(&mut self, sid: &str) {
        if let Some(b) = &self.bridge {
            let rx = b.invoke_pi(json!({ "type": "list_pending", "sessionId": sid }));
            self.enqueue(rx, InvokeTag::ListPending(sid.to_string()));
        }
    }

    fn select_session(&mut self, session_id: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.store.select_session(session_id);
        self.open_menu = OpenMenu::None;
        self.panel.session_menu_target = None;
        self.panel.reset_root(self.store.active_thread().map(|t| t.cwd.clone()).unwrap_or_default());
        self.branch_name.clear();

        // 关键：watchSessions 上报当前观看会话（后端据此按窗口裁剪 pi-chunk-batch）
        if let Some(b) = &self.bridge {
            b.invoke("pi_watch_sessions", json!({ "sessions": [session_id] }));
            // 选择即标已读（对齐桌面版行为）
            b.invoke_pi(json!({ "type": "mark_session_read", "sessionId": session_id }));
        }
        self.request_snapshot(session_id);
        self.request_pending(session_id);
        if let Some(b) = &self.bridge {
            let crx = b.invoke_pi(json!({ "type": "context_info", "sessionId": session_id }));
            let prx = b.invoke_pi(json!({ "type": "get_planning_state", "threadId": session_id, "sessionId": session_id }));
            self.enqueue(crx, InvokeTag::ContextInfo(session_id.to_string()));
            self.enqueue(prx, InvokeTag::PlanningState(session_id.to_string()));
        }
        self.refresh_git_data();
        self.scroll_handle.scroll_to_bottom();
        window.focus(&self.composer_input.read(cx).focus_handle(cx), cx);
        cx.notify();
    }

    fn enter_new_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.store.enter_draft();
        self.open_menu = OpenMenu::None;
        self.panel.session_menu_target = None;
        self.composer_input.update(cx, |inp, cx| inp.set_text(String::new(), cx));
        if let Some(b) = &self.bridge {
            b.invoke("pi_watch_sessions", json!({ "sessions": [] }));
        }
        window.focus(&self.composer_input.read(cx).focus_handle(cx), cx);
        cx.notify();
    }

    fn submit_composer(&mut self, input: &Entity<Input>, cx: &mut Context<Self>) {
        if let Some(text) = input.update(cx, |inp, cx| inp.take(cx)) {
            if !text.trim().is_empty() {
                self.send_text(text, cx);
            }
        }
    }

    fn send_text(&mut self, text: String, cx: &mut Context<Self>) {
        if self.bridge.is_none() {
            self.status_message = "本地宿主未连接，请稍候…".into();
            cx.notify();
            return;
        }
        self.input_history.push(text.clone());
        self.history_cursor = None;

        let active_key = self.store.active_key.clone().unwrap_or_default();
        let Some((is_bound, sid, planning, mode_for_next)) = self.store.active_thread().map(|t| {
            (t.is_bound(), t.session_id.clone().unwrap_or_default(), t.planning.clone(), t.planning.clone())
        }) else {
            return;
        };
        let _ = mode_for_next;

        if !is_bound {
            // 草稿懒物化：先发 new_session 拿真实 sessionId，再下发模式并发 prompt
            let cwd = self.store.global_cwd.clone();
            let cwd = if cwd.is_empty() {
                self.store.active_thread().map(|t| t.cwd.clone()).filter(|s| !s.is_empty()).unwrap_or_else(|| home_dir().to_string_lossy().to_string())
            } else { cwd };
            let chosen_model: Option<(String, String)> = {
                let draft_model_label = self.store.active_thread().and_then(|t| t.model_label.clone());
                if let Some(ml) = draft_model_label {
                    ml.split_once('/').map(|(p, id)| (p.to_string(), id.to_string()))
                } else { None }
            };
            let defer = DeferredDraftSend {
                draft_key: active_key.clone(),
                text: text.clone(),
                planning,
                model: chosen_model,
            };
            self.store.begin_materialize_draft(&active_key, &format!("mat-{}", new_uuid()), &text);
            if let Some(b) = &self.bridge {
                let mut payload = json!({ "type": "new_session", "threadId": format!("pi-{}", new_uuid()), "cwd": cwd });
                if let Some((p, m)) = &defer.model {
                    payload["model"] = json!({ "provider": p, "modelId": m });
                }
                let rx = b.invoke_pi(payload);
                self.enqueue(rx, InvokeTag::NewSessionThenPrompt(defer));
            }
            cx.notify();
            return;
        }

        // 已绑定会话：直接发 pi_prompt（运行中发时 steer=false → sidecar 自动进入 followUp 排队，触发 queue_update 推送）
        self.send_bound_prompt(&sid, text, false);
        cx.notify();
    }

    fn send_bound_prompt(&mut self, sid: &str, text: String, steer: bool) {
        let cwd = self.store.thread_by_session(sid).map(|t| t.cwd.clone()).filter(|s| !s.is_empty())
            .unwrap_or_else(|| self.store.global_cwd.clone());
        let req_id = format!("pi-{}", new_uuid());
        self.store.inflight_req.insert(req_id.clone(), sid.to_string());
        if let Some(t) = self.store.thread_by_session_mut(sid) {
            t.push_optimistic_user(req_id.clone(), text.clone());
            t.running = true;
            t.stop_reason = None;
            t.last_error = None;
            self.turn_started_at.insert(sid.to_string(), Instant::now());
        }
        if let Some(b) = &self.bridge {
            let rx = b.invoke("pi_prompt", json!({
                "requestId": req_id,
                "text": text,
                "threadId": sid,
                "sessionId": sid,
                "cwd": cwd,
                "steer": steer,
            }));
            self.enqueue(rx, InvokeTag::SendPrompt { session_id: sid.to_string(), req_id });
        }
    }

    /// 停止当前轮（对齐桌面版 cancelRun：queue_clear 把排队消息原样退回输入框 + pi_abort 停止在跑轮次）
    fn stop_current_run(&mut self, cx: &mut Context<Self>) {
        let Some(sid) = self.store.active_session_id() else { return };
        // 清掉在飞 inflight 标记让后续 finish 不重复结算
        self.store.inflight_req.retain(|_, s| s != &sid);
        if let Some(b) = &self.bridge {
            if let Some(t) = self.store.thread_by_session(&sid) {
                if !t.queue.is_empty() {
                    let rx = b.invoke_pi(json!({ "type": "queue_clear", "threadId": sid, "sessionId": sid }));
                    self.enqueue(rx, InvokeTag::QueueClearForAbort);
                    cx.notify();
                    return;
                }
            }
            b.invoke("pi_abort", json!({ "threadId": sid, "sessionId": sid }));
        }
        if let Some(t) = self.store.thread_by_session_mut(&sid) {
            t.running = false;
            t.stop_reason = Some("aborted".into());
            t.approvals.clear();
            t.questions.clear();
        }
        if let Some(st) = self.turn_started_at.remove(&sid) {
            self.turn_duration_secs.insert(sid, st.elapsed().as_secs().max(1));
        }
        cx.notify();
    }

    // ==================== 权限档与能力模式（两个正交维度，严格对齐 setSessionMode） ====================

    fn cycle_permission(&mut self, forward: bool, cx: &mut Context<Self>) {
        let cur_level = self.store.active_thread().map(|t| t.planning.approval_level.clone()).unwrap_or_else(|| "ask".into());
        // 桌面版 PERMISSION_OPTIONS 顺序（ask → workspace-write → review → auto 循环）
        let levels = &VISIBLE_APPROVAL_LEVELS;
        let pos = levels.iter().position(|l| *l == cur_level).unwrap_or(0);
        let next = if forward { (pos + 1) % levels.len() } else { (pos + levels.len() - 1) % levels.len() };
        self.apply_permission(levels[next], cx);
    }

    fn apply_permission(&mut self, level: &str, cx: &mut Context<Self>) {
        let target_sid = self.store.active_session_id();
        let mode = self.store.active_thread().map(|t| t.planning.mode.clone()).unwrap_or_else(|| "agent".into());
        // 更新当前显示
        if let Some(t) = self.store.active_thread_mut() {
            t.planning.approval_level = level.to_string();
        }
        // 未绑定草稿：同时记进 draft_pending_mode 与 global 临时草稿显示（不污染其它已绑定会话的全局显示）
        if target_sid.is_none() {
            if let Some(ak) = self.store.active_key.clone() {
                self.store.draft_pending_mode.insert(ak, PlanningSnapshot {
                    mode: mode.clone(),
                    approval_level: level.to_string(),
                    planning: if mode == "plan" { "planning".into() } else { "inactive".into() },
                });
            }
            self.open_menu = OpenMenu::None;
            cx.notify();
            return;
        }
        // 已绑定会话：发 set_mode（带上 mode 与 approvalLevel，走 modes.ts 权威快照）
        if let Some(b) = &self.bridge {
            let sid = target_sid.unwrap();
            let rx = b.invoke_pi(json!({
                "type": "set_mode",
                "mode": mode,
                "approvalLevel": level,
                "threadId": sid,
                "sessionId": sid,
            }));
            self.enqueue(rx, InvokeTag::SetModeFor { target_sid: Some(sid) });
        }
        self.open_menu = OpenMenu::None;
        cx.notify();
    }

    fn apply_capability_mode(&mut self, mode: &str, cx: &mut Context<Self>) {
        let target_sid = self.store.active_session_id();
        let level = self.store.active_thread().map(|t| t.planning.approval_level.clone()).unwrap_or_else(|| "ask".into());
        if let Some(t) = self.store.active_thread_mut() {
            t.planning.mode = mode.to_string();
            t.planning.planning = if mode == "plan" { "planning".into() } else { "inactive".into() };
        }
        if target_sid.is_none() {
            if let Some(ak) = self.store.active_key.clone() {
                self.store.draft_pending_mode.insert(ak, PlanningSnapshot {
                    mode: mode.to_string(),
                    approval_level: level,
                    planning: if mode == "plan" { "planning".into() } else { "inactive".into() },
                });
            }
            self.open_menu = OpenMenu::None;
            cx.notify();
            return;
        }
        if let Some(b) = &self.bridge {
            let sid = target_sid.unwrap();
            let rx = b.invoke_pi(json!({
                "type": "set_mode",
                "mode": mode,
                "approvalLevel": level,
                "threadId": sid,
                "sessionId": sid,
            }));
            self.enqueue(rx, InvokeTag::SetModeFor { target_sid: Some(sid) });
        }
        self.open_menu = OpenMenu::None;
        cx.notify();
    }

    fn choose_model(&mut self, model: &ModelOption, cx: &mut Context<Self>) {
        let label = format!("{}/{}", model.provider, model.model_id);
        let target_sid = self.store.active_session_id();
        if let Some(t) = self.store.active_thread_mut() {
            t.model_label = Some(label.clone());
        }
        if let Some(b) = &self.bridge {
            let mut payload = json!({ "type": "set_model", "provider": model.provider, "modelId": model.model_id });
            if let Some(sid) = &target_sid {
                payload["sessionId"] = json!(sid);
            }
            b.invoke_pi(payload);
        }
        self.open_menu = OpenMenu::None;
        cx.notify();
    }

    // ==================== 队列操作（queue_* 协议，由 sidecar queue_update 回流状态） ====================

    fn queue_cancel(&mut self, req_id: &str, cx: &mut Context<Self>) {
        if let Some(b) = &self.bridge {
            b.invoke_pi(json!({ "type": "queue_cancel", "requestId": req_id }));
        }
        if let Some(t) = self.store.active_thread_mut() {
            t.optimistic.retain(|(id, _)| id != req_id);
            t.queue.follow_up.retain(|q| q.id != req_id);
            t.queue.steering.retain(|q| q.id != req_id);
        }
        cx.notify();
    }

    fn queue_promote(&mut self, req_id: &str, cx: &mut Context<Self>) {
        if let Some(b) = &self.bridge {
            b.invoke_pi(json!({ "type": "queue_promote", "requestId": req_id }));
        }
        cx.notify();
    }

    fn queue_steer_now(&mut self, req_id: &str, cx: &mut Context<Self>) {
        if let Some(b) = &self.bridge {
            b.invoke_pi(json!({ "type": "queue_steer", "requestId": req_id }));
        }
        if let Some(t) = self.store.active_thread_mut() {
            t.optimistic.retain(|(id, _)| id != req_id);
            t.queue.follow_up.retain(|q| q.id != req_id);
        }
        cx.notify();
    }

    fn toggle_queue_pause(&mut self, cx: &mut Context<Self>) {
        let Some(sid) = self.store.active_session_id() else { return };
        let paused = self.store.thread_by_session(&sid).map(|t| t.queue.paused).unwrap_or(false);
        if let Some(b) = &self.bridge {
            b.invoke_pi(json!({
                "type": if paused { "queue_resume" } else { "queue_pause" },
                "threadId": sid,
                "sessionId": sid,
            }));
        }
        if let Some(t) = self.store.thread_by_session_mut(&sid) {
            t.queue.paused = !paused;
        }
        cx.notify();
    }

    // ==================== 审批 / plan_exit / Question 结算 ====================

    fn resolve_tool_approval(&mut self, approval_id: &str, approved: bool, remember: bool, reason: Option<String>, cx: &mut Context<Self>) {
        let Some(sid) = self.store.active_session_id() else { return };
        // 本地立即结算（settling_locally 豁免 list_pending 快照复活）
        if let Some(t) = self.store.thread_by_session_mut(&sid) {
            t.settling_locally.insert(approval_id.to_string());
            t.approvals.retain(|a| a.approval_id != approval_id);
        }
        let mut payload = json!({
            "type": "tool_confirm",
            "threadId": sid,
            "sessionId": sid,
            "approvalId": approval_id,
            "approved": approved,
            "remember": remember,
        });
        if let Some(r) = reason.filter(|s| !s.trim().is_empty()) {
            payload["reason"] = json!(r.trim());
        }
        if let Some(b) = &self.bridge {
            let rx = b.invoke_pi(payload);
            self.enqueue(rx, InvokeTag::ToolConfirm { approval_id: approval_id.to_string() });
        }
        cx.notify();
    }

    fn submit_question_answer(&mut self, question_item_id: &str, cancelled: bool, cx: &mut Context<Self>) {
        let Some(sid) = self.store.active_session_id() else { return };
        let mut answers = Vec::new();
        if !cancelled {
            if let Some(t) = self.store.thread_by_session(&sid) {
                if let Some(qitem) = t.questions.iter().find(|q| q.question_id == question_item_id) {
                    for q in &qitem.questions {
                        let mut selected: Vec<String> = Vec::new();
                        if !q.free_text {
                            if let Some(set) = self.question_multi_map.get(&q.id) {
                                for idx in set {
                                    if *idx < q.options.len() {
                                        selected.push(format!("o-{idx}"));
                                    }
                                }
                            }
                            // 第一个未选择时如果用户点了提交，提示需选择
                        }
                        let mut item = json!({
                            "questionId": q.id,
                            "selectedIds": selected,
                        });
                        if let Some(other) = self.free_text_answers.get(&q.id).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
                            item["otherText"] = json!(other);
                        }
                        answers.push(item);
                    }
                }
            }
        }

        if let Some(t) = self.store.thread_by_session_mut(&sid) {
            t.settling_locally.insert(question_item_id.to_string());
            t.questions.retain(|q| q.question_id != question_item_id);
        }
        // 清理表单缓存
        self.question_multi_map.clear();
        self.composer_input.update(cx, |inp, cx| {
            let _ = inp; let _ = cx;
        });
        self.question_other_input.update(cx, |inp, cx| inp.set_text(String::new(), cx));

        let payload = json!({
            "type": "question_answer",
            "threadId": sid,
            "sessionId": sid,
            "questionId": question_item_id,
            "answers": answers,
            "cancelled": cancelled,
        });
        if let Some(b) = &self.bridge {
            let rx = b.invoke_pi(payload);
            self.enqueue(rx, InvokeTag::QuestionAnswer { question_id: question_item_id.to_string() });
        }
        cx.notify();
    }

    // ==================== 键盘快捷键（Shift+Tab 切权限、↑ 输入历史） ====================

    fn on_key_down(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let ks = &event.keystroke;
        // Shift+Tab 循环权限档（对齐桌面版 mode-picker 的快捷键语义）
        if ks.key == "tab" && ks.modifiers.shift && !ks.modifiers.platform && !ks.modifiers.control {
            // 只在焦点在输入区或普通会话界面时触发
            self.cycle_permission(true, cx);
            cx.stop_propagation();
            return;
        }
        // Esc 关闭弹层；若有审批/提问卡，不 abort 轮次（桌面版 Esc 取消 Question 卡而非中断轮）
        if ks.key == "escape" {
            if self.open_menu != OpenMenu::None || self.panel.session_menu_target.is_some() {
                self.open_menu = OpenMenu::None;
                self.panel.session_menu_target = None;
                cx.notify();
                cx.stop_propagation();
                return;
            }
        }
        // Ctrl+O / Cmd+N 快速新建草稿
        if (ks.modifiers.platform && ks.key == "n") || (ks.key == "n" && ks.modifiers.control) {
            self.enter_new_draft(window, cx);
            cx.stop_propagation();
            return;
        }
        // ↑ 在空输入框或光标在首行时回溯历史 prompt
        if ks.key == "up" && !ks.modifiers.platform && !ks.modifiers.control {
            let text = self.composer_input.read(cx).text();
            if text.trim().is_empty() && !self.input_history.is_empty() {
                let next_idx = match self.history_cursor {
                    Some(i) if i > 0 => i - 1,
                    _ => self.input_history.len() - 1,
                };
                self.history_cursor = Some(next_idx);
                let h = self.input_history[next_idx].clone();
                self.composer_input.update(cx, |inp, cx| inp.set_text(h, cx));
                cx.stop_propagation();
                return;
            }
        }
    }
}

impl KovaApp {
    fn refresh_git_data(&mut self) {
        let cwd = self.store.active_thread().map(|t| t.cwd.clone()).filter(|s| !s.is_empty()).unwrap_or_else(|| self.store.global_cwd.clone());
        if cwd.is_empty() { return; }
        self.panel.reset_root(cwd.clone());
        if let Some(b) = &self.bridge {
            let r1 = b.invoke("git_status", json!({ "cwd": cwd }));
            let r2 = b.invoke("git_diff", json!({ "cwd": cwd }));
            let r3 = b.invoke("fs_list_dir", json!({ "cwd": cwd, "dir": "" }));
            self.enqueue(r1, InvokeTag::GitStatus);
            self.enqueue(r2, InvokeTag::GitDiff);
            self.enqueue(r3, InvokeTag::FsDir("".into()));
        }
    }

    fn request_dir(&mut self, rel: &str, cx: &mut Context<Self>) {
        let cwd = self.store.active_thread().map(|t| t.cwd.clone()).unwrap_or_default();
        if cwd.is_empty() { return; }
        self.panel.root_cwd = cwd.clone();
        if self.panel.loading_dirs.contains(rel) { return; }
        self.panel.loading_dirs.insert(rel.to_string());
        if let Some(b) = &self.bridge {
            let rx = b.invoke("fs_list_dir", json!({ "cwd": cwd, "dir": rel }));
            self.enqueue(rx, InvokeTag::FsDir(rel.to_string()));
        }
        cx.notify();
    }

    fn open_file(&mut self, rel: &str, cx: &mut Context<Self>) {
        let cwd = self.store.active_thread().map(|t| t.cwd.clone()).unwrap_or_default();
        self.panel.selected_file = Some(rel.to_string());
        self.panel.open_tab(PanelTabKind::Preview);
        self.panel.preview = Some(crate::panel_state::FilePreview {
            rel_path: rel.to_string(), content: String::new(), binary: false, truncated: false, loading: true,
        });
        if let Some(b) = &self.bridge {
            let rx = b.invoke("fs_read_file", json!({ "cwd": cwd, "path": rel }));
            self.enqueue(rx, InvokeTag::FsRead(rel.to_string()));
        }
        cx.notify();
    }

    // ======================== 侧栏渲染（简洁 monocode 风） ========================

    fn render_sidebar(&mut self, cx: &mut Context<Self>) -> gpui::AnyElement {
        if self.sidebar_collapsed {
            return div().w(px(0.)).h_full().into_any_element();
        }

        // 顶部 52px 对齐 mac 红绿灯（红绿灯占左侧 ~70px）
        let top_bar = div()
            .w_full()
            .h(px(52.))
            .pl(px(78.))
            .pr(px(10.))
            .flex()
            .items_center()
            .justify_between()
            .child(
                div()
                    .text_size(px(13.))
                    .font_weight(gpui::FontWeight::SEMIBOLD)
                    .text_color(theme::foreground())
                    .child("Kova"),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(2.))
                    .child(icon_btn("sb-collapse", icons::PanelLeft(), cx, |this, _, cx| {
                        this.sidebar_collapsed = true;
                        cx.notify();
                    }))
                    .child(icon_btn("sb-new", icons::SquarePen(), cx, |this, window, cx| {
                        this.enter_new_draft(window, cx);
                    })),
            );

        // 搜索条
        let search_row = div()
            .w_full()
            .px(px(10.))
            .pb(px(8.))
            .child(
                div()
                    .w_full()
                    .h(px(30.))
                    .px(px(9.))
                    .rounded(px(7.))
                    .bg(theme::muted())
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .child(icons::with_color(icons::Search(), theme::muted_foreground(), 12.))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .child(self.search_input.clone()),
                    ),
            );

        // 会话列表：置顶、项目（按 cwd）、无项目任务
        let q = self.search_input.read(cx).text().to_lowercase();
        let mut pinned = Vec::new();
        let mut projects: Vec<(String, Vec<crate::harness::store::SessionSummaryItem>)> = Vec::new();
        let mut proj_idx: HashMap<String, usize> = HashMap::new();
        let mut others = Vec::new();

        for s in &self.store.sessions {
            if s.archived { continue; }
            let title = s.display_title();
            if !q.is_empty() && !title.to_lowercase().contains(&q) { continue; }
            if self.panel.is_pinned(&s.session_id) {
                pinned.push(s.clone());
            } else if s.cwd.is_empty() {
                others.push(s.clone());
            } else {
                let dir_key = s.cwd.clone();
                let idx = match proj_idx.get(&dir_key) {
                    Some(i) => *i,
                    None => {
                        projects.push((dir_key.clone(), Vec::new()));
                        let i = projects.len() - 1;
                        proj_idx.insert(dir_key, i);
                        i
                    }
                };
                projects[idx].1.push(s.clone());
            }
        }

        let mut list = div()
            .id("v3-session-scroll")
            .flex_1()
            .min_h_0()
            .w_full()
            .overflow_y_scroll()
            .px(px(8.))
            .pb(px(8.))
            .flex()
            .flex_col()
            .gap(px(1.));

        if !pinned.is_empty() {
            list = list.child(group_label("置顶", cx, "__pin__"));
            let open = !self.collapsed_groups.contains("__pin__");
            if open {
                for s in &pinned { list = list.child(self.session_row_item(s, cx)); }
            }
        }

        for (dir, items) in &projects {
            let name = dir.rsplit('/').next().unwrap_or(dir).to_string();
            let gkey = format!("d:{dir}");
            let open = !self.collapsed_groups.contains(&gkey);
            list = list.child(proj_group_header(&name, items.len(), open, &gkey, cx));
            if open {
                for s in items {
                    list = list.child(self.session_row_item(s, cx));
                }
            }
        }

        if !others.is_empty() {
            let open = !self.collapsed_groups.contains("__other__");
            list = list.child(group_label(&format!("其他会话 ({})", others.len()), cx, "__other__"));
            if open {
                for s in &others { list = list.child(self.session_row_item(s, cx)); }
            }
        }

        // 底部：设置占位 + 刷新状态条
        let footer = div()
            .w_full()
            .px(px(10.))
            .py(px(8.))
            .border_t_1()
            .border_color(theme::border_soft())
            .flex()
            .items_center()
            .justify_between()
            .text_size(px(11.))
            .text_color(theme::muted_foreground())
            .child(if self.booting { "连接宿主中…" } else { "已连接本地宿主" })
            .child(format!("{}", self.store.sessions.iter().filter(|s| !s.archived).count()));

        div()
            .w(px(264.))
            .h_full()
            .flex_shrink_0()
            .bg(theme::sidebar_fill())
            .border_r_1()
            .border_color(theme::border_soft())
            .flex()
            .flex_col()
            .child(top_bar)
            .child(search_row)
            .child(list)
            .child(footer)
            .into_any_element()
    }

    fn session_row_item(&self, s: &crate::harness::store::SessionSummaryItem, cx: &mut Context<Self>) -> gpui::AnyElement {
        let sid = s.session_id.clone();
        let is_active = self.store.active_key.as_deref().map(|ak| self.store.resolve_key(ak).as_deref() == Some(sid.as_str())).unwrap_or(false);
        let running = self.store.running_ids.contains(&sid) || self.store.thread_by_session(&sid).map(|t| t.running).unwrap_or(false);
        let has_pending = self.store.thread_by_session(&sid).map(|t| !t.approvals.is_empty() || !t.questions.is_empty()).unwrap_or(false);
        let menu_open = self.panel.session_menu_target.as_deref() == Some(sid.as_str());

        let dot_color = if has_pending || s.unread {
            Some(theme::primary())
        } else if running {
            Some(rgba(0x22c55eff).into())
        } else { None };

        let mut row = div()
            .id(SharedString::from(format!("sr-{}", sid)))
            .relative()
            .w_full()
            .h(px(30.))
            .pl(px(10.))
            .pr(px(4.))
            .rounded(px(6.))
            .cursor_pointer()
            .flex()
            .items_center()
            .gap(px(6.))
            .when(is_active, |d| d.bg(theme::hover_bg()))
            .when(!is_active, |d| d.hover(|h| h.bg(theme::hover_bg())));

        if let Some(dc) = dot_color {
            row = row.child(div().w(px(6.)).h(px(6.)).rounded_full().flex_shrink_0().bg(dc));
        }

        row = row.child(
            div()
                .flex_1()
                .min_w_0()
                .overflow_hidden()
                .whitespace_nowrap()
                .text_ellipsis()
                .text_size(px(13.))
                .text_color(theme::foreground())
                .child(s.display_title()),
        );

        let sid_m = sid.clone();
        row = row.child(
            div()
                .id(SharedString::from(format!("sr-m-{}", sid)))
                .w(px(20.))
                .h(px(22.))
                .flex_shrink_0()
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(4.))
                .text_color(theme::muted_foreground())
                .hover(|h| h.bg(theme::border_soft()))
                .child("⋯")
                .on_click(cx.listener(move |this, _, _, cx| {
                    if this.panel.session_menu_target.as_deref() == Some(&sid_m) {
                        this.panel.session_menu_target = None;
                    } else {
                        this.panel.session_menu_target = Some(sid_m.clone());
                    }
                    cx.stop_propagation();
                    cx.notify();
                })),
        );

        let sid_click = sid.clone();
        row = row.on_click(cx.listener(move |this, _, window, cx| {
            this.select_session(&sid_click, window, cx);
        }));

        if !menu_open {
            return row.into_any_element();
        }

        let sid_a = sid.clone();
        let sid_b = sid.clone();
        let sid_c = sid.clone();
        let sid_d = sid.clone();
        let menu = div()
            .absolute()
            .top(px(28.))
            .right(px(4.))
            .w(px(150.))
            .rounded(px(10.))
            .border_1()
            .border_color(theme::border())
            .bg(theme::floating_fill())
            .shadow(theme::shadow())
            .p(px(4.))
            .flex()
            .flex_col()
            .gap(px(1.))
            .child(menu_item("置顶 / 取消置顶", cx, move |this, cx| {
                this.panel.toggle_pin_session(&sid_a);
                this.panel.session_menu_target = None;
                cx.notify();
            }))
            .child(menu_item("标记未读", cx, move |this, cx| {
                if let Some(b) = &this.bridge { b.invoke_pi(json!({ "type": "mark_session_unread", "sessionId": sid_b })); }
                this.panel.session_menu_target = None;
                this.refresh_sessions_and_running();
                cx.notify();
            }))
            .child(menu_item("归档会话", cx, move |this, cx| {
                if let Some(b) = &this.bridge { b.invoke_pi(json!({ "type": "archive_session", "sessionId": sid_c, "archived": true })); }
                if this.store.active_key.as_deref() == Some(&sid_c) { this.store.enter_draft(); }
                this.panel.session_menu_target = None;
                this.refresh_sessions_and_running();
                cx.notify();
            }))
            .child(menu_item("删除会话", cx, move |this, cx| {
                if let Some(b) = &this.bridge { b.invoke_pi(json!({ "type": "delete_session", "sessionId": sid_d })); }
                if this.store.active_key.as_deref() == Some(&sid_d) { this.store.enter_draft(); }
                this.panel.session_menu_target = None;
                this.refresh_sessions_and_running();
                cx.notify();
            }));

        div()
            .relative()
            .w_full()
            .child(row)
            .child(menu)
            .into_any_element()
    }

    // ======================== 顶栏（标题 + 工作目录 + 右侧动作） ========================

    fn render_header(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let active = self.store.active_thread();
        let title = active.map(|t| {
            if !t.title.is_empty() { t.title.clone() }
            else if t.is_bound() { "未命名会话".into() }
            else { "新对话".into() }
        }).unwrap_or_else(|| "新对话".into());
        let cwd = active.map(|t| t.cwd.clone()).unwrap_or_default();

        let mut left = div().flex().items_center().gap(px(8.)).min_w_0().flex_1();
        if self.sidebar_collapsed {
            left = left.child(icon_btn("exp-sb", icons::PanelLeft(), cx, |this, _, cx| {
                this.sidebar_collapsed = false;
                cx.notify();
            }));
        }
        left = left.child(
            div()
                .text_size(px(14.))
                .font_weight(gpui::FontWeight::MEDIUM)
                .text_color(theme::foreground())
                .overflow_hidden()
                .whitespace_nowrap()
                .text_ellipsis()
                .child(title),
        );
        if !cwd.is_empty() {
            left = left.child(
                div()
                    .h(px(22.))
                    .px(px(8.))
                    .rounded_full()
                    .bg(theme::muted())
                    .flex()
                    .items_center()
                    .gap(px(4.))
                    .child(icons::with_color(icons::FolderClosed(), theme::muted_foreground(), 11.))
                    .child(div().text_size(px(11.)).text_color(theme::muted_foreground()).child(cwd.rsplit('/').next().unwrap_or(&cwd).to_string())),
            );
        }
        if !self.branch_name.is_empty() {
            left = left.child(
                div()
                    .h(px(22.))
                    .px(px(8.))
                    .rounded_full()
                    .bg(theme::muted())
                    .flex()
                    .items_center()
                    .gap(px(4.))
                    .child(icons::with_color(icons::GitBranch(), theme::muted_foreground(), 11.))
                    .child(div().text_size(px(11.)).text_color(theme::muted_foreground()).child(self.branch_name.clone())),
            );
        }

        let right = div()
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(px(4.))
            .child(icon_btn("hdr-term", icons::SquareTerminal(), cx, |this, window, cx| {
                this.toggle_terminal(window, cx);
            }))
            .child(icon_btn("hdr-panel", icons::PanelRight(), cx, |this, _, cx| {
                this.right_panel_open = !this.right_panel_open;
                if this.right_panel_open { this.refresh_git_data(); }
                cx.notify();
            }));

        div()
            .w_full()
            .h(px(48.))
            .px(px(14.))
            .border_b_1()
            .border_color(theme::border_soft())
            .flex()
            .items_center()
            .justify_between()
            .child(left)
            .child(right)
            .into_any_element()
    }

    // ======================== 消息流渲染（基于 HarnessMessage 的真实结构） ========================

    fn render_transcript(&self, messages: &[HarnessMessage], thread_running: bool, cx: &mut Context<Self>) -> gpui::AnyElement {
        let mut col = div().w_full().max_w(px(860.)).px(px(16.)).flex().flex_col().gap(px(10.));

        // 按 Turn（user 分隔）聚合过程：同一个 Turn 内的 Tool/Reasoning 行收进一个折叠区（默认运行中展开、结束后收起）
        let mut turns: Vec<(Option<&HarnessMessage>, Vec<&HarnessMessage>)> = Vec::new();
        for m in messages {
            if m.role == "user" || turns.is_empty() {
                turns.push((if m.role == "user" { Some(m) } else { None }, if m.role == "user" { Vec::new() } else { vec![m] }));
            } else {
                turns.last_mut().unwrap().1.push(m);
            }
        }

        for (ti, (user_msg, asst_msgs)) in turns.iter().enumerate() {
            if let Some(u) = user_msg {
                col = col.child(user_bubble(&u.plain_text()));
            }
            if asst_msgs.is_empty() { continue; }

            // 收集整轮 blocks：最后一次工具/思考之后的 text 是正文，其余是过程
            let mut flat: Vec<(&ContentBlock, bool)> = Vec::new();
            // 元组 (block 引用, 是否属于过程)
            let mut last_action_idx: Option<usize> = None;
            let mut raw_seq: Vec<&ContentBlock> = Vec::new();
            for m in asst_msgs {
                for b in &m.blocks {
                    if matches!(b, ContentBlock::Tool { .. } | ContentBlock::Reasoning { .. }) {
                        last_action_idx = Some(raw_seq.len());
                    }
                    raw_seq.push(b);
                }
            }

            let is_last_turn = ti == turns.len() - 1;
            let running_this_turn = thread_running && is_last_turn;
            let tkey = format!("turn-{}", user_msg.map(|u| u.id.as_str()).unwrap_or("head"));
            let expanded = self.expanded_turns.contains(&tkey) || running_this_turn;
            let is_process = |idx: usize| -> bool {
                if let Some(last_a) = last_action_idx {
                    if idx > last_a { return false; }
                } else {
                    // 没有任何工具/思考：所有文本都是答案（纯推理除外）
                    return false;
                }
                true
            };

            let mut proc_items: Vec<gpui::AnyElement> = Vec::new();
            let mut answer_items: Vec<gpui::AnyElement> = Vec::new();
            let mut proc_count = 0usize;

            for (i, b) in raw_seq.iter().enumerate() {
                let proc_flag = match b {
                    ContentBlock::Tool { .. } | ContentBlock::Reasoning { .. } => true,
                    ContentBlock::Text { .. } => is_process(i),
                    ContentBlock::Divider { .. } => true,
                };
                if proc_flag {
                    proc_count += 1;
                    match b {
                        ContentBlock::Tool { tool_call_id, name, input, output, error_text, state, .. } => {
                            let expanded_tool = self.expanded_tools.contains(tool_call_id);
                            proc_items.push(self.render_tool_line(name, input, output.as_ref(), error_text.as_deref(), state, expanded_tool, tool_call_id, cx));
                        }
                        ContentBlock::Reasoning { text, done } => {
                            proc_items.push(
                                div()
                                    .w_full()
                                    .px(px(8.))
                                    .py(px(4.))
                                    .rounded(px(6.))
                                    .bg(theme::muted())
                                    .flex()
                                    .items_start()
                                    .gap(px(6.))
                                    .text_size(px(12.))
                                    .line_height(px(19.))
                                    .text_color(theme::muted_foreground())
                                    .child(if *done { format!("思考：{}", first_chars(text, 180)) } else { format!("思考中… {}", first_chars(text, 180)) })
                                    .into_any_element(),
                            );
                        }
                        ContentBlock::Text { text, .. } => {
                            proc_items.push(div().px(px(8.)).text_size(px(13.)).text_color(theme::muted_foreground()).child(text.clone()).into_any_element());
                        }
                        ContentBlock::Divider { label, .. } => {
                            proc_items.push(div().px(px(8.)).text_size(px(11.)).text_color(theme::muted_foreground()).child(label.clone()).into_any_element());
                        }
                    }
                } else {
                    if let ContentBlock::Text { text, .. } = b {
                        answer_items.push(render_markdown(text, &format!("ans-{ti}-{i}")));
                    }
                }
            }

            if !proc_items.is_empty() {
                let summary_label = if running_this_turn {
                    let secs = self.turn_started_at.get(&self.store.active_key.clone().unwrap_or_default()).map(|st| st.elapsed().as_secs()).unwrap_or(0);
                    if secs >= 1 { format!("工作中 · {secs} 秒") } else { "工作中…".to_string() }
                } else {
                    format!("执行过程（{proc_count} 步）")
                };
                let summary = div()
                    .id(SharedString::from(format!("tsum-{ti}")))
                    .w_full()
                    .h(px(28.))
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .cursor_pointer()
                    .text_size(px(12.))
                    .text_color(theme::muted_foreground())
                    .child(icons::with_color(if expanded { icons::ChevronDown() } else { icons::ChevronRight() }, theme::muted_foreground(), 12.))
                    .child(summary_label)
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if this.expanded_turns.contains(&tkey) { this.expanded_turns.remove(&tkey); }
                        else { this.expanded_turns.insert(tkey.clone()); }
                        cx.notify();
                    }));
                col = col.child(summary);
                if expanded {
                    col = col.child(
                        div()
                            .w_full()
                            .flex()
                            .flex_col()
                            .gap(px(2.))
                            .pl(px(4.))
                            .border_l_1()
                            .border_color(theme::border_soft())
                            .ml(px(4.))
                            .children(proc_items),
                    );
                }
            }

            for a in answer_items {
                col = col.child(div().w_full().py(px(2.)).child(a));
            }
        }

        // 运行中但还没有流式块时的占位
        if thread_running {
            let has_live = self.store.active_thread().map(|t| t.streaming_active && !t.streaming_blocks.is_empty()).unwrap_or(false);
            if !has_live {
                col = col.child(
                    div().text_size(px(13.)).text_color(theme::muted_foreground()).child("正在思考…"),
                );
            }
        }

        div().w_full().flex().justify_center().py(px(16.)).child(col).into_any_element()
    }

    fn render_tool_line(
        &self,
        name: &str,
        input: &Value,
        output: Option<&Value>,
        error_text: Option<&str>,
        state: &str,
        expanded: bool,
        tool_call_id: &str,
        cx: &mut Context<Self>,
    ) -> gpui::AnyElement {
        let (label, detail, mono) = tool_line_label(name, input);
        let is_err = error_text.is_some() || state == "output-error";
        let tcid = tool_call_id.to_string();

        let mut row = div()
            .id(SharedString::from(format!("tl-{tcid}")))
            .w_full()
            .min_h(px(26.))
            .px(px(6.))
            .py(px(2.))
            .rounded(px(5.))
            .cursor_pointer()
            .flex()
            .items_center()
            .gap(px(6.))
            .hover(|h| h.bg(theme::hover_bg()))
            .child(icons::with_color(icons::ChevronRight(), theme::muted_foreground(), 11.))
            .child(div().text_size(px(12.5)).text_color(if is_err { rgba(0xdc2626ff).into() } else { theme::foreground() }).child(label))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .overflow_hidden()
                    .whitespace_nowrap()
                    .text_ellipsis()
                    .font_family(if mono { "Menlo" } else { "PingFang SC" })
                    .text_size(px(11.5))
                    .text_color(theme::muted_foreground())
                    .child(detail),
            );

        if is_err {
            row = row.child(div().w(px(6.)).h(px(6.)).rounded_full().bg(rgba(0xef4444ff)).flex_shrink_0());
        }

        row = row.on_click(cx.listener(move |this, _, _, cx| {
            if this.expanded_tools.contains(&tcid) { this.expanded_tools.remove(&tcid); }
            else { this.expanded_tools.insert(tcid.clone()); }
            cx.notify();
        }));

        if !expanded {
            return row.into_any_element();
        }

        let out_str = error_text.map(|s| s.to_string()).or_else(|| output.map(|v| value_to_text(v))).unwrap_or_default();
        div()
            .w_full()
            .ml(px(22.))
            .mr(px(4.))
            .my(px(2.))
            .rounded(px(6.))
            .border_1()
            .border_color(theme::border_soft())
            .bg(theme::muted())
            .px(px(10.))
            .py(px(6.))
            .flex()
            .flex_col()
            .gap(px(4.))
            .child(div().font_family("Menlo").text_size(px(11.)).text_color(theme::muted_foreground()).child(compact_json(input, 800)))
            .children(if out_str.is_empty() { None } else {
                Some(div().max_h(px(160.)).overflow_hidden().font_family("Menlo").text_size(px(11.)).text_color(if is_err { rgba(0xdc2626ff).into() } else { theme::foreground() }).child(first_chars(&out_str, 1600)))
            })
            .into_any_element()
    }
}

impl KovaApp {
    // ======================== 三类交互卡（对齐桌面版交互契约） ========================

    /// Question 问答卡：出现时独占 composer 位置（与桌面版 QuestionCard 一致）；
    /// 点「×」发 question_answer{cancelled:true}（只取消提问不中断轮次！）。
    fn render_question_card(&mut self, cx: &mut Context<Self>) -> Option<gpui::AnyElement> {
        let t = self.store.active_thread()?;
        let qitem = t.questions.first()?.clone();
        let qid = qitem.question_id.clone();

        let mut col = div()
            .w_full()
            .max_w(px(840.))
            .rounded(px(12.))
            .border_1()
            .border_color(theme::border())
            .bg(theme::floating_fill())
            .shadow(theme::shadow())
            .p(px(14.))
            .flex()
            .flex_col()
            .gap(px(12.));

        // 标题栏：图标 + 标题 + 关闭（按取消结算提问，不 abort 整轮）
        let qid_close = qid.clone();
        col = col.child(
            div()
                .w_full()
                .flex()
                .items_center()
                .justify_between()
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(6.))
                        .text_size(px(13.))
                        .font_weight(gpui::FontWeight::SEMIBOLD)
                        .text_color(theme::foreground())
                        .child("Kova 想确认几个问题"),
                )
                .child(
                    div()
                        .id("qcard-close")
                        .w(px(24.))
                        .h(px(24.))
                        .rounded(px(6.))
                        .cursor_pointer()
                        .flex()
                        .items_center()
                        .justify_center()
                        .text_color(theme::muted_foreground())
                        .hover(|h| h.bg(theme::muted()))
                        .child("×")
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.submit_question_answer(&qid_close, true, cx);
                        })),
                ),
        );

        for q in &qitem.questions {
            let mut qcol = div().w_full().flex().flex_col().gap(px(6.));
            qcol = qcol.child(
                div()
                    .text_size(px(14.))
                    .font_weight(gpui::FontWeight::MEDIUM)
                    .text_color(theme::foreground())
                    .child(q.title.clone()),
            );

            // 预置初值（单选默认未选，等用户点；每题用一个稳定多选集合）
            let qid_local = q.id.clone();
            if q.free_text {
                qcol = qcol.child(
                    div()
                        .w_full()
                        .rounded(px(8.))
                        .border_1()
                        .border_color(theme::border())
                        .bg(theme::background())
                        .px(px(8.))
                        .child(self.question_other_input.clone()),
                );
            } else {
                for (oi, opt) in q.options.iter().enumerate() {
                    let selected = self.question_multi_map.get(&qid_local).map(|s| s.contains(&oi)).unwrap_or(false);
                    let multi = q.multi_select;
                    let qid_c = qid_local.clone();
                    let opt_title = opt.title.clone();
                    let opt_desc = opt.description.clone();

                    qcol = qcol.child(
                        div()
                            .id(SharedString::from(format!("qopt-{qid_local}-{oi}")))
                            .w_full()
                            .px(px(10.))
                            .py(px(8.))
                            .rounded(px(8.))
                            .border_1()
                            .border_color(if selected { theme::primary() } else { theme::border_soft() })
                            .bg(if selected { rgba(0xeff6ffff).into() } else { theme::background() })
                            .cursor_pointer()
                            .flex()
                            .items_start()
                            .gap(px(8.))
                            .child(
                                div()
                                    .w(px(15.))
                                    .h(px(15.))
                                    .mt(px(2.))
                                    .flex_shrink_0()
                                    .rounded(if multi { px(3.) } else { px(8.) })
                                    .border_1()
                                    .border_color(if selected { theme::primary() } else { theme::border() })
                                    .bg(if selected { theme::primary() } else { theme::background() })
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .text_size(px(10.))
                                    .text_color(theme::primary_foreground())
                                    .child(if selected { "✓" } else { "" }),
                            )
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .flex()
                                    .flex_col()
                                    .gap(px(2.))
                                    .child(div().text_size(px(13.)).text_color(theme::foreground()).child(opt_title))
                                    .children(opt_desc.map(|d| div().text_size(px(12.)).text_color(theme::muted_foreground()).child(d))),
                            )
                            .on_click(cx.listener(move |this, _, _, cx| {
                                if multi {
                                    let entry = this.question_multi_map.entry(qid_c.clone()).or_default();
                                    if entry.contains(&oi) { entry.remove(&oi); } else { entry.insert(oi); }
                                } else {
                                    this.question_multi_map.insert(qid_c.clone(), [oi].into_iter().collect());
                                }
                                cx.notify();
                            })),
                    );
                }

                if q.allow_other {
                    let k = q.id.clone();
                    // 自定义输入直接用同一个文本框展示已存内容
                    let cur_other = self.free_text_answers.get(&q.id).cloned().unwrap_or_default();
                    qcol = qcol.child(
                        div()
                            .id(SharedString::from(format!("other-wrap-{k}")))
                            .w_full()
                            .mt(px(2.))
                            .px(px(10.))
                            .py(px(6.))
                            .rounded(px(8.))
                            .border_1()
                            .border_color(theme::border_soft())
                            .bg(theme::muted())
                            .flex()
                            .items_center()
                            .justify_between()
                            .cursor_text()
                            .text_size(px(12.))
                            .text_color(if cur_other.is_empty() { theme::placeholder() } else { theme::foreground() })
                            .child(if cur_other.is_empty() { "其它：点这里输入自定义补充说明…".to_string() } else { format!("其它：{cur_other}（点击修改）") })
                            .on_click(cx.listener(move |this, _, _, cx| {
                                // 通过原生输入对话框输入自定义文本（精确可靠、支持中文粘贴）
                                let cur = this.free_text_answers.get(&k).cloned().unwrap_or_default();
                                let script = format!("text returned of (display dialog \"补充自定义回答\" default answer \"{}\" buttons {{\"取消\", \"确定\"}} default button \"确定\")", escape_script(&cur));
                                if let Ok(out) = std::process::Command::new("osascript").args(["-e", &script]).output() {
                                    if out.status.success() {
                                        let txt = String::from_utf8_lossy(&out.stdout).trim().to_string();
                                        this.free_text_answers.insert(k.clone(), txt);
                                    }
                                }
                                cx.notify();
                            })),
                    );
                }
            }
            col = col.child(qcol);
        }

        // 底部按钮：提交回答（蓝主按钮）/ 跳过
        col = col.child(
            div()
                .w_full()
                .flex()
                .items_center()
                .justify_end()
                .gap(px(8.))
                .child(
                    div()
                        .id("qcard-skip")
                        .h(px(30.))
                        .px(px(12.))
                        .rounded(px(7.))
                        .cursor_pointer()
                        .text_size(px(12.5))
                        .text_color(theme::muted_foreground())
                        .flex()
                        .items_center()
                        .hover(|h| h.bg(theme::muted()))
                        .child("跳过（取消提问）")
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.submit_question_answer(&qid, true, cx);
                        })),
                )
                .child({
                    let qid_sub = qitem.question_id.clone();
                    div()
                        .id("qcard-submit")
                        .h(px(30.))
                        .px(px(14.))
                        .rounded(px(7.))
                        .cursor_pointer()
                        .bg(theme::primary())
                        .text_size(px(12.5))
                        .font_weight(gpui::FontWeight::MEDIUM)
                        .text_color(theme::primary_foreground())
                        .flex()
                        .items_center()
                        .child("提交回答")
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.submit_question_answer(&qid_sub, false, cx);
                        }))
                }),
        );

        Some(
            div()
                .w_full()
                .flex()
                .justify_center()
                .px(px(16.))
                .pb(px(12.))
                .child(col)
                .into_any_element(),
        )
    }

    /// 逐工具审批卡：含 plan_exit 计划审批（带计划正文 + 可输入修改意见拒绝）与普通工具审批
    fn render_approval_cards(&mut self, cx: &mut Context<Self>) -> Vec<gpui::AnyElement> {
        let Some(t) = self.store.active_thread() else { return Vec::new() };
        t.approvals.iter().map(|ap| {
            let aid = ap.approval_id.clone();
            if ap.is_plan_exit() {
                return self.render_plan_exit_card(ap, cx);
            }

            let input_text = compact_json(&ap.input, 500);
            let can_remember = ap.can_remember;
            let note = ap.note.clone();

            let aid_rej = aid.clone();
            let aid_ok = aid.clone();
            let aid_mem = aid.clone();

            div()
                .w_full()
                .max_w(px(840.))
                .mb(px(10.))
                .rounded(px(12.))
                .border_1()
                .border_color(theme::border())
                .bg(theme::floating_fill())
                .shadow(theme::shadow())
                .p(px(14.))
                .flex()
                .flex_col()
                .gap(px(10.))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .child(icons::with_color(icons::Shield(), theme::primary(), 15.))
                        .child(div().text_size(px(14.)).font_weight(gpui::FontWeight::SEMIBOLD).text_color(theme::foreground()).child(format!("审批：{}", ap.tool_name)))
                        .when_some(note, |d, n| d.child(div().text_size(px(12.)).text_color(theme::muted_foreground()).child(n))),
                )
                .child(
                    div()
                        .w_full()
                        .rounded(px(8.))
                        .bg(theme::muted())
                        .px(px(10.))
                        .py(px(8.))
                        .font_family("Menlo")
                        .text_size(px(12.))
                        .line_height(px(18.))
                        .text_color(theme::foreground())
                        .child(input_text),
                )
                .child(
                    div()
                        .w_full()
                        .flex()
                        .items_center()
                        .justify_end()
                        .gap(px(8.))
                        .child(btn_outline(&format!("rej-{aid_rej}"), "拒绝", cx, move |this, cx| {
                            this.resolve_tool_approval(&aid_rej, false, false, None, cx);
                        }))
                        .when(can_remember, |d| d.child(btn_outline(&format!("mem-{aid_mem}"), "允许并记住", cx, move |this, cx| {
                            this.resolve_tool_approval(&aid_mem, true, true, None, cx);
                        })))
                        .child(btn_primary(&format!("ok-{aid_ok}"), "允许", cx, move |this, cx| {
                            this.resolve_tool_approval(&aid_ok, true, false, None, cx);
                        })),
                )
                .into_any_element()
        }).collect()
    }

    fn render_plan_exit_card(&self, ap: &ToolApprovalItem, cx: &mut Context<Self>) -> gpui::AnyElement {
        let aid = ap.approval_id.clone();
        let info = &ap.input;
        let title = info.get("title").and_then(Value::as_str).unwrap_or("计划审批").to_string();
        let rationale = info.get("rationale").and_then(Value::as_str).unwrap_or("").to_string();
        let markdown = info.get("markdown").and_then(Value::as_str).unwrap_or("").to_string();
        let fp = info.get("filePath").and_then(Value::as_str).unwrap_or("").to_string();

        let aid_ok = aid.clone();
        let aid_rej_reason = aid.clone();
        let aid_stop = aid.clone();

        div()
            .w_full()
            .max_w(px(840.))
            .mb(px(10.))
            .rounded(px(12.))
            .border_1()
            .border_color(theme::primary().opacity(0.4))
            .bg(theme::floating_fill())
            .shadow(theme::shadow())
            .p(px(14.))
            .flex()
            .flex_col()
            .gap(px(10.))
            .child(
                div()
                    .w_full()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(div().text_size(px(14.)).font_weight(gpui::FontWeight::SEMIBOLD).text_color(theme::foreground()).child(format!("计划待批准：{title}")))
                    .child(div().text_size(px(11.)).font_family("Menlo").text_color(theme::muted_foreground()).child(fp)),
            )
            .children(if rationale.is_empty() { None } else { Some(div().text_size(px(12.5)).text_color(theme::muted_foreground()).child(rationale)) })
            .child(
                div()
                    .w_full()
                    .max_h(px(200.))
                    .id(SharedString::from(format!("plan-md-{}", ap.approval_id)))
                    .overflow_y_scroll()
                    .rounded(px(8.))
                    .bg(theme::muted())
                    .px(px(12.))
                    .py(px(8.))
                    .text_size(px(13.))
                    .child(if markdown.is_empty() { div().child("（无计划正文）").into_any_element() } else { render_markdown(&markdown, "plan-body") }),
            )
            // 修改意见输入框（拒绝并带意见 = 留在 plan 模式修订后重提）
            .child(self.plan_reason_input.clone())
            .child(
                div()
                    .w_full()
                    .flex()
                    .items_center()
                    .justify_end()
                    .gap(px(8.))
                    .child(btn_outline(&format!("plan-stop-{aid_stop}"), "停止本轮", cx, move |this, cx| {
                        this.resolve_tool_approval(&aid_stop, false, false, None, cx);
                    }))
                    .child(btn_outline(&format!("plan-rev-{aid_rej_reason}"), "按意见修订计划", cx, move |this, cx| {
                        let reason = this.plan_reason_input.read(cx).text();
                        let r = if reason.trim().is_empty() { Some("请改进计划结构".to_string()) } else { Some(reason) };
                        this.plan_reason_input.update(cx, |inp, cx| inp.set_text(String::new(), cx));
                        this.resolve_tool_approval(&aid_rej_reason, false, false, r, cx);
                    }))
                    .child(btn_primary(&format!("plan-ok-{aid_ok}"), "批准并执行", cx, move |this, cx| {
                        this.resolve_tool_approval(&aid_ok, true, false, None, cx);
                    })),
            )
            .into_any_element()
    }

    // ======================== 排队队列条（QueueState：steering / followUp / paused） ========================

    fn render_queue_bar(&self, cx: &mut Context<Self>) -> Option<gpui::AnyElement> {
        let t = self.store.active_thread()?;
        // 队列条目合并：sidecar queue 快照为主；本地乐观但未出现在 queue 列表中的（正在跑第一条）不显示为排队
        let items: Vec<QueueItem> = t.queue.all_items();
        if items.is_empty() {
            return None;
        }

        let mut rows = div().flex().flex_col().gap(px(2.));
        for (idx, q) in items.iter().enumerate() {
            let qid = q.id.clone();
            let qid2 = q.id.clone();
            let qid_del = q.id.clone();
            let lane_tag = if q.lane == "steering" { "插队" } else { "排队" };
            rows = rows.child(
                div()
                    .w_full()
                    .px(px(8.))
                    .py(px(4.))
                    .rounded(px(6.))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(8.))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(6.))
                            .min_w_0()
                            .flex_1()
                            .child(
                                div()
                                    .px(px(5.))
                                    .py(px(1.))
                                    .rounded(px(4.))
                                    .bg(theme::muted())
                                    .text_size(px(10.5))
                                    .text_color(theme::muted_foreground())
                                    .flex_shrink_0()
                                    .child(lane_tag),
                            )
                            .child(
                                div()
                                    .text_size(px(12.))
                                    .text_color(theme::foreground())
                                    .overflow_hidden()
                                    .whitespace_nowrap()
                                    .text_ellipsis()
                                    .child(format!("{}. {}", idx + 1, first_chars(&q.text, 80))),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(4.))
                            .flex_shrink_0()
                            .child(
                                div()
                                    .id(SharedString::from(format!("qprom-{qid}")))
                                    .px(px(6.))
                                    .py(px(2.))
                                    .rounded(px(4.))
                                    .cursor_pointer()
                                    .text_size(px(11.))
                                    .text_color(theme::muted_foreground())
                                    .hover(|h| h.bg(theme::border_soft()))
                                    .child("提前")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.queue_promote(&qid, cx);
                                    })),
                            )
                            .child(
                                div()
                                    .id(SharedString::from(format!("qsteer-{qid2}")))
                                    .px(px(6.))
                                    .py(px(2.))
                                    .rounded(px(4.))
                                    .cursor_pointer()
                                    .text_size(px(11.))
                                    .text_color(theme::primary())
                                    .hover(|h| h.bg(theme::border_soft()))
                                    .child("立即并入")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.queue_steer_now(&qid2, cx);
                                    })),
                            )
                            .child(
                                div()
                                    .id(SharedString::from(format!("qcan-{}", q.id)))
                                    .w(px(20.))
                                    .h(px(20.))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .rounded(px(4.))
                                    .cursor_pointer()
                                    .text_color(theme::muted_foreground())
                                    .hover(|h| h.bg(theme::border_soft()))
                                    .child("×")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.queue_cancel(&qid_del, cx);
                                    })),
                            ),
                    ),
            );
        }

        let paused = t.queue.paused;
        Some(
            div()
                .w_full()
                .max_w(px(840.))
                .mb(px(8.))
                .rounded(px(10.))
                .border_1()
                .border_color(theme::border_soft())
                .bg(theme::muted())
                .px(px(10.))
                .py(px(6.))
                .flex()
                .flex_col()
                .gap(px(4.))
                .child(
                    div()
                        .w_full()
                        .flex()
                        .items_center()
                        .justify_between()
                        .text_size(px(11.))
                        .text_color(theme::muted_foreground())
                        .child(format!("待处理队列（{} 条）{}", items.len(), if paused { " · 已暂停" } else { "" }))
                        .child(
                            div()
                                .id("queue-pause-toggle")
                                .px(px(6.))
                                .py(px(2.))
                                .rounded(px(4.))
                                .cursor_pointer()
                                .hover(|h| h.bg(theme::border_soft()))
                                .child(if paused { "恢复队列" } else { "暂停队列" })
                                .on_click(cx.listener(|this, _, _, cx| this.toggle_queue_pause(cx))),
                        ),
                )
                .child(rows)
                .into_any_element(),
        )
    }

    // ======================== Composer（干净 monocode 风宽输入卡） ========================

    fn render_composer(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let active = self.store.active_thread();
        let planning = active.map(|t| t.planning.clone()).unwrap_or_default();
        let running = active.map(|t| t.running).unwrap_or(false);
        let raw_model = active.and_then(|t| t.model_label.clone()).unwrap_or_default();
        let model_short: String = if raw_model.is_empty() {
            self.models.first().map(|m| m.label.clone()).unwrap_or_else(|| "选择模型".into())
        } else {
            // 在已鉴权模型目录里找同名 modelId 获取可读 name
            let mid = raw_model.split('/').last().unwrap_or(&raw_model);
            self.models.iter().find(|m| m.model_id == mid).map(|m| m.label.clone()).unwrap_or_else(|| mid.to_string())
        };

        let perm_color: Hsla = match planning.approval_level.as_str() {
            "workspace-write" => rgba(0x059669ff).into(),
            "review" => rgba(0x2563ebff).into(),
            "auto" => rgba(0xdc2626ff).into(),
            _ => theme::foreground(),
        };

        let has_text = !self.composer_input.read(cx).text().trim().is_empty();
        // 运行中且无草稿 → 方形停止键；否则 ↑ 发送键（运行中有文字时也可点发送入队）
        let right_action: gpui::AnyElement = if running && !has_text {
            div()
                .id("v3-stop-btn")
                .size(px(30.))
                .rounded(px(9.))
                .bg(theme::foreground())
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .child(div().size(px(11.)).rounded(px(2.)).bg(theme::background()))
                .on_click(cx.listener(|this, _, _, cx| this.stop_current_run(cx)))
                .into_any_element()
        } else {
            div()
                .id("v3-send-btn")
                .h(px(30.))
                .px(px(12.))
                .rounded(px(9.))
                .bg(theme::primary())
                .text_color(theme::primary_foreground())
                .text_size(px(12.5))
                .font_weight(gpui::FontWeight::MEDIUM)
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .child(if running { "排队" } else { "发送" })
                .on_click(cx.listener(|this, _, _, cx| {
                    let inp = this.composer_input.clone();
                    this.submit_composer(&inp, cx);
                }))
                .into_any_element()
        };

        let cap_chip: Option<gpui::AnyElement> = if planning.mode != "agent" {
            Some(
                div()
                    .id("v3-cap-chip")
                    .h(px(28.))
                    .px(px(9.))
                    .rounded(px(7.))
                    .cursor_pointer()
                    .flex()
                    .items_center()
                    .gap(px(4.))
                    .bg(theme::muted())
                    .text_size(px(12.))
                    .text_color(theme::primary())
                    .child(format!("{}模式 ×", mode_label(&planning.mode)))
                    .on_click(cx.listener(|this, _, _, cx| this.apply_capability_mode("agent", cx)))
                    .into_any_element(),
            )
        } else { None };

        let ctx_info = active.map(|t| {
            if t.context.context_window > 0 {
                let pct = (t.context.used_tokens as f64 * 100. / t.context.context_window as f64).round() as u64;
                Some(format!("{pct}%"))
            } else { None }
        }).flatten();

        let bar = div()
            .w_full()
            .mt(px(8.))
            .px(px(4.))
            .flex()
            .items_center()
            .justify_between()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .child(icon_btn("v3-plus", icons::Plus(), cx, |this, _, cx| {
                        this.open_menu = if this.open_menu == OpenMenu::Plus { OpenMenu::None } else { OpenMenu::Plus };
                        cx.notify();
                    }))
                    .child(
                        div()
                            .id("v3-perm-btn")
                            .h(px(28.))
                            .px(px(9.))
                            .rounded(px(7.))
                            .cursor_pointer()
                            .flex()
                            .items_center()
                            .gap(px(4.))
                            .hover(|h| h.bg(theme::muted()))
                            .child(div().text_size(px(12.5)).text_color(perm_color).child(approval_label(&planning.approval_level)))
                            .child(icons::with_color(icons::ChevronDown(), perm_color, 12.))
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.open_menu = if this.open_menu == OpenMenu::Permission { OpenMenu::None } else { OpenMenu::Permission };
                                cx.notify();
                            })),
                    )
                    .children(cap_chip),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .children(ctx_info.map(|c| div().text_size(px(11.)).font_family("Menlo").text_color(theme::muted_foreground()).child(c)))
                    .child(
                        div()
                            .id("v3-model-btn")
                            .h(px(28.))
                            .max_w(px(210.))
                            .px(px(9.))
                            .rounded(px(7.))
                            .cursor_pointer()
                            .flex()
                            .items_center()
                            .gap(px(4.))
                            .hover(|h| h.bg(theme::muted()))
                            .child(div().text_size(px(12.5)).text_color(theme::muted_foreground()).overflow_hidden().whitespace_nowrap().text_ellipsis().child(model_short))
                            .child(icons::ChevronDown())
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.open_menu = if this.open_menu == OpenMenu::Model { OpenMenu::None } else { OpenMenu::Model };
                                cx.notify();
                            })),
                    )
                    .child(right_action),
            );

        let card = div()
            .relative()
            .w_full()
            .rounded(px(14.))
            .border_1()
            .border_color(theme::composer_hairline())
            .bg(theme::background())
            .shadow(vec![gpui::BoxShadow::new(px(0.), px(2.), theme::black(0.05)).blur_radius(px(6.))])
            .px(px(12.))
            .pt(px(8.))
            .pb(px(8.))
            .flex()
            .flex_col()
            .child(
                div()
                    .w_full()
                    .min_h(px(28.))
                    .max_h(px(160.))
                    .child(self.composer_input.clone()),
            )
            .child(bar);

        let mut wrap = div()
            .w_full()
            .max_w(px(840.))
            .relative()
            .flex()
            .flex_col()
            .child(card);

        // 下拉菜单（absolute 挂卡片上方）
        if self.open_menu == OpenMenu::Permission {
            wrap = wrap.child(self.render_permission_dropdown(cx));
        } else if self.open_menu == OpenMenu::Model {
            wrap = wrap.child(self.render_model_dropdown(cx));
        } else if self.open_menu == OpenMenu::Plus {
            wrap = wrap.child(
                div().absolute().bottom(px(64.)).left(px(0.)).child(
                    dropdown_panel()
                        .child(menu_item("切换为计划模式（先出方案）", cx, |this, cx| this.apply_capability_mode("plan", cx)))
                        .child(menu_item("切换为问答模式（只读）", cx, |this, cx| this.apply_capability_mode("ask", cx)))
                        .child(menu_item("切换为目标模式（自主多轮）", cx, |this, cx| this.apply_capability_mode("goal", cx)))
                        .child(menu_item("回到默认执行模式", cx, |this, cx| this.apply_capability_mode("agent", cx)))
                        .child(menu_item("选择工作目录…", cx, |this, cx| {
                            if let Ok(out) = std::process::Command::new("osascript").args(["-e", "POSIX path of (choose folder with prompt \"选择工作目录\")"]).output() {
                                if out.status.success() {
                                    this.store.global_cwd = String::from_utf8_lossy(&out.stdout).trim().to_string();
                                    let gc = this.store.global_cwd.clone();
                                    if let Some(d) = this.store.active_thread_mut().filter(|t| !t.is_bound()) {
                                        d.cwd = gc;
                                    }
                                }
                            }
                            this.open_menu = OpenMenu::None;
                            cx.notify();
                        })),
                ).into_any_element(),
            );
        }

        div()
            .w_full()
            .px(px(16.))
            .pb(px(12.))
            .pt(px(4.))
            .flex()
            .justify_center()
            .bg(theme::background())
            .child(wrap)
            .into_any_element()
    }

    fn render_permission_dropdown(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let active = self.store.active_thread();
        let cur_level = active.map(|t| t.planning.approval_level.as_str()).unwrap_or("ask");
        let cur_mode = active.map(|t| t.planning.mode.as_str()).unwrap_or("agent");
        let mut list = dropdown_panel();
        for lv in VISIBLE_APPROVAL_LEVELS {
            let selected = lv == cur_level;
            list = list.child(
                div()
                    .id(SharedString::from(format!("lv-{lv}")))
                    .w_full()
                    .px(px(10.))
                    .py(px(6.))
                    .rounded(px(6.))
                    .cursor_pointer()
                    .hover(|h| h.bg(theme::hover_bg()))
                    .flex()
                    .items_center()
                    .justify_between()
                    .text_size(px(12.5))
                    .text_color(theme::foreground())
                    .child(approval_label(lv))
                    .when(selected, |d| d.child(icons::with_color(icons::Check(), theme::primary(), 12.)))
                    .on_click(cx.listener(move |this, _, _, cx| this.apply_permission(lv, cx))),
            );
        }
        list = list.child(div().w_full().h(px(1.)).my(px(3.)).bg(theme::border_soft()));
        list = list.child(div().px(px(10.)).text_size(px(11.)).text_color(theme::muted_foreground()).child("工作模式"));
        for (m, label) in [("agent", "执行模式"), ("plan", "计划模式"), ("ask", "问答模式"), ("goal", "目标模式")] {
            let selected = m == cur_mode;
            list = list.child(
                div()
                    .id(SharedString::from(format!("md-{m}")))
                    .w_full()
                    .h(px(28.))
                    .px(px(10.))
                    .rounded(px(6.))
                    .cursor_pointer()
                    .hover(|h| h.bg(theme::hover_bg()))
                    .flex()
                    .items_center()
                    .justify_between()
                    .text_size(px(12.5))
                    .text_color(theme::foreground())
                    .child(label)
                    .when(selected, |d| d.child(icons::with_color(icons::Check(), theme::primary(), 12.)))
                    .on_click(cx.listener(move |this, _, _, cx| this.apply_capability_mode(m, cx))),
            );
        }
        div().absolute().bottom(px(64.)).left(px(34.)).w(px(230.)).child(list).into_any_element()
    }

    fn render_model_dropdown(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let mut rows = div().id("mdl-list").max_h(px(340.)).overflow_y_scroll().flex().flex_col().gap(px(1.));
        for m in self.models.iter().take(100) {
            let clone = m.clone();
            let label = format!("{} · {}", m.label, m.provider);
            rows = rows.child(
                div()
                    .id(SharedString::from(format!("ml-{}-{}", m.provider, m.model_id)))
                    .w_full()
                    .px(px(10.))
                    .py(px(6.))
                    .rounded(px(6.))
                    .cursor_pointer()
                    .hover(|h| h.bg(theme::hover_bg()))
                    .text_size(px(12.))
                    .text_color(theme::foreground())
                    .overflow_hidden()
                    .whitespace_nowrap()
                    .text_ellipsis()
                    .child(label)
                    .on_click(cx.listener(move |this, _, _, cx| this.choose_model(&clone, cx))),
            );
        }
        div().absolute().bottom(px(64.)).right(px(30.)).w(px(290.)).child(dropdown_panel().child(rows)).into_any_element()
    }
}

impl KovaApp {
    fn render_right_panel_v3(&mut self, cx: &mut Context<Self>) -> gpui::AnyElement {
        if self.panel.open_tabs.is_empty() {
            self.panel.open_tabs = vec![PanelTabKind::Git, PanelTabKind::Files];
        }
        let mut bar = div().w_full().h(px(40.)).px(px(8.)).border_b_1().border_color(theme::border_soft()).flex().items_center().justify_between().child(
            div().flex().items_center().gap(px(2.))
                .child(panel_tab("Git", self.panel.active_tab == PanelTabKind::Git, "rpt-git", cx, |this, cx| {
                    this.panel.active_tab = PanelTabKind::Git;
                    this.refresh_git_data();
                    cx.notify();
                }))
                .child(panel_tab("文件", self.panel.active_tab == PanelTabKind::Files, "rpt-files", cx, |this, cx| {
                    this.panel.active_tab = PanelTabKind::Files;
                    this.request_dir("", cx);
                    cx.notify();
                }))
                .child(panel_tab("预览", self.panel.active_tab == PanelTabKind::Preview, "rpt-prev", cx, |this, cx| {
                    this.panel.active_tab = PanelTabKind::Preview;
                    cx.notify();
                })),
        ).child(icon_btn("rpt-close", icons::PanelRight(), cx, |this, _, cx| {
            this.right_panel_open = false;
            cx.notify();
        }));

        let body: gpui::AnyElement = match self.panel.active_tab {
            PanelTabKind::Files => {
                self.request_dir("", cx);
                let rows = self.panel.visible_tree_rows();
                let mut list = div().id("rpt-tree").flex_1().min_h_0().overflow_y_scroll().p(px(6.)).flex().flex_col();
                for r in rows {
                    let rel = r.rel_path.clone();
                    let is_dir = r.is_dir;
                    list = list.child(
                        div()
                            .id(SharedString::from(format!("trr-{}", r.rel_path)))
                            .w_full()
                            .h(px(25.))
                            .pl(px(8. + r.depth as f32 * 14.))
                            .rounded(px(5.))
                            .cursor_pointer()
                            .flex()
                            .items_center()
                            .gap(px(5.))
                            .hover(|h| h.bg(theme::hover_bg()))
                            .text_size(px(12.))
                            .text_color(theme::foreground())
                            .child(if is_dir { if r.expanded { "▾" } else { "▸" } } else { " " })
                            .child(r.name)
                            .on_click(cx.listener(move |this, _, _, cx| {
                                if is_dir {
                                    if this.panel.expanded_dirs.contains(&rel) { this.panel.expanded_dirs.remove(&rel); }
                                    else { this.panel.expanded_dirs.insert(rel.clone()); this.request_dir(&rel, cx); }
                                    cx.notify();
                                } else {
                                    this.open_file(&rel, cx);
                                }
                            })),
                    );
                }
                list.into_any_element()
            }
            PanelTabKind::Preview => {
                if let Some(p) = &self.panel.preview {
                    if p.loading {
                        div().p(px(12.)).text_size(px(12.)).text_color(theme::muted_foreground()).child("读取中…").into_any_element()
                    } else {
                        let mut col = div().flex().flex_col().px(px(10.)).py(px(8.));
                        let lines: Vec<&str> = p.content.split('\n').collect();
                        let hl = highlight(HighlightRequest { source: &p.content, path: Some(&p.rel_path), fence_tag: None }).ok();
                        for (i, line) in lines.iter().take(1500).enumerate() {
                            let mut st = gpui::StyledText::new(SharedString::from(line.to_string()));
                            if let Some(h) = &hl {
                                let styles: Vec<_> = h.lines.get(i).map(|spans| spans.iter().map(|s| {
                                    (s.range.clone(), gpui::HighlightStyle { color: Some(rgb(s.color).into()), ..Default::default() })
                                }).collect()).unwrap_or_default();
                                if !styles.is_empty() { st = st.with_highlights(styles); }
                            }
                            col = col.child(div().font_family("Menlo").text_size(px(11.)).line_height(px(16.)).child(st));
                        }
                        div().id("rpt-pv").flex_1().min_h_0().overflow_y_scroll().child(col).into_any_element()
                    }
                } else {
                    div().p(px(14.)).text_size(px(12.)).text_color(theme::muted_foreground()).child("在「文件」标签点击文件预览").into_any_element()
                }
            }
            _ => {
                // Git 标签：变更列表 + 彩色 Diff
                self.refresh_git_if_empty(cx);
                let mut files_col = div().max_h(px(180.)).id("rpt-gfiles").overflow_y_scroll().border_b_1().border_color(theme::border_soft()).p(px(6.)).flex().flex_col();
                for f in &self.panel.git_files {
                    let path = f.path.clone();
                    let sel = self.panel.git_selected_file.as_deref() == Some(f.path.as_str());
                    files_col = files_col.child(
                        div()
                            .id(SharedString::from(format!("rgf-{}", f.path)))
                            .w_full()
                            .h(px(24.))
                            .px(px(6.))
                            .rounded(px(4.))
                            .cursor_pointer()
                            .flex()
                            .items_center()
                            .gap(px(6.))
                            .when(sel, |d| d.bg(theme::hover_bg()))
                            .text_size(px(11.5))
                            .font_family("Menlo")
                            .text_color(theme::foreground())
                            .child(f.path.clone())
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.panel.git_selected_file = Some(path.clone());
                                cx.notify();
                            })),
                    );
                }
                let mut diff_col = div().id("rpt-gdiff").flex_1().min_h_0().overflow_y_scroll().p(px(8.)).flex().flex_col().font_family("Menlo").text_size(px(11.)).line_height(px(16.));
                if let Some(sel) = self.panel.git_selected_file.as_ref().and_then(|p| self.panel.git_files.iter().find(|f| &f.path == p)) {
                    for line in sel.patch.split('\n').take(500) {
                        let fg: Hsla = if line.starts_with('+') && !line.starts_with("+++") { rgba(0x15803dff).into() }
                            else if line.starts_with('-') && !line.starts_with("---") { rgba(0xb91c1cff).into() }
                            else if line.starts_with("@@") { rgba(0x2563ebff).into() }
                            else { theme::foreground() };
                        let bg: Option<Hsla> = if line.starts_with('+') && !line.starts_with("+++") { Some(rgba(0xdcfce7ff).into()) }
                            else if line.starts_with('-') && !line.starts_with("---") { Some(rgba(0xfee2e2ff).into()) } else { None };
                        let mut r = div().px(px(4.)).text_color(fg).child(line.to_string());
                        if let Some(b) = bg { r = r.bg(b); }
                        diff_col = diff_col.child(r);
                    }
                }
                div().w_full().flex_1().min_h_0().flex().flex_col().child(files_col).child(diff_col).into_any_element()
            }
        };

        div().w(px(380.)).h_full().flex_shrink_0().bg(theme::background()).border_l_1().border_color(theme::border_soft()).flex().flex_col().child(bar).child(body).into_any_element()
    }

    fn refresh_git_if_empty(&mut self, _cx: &mut Context<Self>) {
        if self.panel.git_files.is_empty() && self.panel.root_cwd != "" {
            let cwd = self.panel.root_cwd.clone();
            if let Some(b) = &self.bridge {
                let rx = b.invoke("git_status", json!({ "cwd": cwd }));
                self.enqueue(rx, InvokeTag::GitStatus);
            }
        }
    }

    fn toggle_terminal(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.terminal_open = !self.terminal_open;
        if self.terminal_open {
            self.ensure_terminal(cx);
            if let Some(t) = self.terminal_view.clone() {
                let fh = t.read(cx).focus.clone();
                window.focus(&fh, cx);
            }
        }
        cx.notify();
    }

    fn ensure_terminal(&mut self, cx: &mut Context<Self>) {
        if self.terminal_view.is_some() { return; }
        let cwd = self.store.active_thread().map(|t| t.cwd.clone()).filter(|s| !s.is_empty()).unwrap_or_else(|| home_dir().to_string_lossy().to_string());
        self.terminal_channel_id = format!("ch-pty-{}", new_uuid());
        self.terminal_id = format!("pty-{}", new_uuid());
        let ch_id_w = self.terminal_channel_id.clone();
        let term_id_w = self.terminal_id.clone();
        let term = cx.new(|cx| Terminal::new_remote(cwd.clone(), cx));
        if let Some(b) = &self.bridge {
            let sender = b.sender();
            let pw = term_id_w.clone();
            let pr = term_id_w.clone();
            let s2 = sender.clone();
            term.update(cx, |t, _| {
                t.on_input = Some(Arc::new(move |bytes: &[u8]| {
                    sender.invoke("pty_write", json!({ "id": pw, "data": String::from_utf8_lossy(bytes) }));
                }));
                t.on_resize = Some(Arc::new(move |c: u16, r: u16| {
                    s2.invoke("pty_resize", json!({ "id": pr, "cols": c, "rows": r }));
                }));
            });
            b.invoke("pty_open", json!({ "id": term_id_w, "cwd": cwd, "cols": 80, "rows": 24, "onData": { "__ch__": ch_id_w } }));
        }
        self.terminal_view = Some(term);
    }
}

impl Focusable for KovaApp {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl Render for KovaApp {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl gpui::IntoElement {
        let active = self.store.active_thread();
        let messages = active.map(|t| t.render_messages()).unwrap_or_default();
        let running = active.map(|t| t.running).unwrap_or(false);
        let has_questions = active.map(|t| !t.questions.is_empty()).unwrap_or(false);

        // 主区中央：空态显示简洁 monocode 式欢迎标题（不模仿桌面版的胶囊，干净原生即可）；
        // 有消息则渲染消息流。
        let main_body: gpui::AnyElement = if self.booting && self.store.sessions.is_empty() {
            div()
                .flex_1()
                .flex()
                .items_center()
                .justify_center()
                .text_size(px(13.))
                .text_color(theme::muted_foreground())
                .child("正在启动本地 Agent 后端…")
                .into_any_element()
        } else if let Some(err) = &self.boot_error {
            div()
                .flex_1()
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .gap(px(8.))
                .child(div().text_size(px(14.)).text_color(rgba(0xdc2626ff)).child("无法连接本地 Agent 后端"))
                .child(div().max_w(px(560.)).text_size(px(12.)).text_color(theme::muted_foreground()).child(err.clone()))
                .into_any_element()
        } else if messages.is_empty() {
            let cwd_hint = active.map(|t| if t.cwd.is_empty() { "未绑定项目目录".to_string() } else { t.cwd.clone() }).unwrap_or_default();
            div()
                .flex_1()
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .gap(px(10.))
                .child(div().text_size(px(24.)).font_weight(gpui::FontWeight::SEMIBOLD).text_color(theme::foreground()).child("有什么需要处理的？"))
                .child(div().text_size(px(13.)).text_color(theme::muted_foreground()).child(format!("输入消息开始对话 · 工作目录：{cwd_hint}")))
                .into_any_element()
        } else {
            div()
                .id("v3-msg-scroll")
                .flex_1()
                .min_h_0()
                .w_full()
                .overflow_y_scroll()
                .track_scroll(&self.scroll_handle)
                .flex()
                .flex_col()
                .items_center()
                .child(self.render_transcript(&messages, running, cx))
                .into_any_element()
        };

        // 排队条与审批 / 提问区：
        // 桌面版规则：有 Question 提问时独占 composer 位置（不显示输入框）；审批卡显示在 composer 上方。
        let mut bottom_stack = div().w_full().flex().flex_col().items_center();

        // 状态通知条（重试 / 目标 / 上下文压缩 / 错误）
        if let Some(t) = self.store.active_thread() {
            if let Some(retry) = &t.retry_text {
                bottom_stack = bottom_stack.child(
                    div().w_full().max_w(px(840.)).mb(px(6.)).px(px(10.)).py(px(4.)).rounded(px(6.)).bg(theme::muted()).text_size(px(12.)).text_color(theme::muted_foreground()).child(retry.clone()),
                );
            }
            if let Some(goal) = &t.goal {
                bottom_stack = bottom_stack.child(
                    div().w_full().max_w(px(840.)).mb(px(6.)).px(px(10.)).py(px(5.)).rounded(px(6.)).bg(rgba(0xeff6ffff)).text_size(px(12.)).text_color(theme::primary()).child(format!("目标：{}", first_chars(&goal.objective, 120))),
                );
            }
            if t.compaction_active {
                bottom_stack = bottom_stack.child(
                    div().w_full().max_w(px(840.)).mb(px(6.)).px(px(10.)).py(px(4.)).text_size(px(12.)).text_color(theme::muted_foreground()).child("正在压缩上下文…"),
                );
            }
            if let Some(err) = &t.last_error {
                bottom_stack = bottom_stack.child(
                    div().w_full().max_w(px(840.)).mb(px(6.)).px(px(12.)).py(px(6.)).rounded(px(8.)).bg(rgba(0xfee2e2ff)).text_size(px(12.)).text_color(rgba(0xb91c1cff)).child(err.clone()),
                );
            }
        }

        // 队列条
        if let Some(qb) = self.render_queue_bar(cx) {
            bottom_stack = bottom_stack.child(qb);
        }

        // 权限审批卡 / plan_exit 审批卡
        for card in self.render_approval_cards(cx) {
            bottom_stack = bottom_stack.child(card);
        }

        if let Some(qcard) = self.render_question_card(cx) {
            // Question 卡独占 composer 位置
            bottom_stack = bottom_stack.child(qcard);
        } else {
            bottom_stack = bottom_stack.child(self.render_composer(cx));
        }

        let mut chat_col = div()
            .flex_1()
            .min_w_0()
            .h_full()
            .bg(theme::background())
            .flex()
            .flex_col()
            .child(self.render_header(cx))
            .child(main_body);

        if !self.status_message.is_empty() && self.bridge.is_some() {
            chat_col = chat_col.child(
                div().w_full().px(px(16.)).py(px(2.)).text_size(px(11.)).text_color(theme::muted_foreground()).child(self.status_message.clone()),
            );
        }
        chat_col = chat_col.child(bottom_stack);

        if self.terminal_open {
            if let Some(t) = &self.terminal_view {
                chat_col = chat_col.child(
                    div().w_full().h(px(220.)).flex_shrink_0().border_t_1().border_color(theme::border()).bg(rgba(0x171717ff)).child(t.clone()),
                );
            }
        }

        let mut root = div()
            .size_full()
            .flex()
            .bg(theme::background())
            .text_color(theme::foreground())
            .font_family("PingFang SC")
            .track_focus(&self.focus)
            .on_key_down(cx.listener(Self::on_key_down))
            .child(self.render_sidebar(cx))
            .child(chat_col);

        if self.right_panel_open {
            root = root.child(self.render_right_panel_v3(cx));
        }

        root
    }
}

// ======================== 小型纯函数组件与工具 ========================

fn icon_btn(id: &str, svg_icon: gpui::Svg, cx: &mut Context<KovaApp>, f: impl Fn(&mut KovaApp, &mut Window, &mut Context<KovaApp>) + 'static) -> gpui::Stateful<gpui::Div> {
    div()
        .id(SharedString::from(id.to_string()))
        .size(px(30.))
        .rounded(px(7.))
        .cursor_pointer()
        .flex()
        .items_center()
        .justify_center()
        .hover(|h| h.bg(theme::hover_bg()))
        .child(svg_icon)
        .on_click(cx.listener(move |this, _, w, cx| f(this, w, cx)))
}

fn menu_item(label: &'static str, cx: &mut Context<KovaApp>, f: impl Fn(&mut KovaApp, &mut Context<KovaApp>) + 'static) -> gpui::Stateful<gpui::Div> {
    div()
        .id(SharedString::from(format!("mi-{label}")))
        .w_full()
        .h(px(28.))
        .px(px(10.))
        .rounded(px(6.))
        .cursor_pointer()
        .flex()
        .items_center()
        .hover(|h| h.bg(theme::hover_bg()))
        .text_size(px(12.5))
        .text_color(theme::foreground())
        .child(label)
        .on_click(cx.listener(move |this, _, _, cx| f(this, cx)))
}

fn user_bubble(text: &str) -> gpui::AnyElement {
    div()
        .w_full()
        .flex()
        .justify_end()
        .child(
            div()
                .max_w(px(640.))
                .px(px(14.))
                .py(px(8.))
                .rounded(px(12.))
                .bg(theme::muted())
                .text_size(px(14.5))
                .line_height(px(22.))
                .text_color(theme::foreground())
                .child(text.to_string()),
        )
        .into_any_element()
}

fn dropdown_panel() -> gpui::Stateful<gpui::Div> {
    div()
        .id(SharedString::from(format!("ddp-{}", new_uuid())))
        .w(px(240.))
        .rounded(px(10.))
        .border_1()
        .border_color(theme::border_soft())
        .bg(theme::floating_fill())
        .shadow(theme::shadow())
        .p(px(4.))
        .flex()
        .flex_col()
        .gap(px(1.))
}

fn btn_primary(id: &str, label: &'static str, cx: &mut Context<KovaApp>, f: impl Fn(&mut KovaApp, &mut Context<KovaApp>) + 'static) -> gpui::Stateful<gpui::Div> {
    div()
        .id(SharedString::from(id.to_string()))
        .h(px(30.))
        .px(px(13.))
        .rounded(px(8.))
        .cursor_pointer()
        .bg(theme::primary())
        .text_color(theme::primary_foreground())
        .text_size(px(12.5))
        .font_weight(gpui::FontWeight::MEDIUM)
        .flex()
        .items_center()
        .child(label)
        .on_click(cx.listener(move |this, _, _, cx| f(this, cx)))
}

fn btn_outline(id: &str, label: &'static str, cx: &mut Context<KovaApp>, f: impl Fn(&mut KovaApp, &mut Context<KovaApp>) + 'static) -> gpui::Stateful<gpui::Div> {
    div()
        .id(SharedString::from(id.to_string()))
        .h(px(30.))
        .px(px(12.))
        .rounded(px(8.))
        .cursor_pointer()
        .bg(theme::background())
        .border_1()
        .border_color(theme::border())
        .text_color(theme::foreground())
        .text_size(px(12.5))
        .flex()
        .items_center()
        .hover(|h| h.bg(theme::muted()))
        .child(label)
        .on_click(cx.listener(move |this, _, _, cx| f(this, cx)))
}

fn group_label(label: &str, cx: &mut Context<KovaApp>, group_key: &str) -> gpui::AnyElement {
    let gk = group_key.to_string();
    div()
        .id(SharedString::from(format!("gl-{gk}")))
        .w_full()
        .h(px(26.))
        .px(px(10.))
        .flex()
        .items_center()
        .justify_between()
        .cursor_pointer()
        .text_size(px(12.))
        .text_color(theme::muted_foreground())
        .child(label.to_string())
        .child(icons::with_color(icons::ChevronDown(), theme::muted_foreground(), 11.))
        .on_click(cx.listener(move |this, _, _, cx| {
            if this.collapsed_groups.contains(&gk) { this.collapsed_groups.remove(&gk); } else { this.collapsed_groups.insert(gk.clone()); }
            cx.notify();
        }))
        .into_any_element()
}

fn proj_group_header(label: &str, count: usize, open: bool, group_key: &str, cx: &mut Context<KovaApp>) -> gpui::AnyElement {
    let gk = group_key.to_string();
    let text = format!("{label} ({count})");
    div()
        .id(SharedString::from(format!("pg-{gk}")))
        .w_full()
        .h(px(28.))
        .pl(px(10.))
        .pr(px(8.))
        .flex()
        .items_center()
        .justify_between()
        .cursor_pointer()
        .child(
            div().flex().items_center().gap(px(5.))
                .child(icons::with_color(icons::FolderClosed(), theme::muted_foreground(), 12.))
                .child(div().text_size(px(12.)).text_color(theme::muted_foreground()).child(text)),
        )
        .child(icons::with_color(if open { icons::ChevronDown() } else { icons::ChevronRight() }, theme::muted_foreground(), 11.))
        .on_click(cx.listener(move |this, _, _, cx| {
            if this.collapsed_groups.contains(&gk) { this.collapsed_groups.remove(&gk); } else { this.collapsed_groups.insert(gk.clone()); }
            cx.notify();
        }))
        .into_any_element()
}

fn panel_tab(label: &'static str, active: bool, id: &str, cx: &mut Context<KovaApp>, f: impl Fn(&mut KovaApp, &mut Context<KovaApp>) + 'static) -> gpui::Stateful<gpui::Div> {
    div()
        .id(SharedString::from(id.to_string()))
        .h(px(26.))
        .px(px(9.))
        .rounded(px(6.))
        .cursor_pointer()
        .flex()
        .items_center()
        .when(active, |d| d.bg(theme::muted()))
        .hover(|h| h.bg(theme::hover_bg()))
        .text_size(px(12.))
        .text_color(if active { theme::foreground() } else { theme::muted_foreground() })
        .child(label)
        .on_click(cx.listener(move |this, _, _, cx| f(this, cx)))
}

fn tool_line_label(name: &str, input: &Value) -> (String, String, bool) {
    let lower = name.to_lowercase();
    let (label, detail, mono): (String, String, bool) = match lower.as_str() {
        "read" => ("读取".to_string(), input.get("file_path").or_else(|| input.get("path")).and_then(Value::as_str).unwrap_or("").to_string(), true),
        "write" => ("写入".to_string(), input.get("file_path").or_else(|| input.get("path")).and_then(Value::as_str).unwrap_or("").to_string(), true),
        "edit" | "multiedit" => ("编辑".to_string(), input.get("file_path").or_else(|| input.get("path")).and_then(Value::as_str).unwrap_or("").to_string(), true),
        "bash" => ("执行".to_string(), input.get("command").and_then(Value::as_str).unwrap_or("").to_string(), true),
        "glob" | "grep" => ("检索".to_string(), input.get("pattern").and_then(Value::as_str).unwrap_or("").to_string(), true),
        _ => (name.to_string(), compact_json(input, 90), false),
    };
    (label.to_string(), detail, mono)
}

fn compact_json(v: &Value, max: usize) -> String {
    let s = match v {
        Value::String(s) => s.clone(),
        other => serde_json::to_string(other).unwrap_or_default(),
    };
    first_chars(&s, max)
}

fn value_to_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Object(_) => {
            if let Some(t) = v.get("text").and_then(Value::as_str) { return t.to_string(); }
            if let Some(t) = v.get("content").and_then(Value::as_str) { return t.to_string(); }
            v.to_string()
        }
        _ => v.to_string(),
    }
}

fn first_chars(s: &str, max: usize) -> String {
    let count = s.chars().count();
    if count <= max { return s.to_string(); }
    format!("{}…", s.chars().take(max).collect::<String>())
}

fn parse_loose(v: &Value) -> Value {
    if let Some(s) = v.as_str() {
        if let Ok(inner) = serde_json::from_str::<Value>(s) { return inner; }
    }
    v.clone()
}

fn escape_script(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"").chars().take(300).collect()
}
