use crate::bridge::{spawn_or_connect, BridgeConfig, BridgeEvent, BridgeHandle, InvokeReceiver};
use crate::chat_state::{parse_loose, Block, ChatMessage, ChatState};
use crate::icons;
use crate::input::{self, Input, Submitted};
use crate::markdown_view::render_markdown;
use crate::panel_state::{PanelState, PanelTabKind};
use crate::syntax::{highlight, HighlightRequest};
use crate::terminal::{self, Terminal};
use crate::theme;
use gpui::{
    div, prelude::*, px, rgba, rgb, Hsla, ScrollHandle, SharedString, Subscription, Window,
};
use gpui::{App, Context, Entity, FocusHandle, Focusable};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

fn home_dir() -> PathBuf {
    PathBuf::from(std::env::var_os("HOME").unwrap_or_else(|| "/tmp".into()))
}

fn find_node_bin() -> String {
    if let Ok(v) = std::env::var("KOVA_NODE_BIN") {
        if !v.is_empty() {
            return v;
        }
    }
    for candidate in [
        home_dir().join(".nvm/versions/node/v22.22.0/bin/node"),
        PathBuf::from("/opt/homebrew/bin/node"),
        PathBuf::from("/usr/local/bin/node"),
    ] {
        if candidate.exists() {
            return candidate.to_string_lossy().to_string();
        }
    }
    "node".into()
}

fn find_host_bundle() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("KOVA_HOST_BUNDLE") {
        let pb = PathBuf::from(p);
        if pb.exists() {
            return Some(pb);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        let mut cur = exe.parent().map(PathBuf::from);
        while let Some(dir) = cur {
            let cand = dir.join("apps/native-host/dist/main-native.cjs");
            if cand.exists() {
                return Some(cand);
            }
            cur = dir.parent().map(PathBuf::from);
        }
    }
    let default = PathBuf::from(
        "/Users/herther/Desktop/kova-electron-worktrees/gpui-native/apps/native-host/dist/main-native.cjs",
    );
    if default.exists() {
        return Some(default);
    }
    None
}

static INSTANCES: std::sync::OnceLock<
    std::sync::Mutex<Vec<gpui::WeakEntity<KovaApp>>>,
> = std::sync::OnceLock::new();
pub fn instances_registry() -> &'static std::sync::Mutex<Vec<gpui::WeakEntity<KovaApp>>> {
    INSTANCES.get_or_init(|| std::sync::Mutex::new(Vec::new()))
}

#[derive(Clone, Debug)]
struct ModelOption {
    provider: String,
    model_id: String,
    label: String,
}

struct PendingInvoke {
    receiver: InvokeReceiver,
    tag: InvokeTag,
}

enum InvokeTag {
    ListSessions,
    History(String),
    ListModels,
    NewSession,
    SendPrompt,
    ApprovalDone(String),
    ContextInfo,
    GitBranch,
    GitStatus,
    GitDiff,
    FsDir(String),
    FsRead(String),
    DeleteSession,
    RenameDone,
    Generic(String),
}

/// 顶栏右侧弹出菜单类型
#[derive(Clone, Copy, PartialEq, Eq)]
enum OpenMenu {
    None,
    PanelPlus,
    Permission,
    Model,
    SessionHeader,
    Plus,
    Workspace,
}

pub struct KovaApp {
    focus: FocusHandle,
    bridge: Option<BridgeHandle>,
    bridge_boot_rx: Option<std::sync::mpsc::Receiver<anyhow::Result<BridgeHandle>>>,
    bridge_error: Option<String>,
    booting: bool,
    state: ChatState,
    panel: PanelState,
    search_input: Entity<Input>,
    search_mode: bool,
    composer_input: Entity<Input>,
    terminal_view: Option<Entity<Terminal>>,
    terminal_open: bool,
    terminal_channel_id: String,
    terminal_id: String,
    pending: Vec<PendingInvoke>,
    pending_draft_send: Option<String>,
    subscriptions: Vec<Subscription>,
    models: Vec<ModelOption>,
    open_menu: OpenMenu,
    scroll_handle: ScrollHandle,
    sidebar_collapsed: bool,
    right_panel_open: bool,
    right_panel_tab: usize, // 0: 文件, 1: Git, 2: 浏览器(占位)
    sidebar_tab_activity: bool,
    collapsed_groups: std::collections::HashSet<String>,
    expanded_tools: std::collections::HashSet<String>,
    show_all_processes: std::collections::HashSet<usize>,
    sidebar_width: f32,
    open_menu_anchor: (f32, f32),
    status_line: String,
    branch_name: String,
    git_changed_count: usize,
    git_files: Vec<String>,
    turn_started_at: Option<Instant>,
    app_mode: String,
    is_new_draft: bool,
    selected_file_cwd: String,
    greeting: String,
    tick: usize,
    search_query: String,
    last_turn_secs: u64,
}

impl KovaApp {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let search_input = cx.new(|cx| Input::search(cx));
        let composer_input = cx.new(|cx| {
            let mut i = Input::session_composer(cx);
            i.set_placeholder("输入任务指令 @引用智能体或资料库文件，/打开指令菜单", cx);
            i.set_min_height(24.);
            i.set_max_height(192.);
            i
        });
        terminal::bind(cx);
        input::bind(cx);

        let sub = cx.subscribe_in(&composer_input, window, |this, input, _: &Submitted, _window, cx| {
            this.send_from_composer(input, cx);
        });
        let sub2 = cx.subscribe(&search_input, |this, input, _: &crate::input::Changed, cx| {
            let q = input.read(cx).text();
            this.search_query = q;
            cx.notify();
        });

        // 本地时间算时段问候（对齐 chat.greeting.*）
        let hour = local_hour();
        let greet = if (5..11).contains(&hour) {
            "早上好，我是Kova"
        } else if (11..13).contains(&hour) {
            "中午好，我是Kova"
        } else if (13..18).contains(&hour) {
            "下午好，我是Kova"
        } else if (18..22).contains(&hour) {
            "晚上好，我是Kova"
        } else {
            "夜深了，我是Kova"
        };

        let mut app = Self {
            focus: cx.focus_handle(),
            bridge: None,
            bridge_boot_rx: None,
            bridge_error: None,
            booting: true,
            panel: PanelState::new(),
            state: ChatState {
                mode: "agent".into(),
                approval_level: "ask".into(),
                ..Default::default()
            },
            search_input,
            search_mode: false,
            composer_input,
            terminal_view: None,
            terminal_open: false,
            terminal_channel_id: String::new(),
            terminal_id: String::new(),
            pending: Vec::new(),
            pending_draft_send: None,
            subscriptions: vec![sub, sub2],
            models: Vec::new(),
            open_menu: OpenMenu::None,
            scroll_handle: ScrollHandle::new(),
            sidebar_collapsed: false,
            right_panel_open: false,
            right_panel_tab: 0,
            sidebar_tab_activity: false,
            collapsed_groups: std::collections::HashSet::new(),
            expanded_tools: std::collections::HashSet::new(),
            show_all_processes: std::collections::HashSet::new(),
            sidebar_width: 292.,
            open_menu_anchor: (0., 0.),
            status_line: "正在启动本地宿主…".into(),
            branch_name: String::new(),
            git_changed_count: 0,
            git_files: Vec::new(),
            turn_started_at: None,
            app_mode: "code".into(),
            is_new_draft: true,
            selected_file_cwd: String::new(),
            greeting: greet.to_string(),
            tick: 0,
            search_query: String::new(),
            last_turn_secs: 0,
        };
        if let Ok(mode) = std::env::var("KOVA_RIGHT_PANEL") {
            app.right_panel_open = true;
            app.panel.open_tabs = vec![PanelTabKind::Git, PanelTabKind::Files];
            match mode.as_str() {
                "git" => { app.panel.active_tab = PanelTabKind::Git; }
                _ => { app.panel.active_tab = PanelTabKind::Files; }
            }
        }
        window.focus(&app.composer_input.read(cx).focus_handle(cx), cx);
        app.start_backend_async();
        app.spawn_pump(cx);
        app
    }

    // ======================== 后端异步拉起与消息泵 ========================

    fn start_backend_async(&mut self) {
        if self.bridge_boot_rx.is_some() || self.bridge.is_some() {
            return;
        }
        self.booting = true;
        self.bridge_error = None;
        let (tx, rx) = std::sync::mpsc::channel();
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
            let res = spawn_or_connect(cfg);
            let _ = tx.send(res);
        });
        self.bridge_boot_rx = Some(rx);
    }

    pub fn shutdown_bridge(&mut self) {
        if let Some(b) = self.bridge.take() {
            b.shutdown();
        }
    }

    fn spawn_pump(&mut self, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_millis(30)).await;
                if this.update(cx, |this, cx| this.pump_once(cx)).is_err() {
                    break;
                }
            }
        })
        .detach();
    }

    fn pump_once(&mut self, cx: &mut Context<Self>) {
        self.tick += 1;

        // 检查后台后端启动结果
        if let Some(rx) = &self.bridge_boot_rx {
            match rx.try_recv() {
                Ok(Ok(handle)) => {
                    self.bridge_boot_rx = None;
                    self.bridge = Some(handle);
                    self.booting = false;
                    self.status_line.clear();
                    self.request_sessions();
                    self.request_models();
                    // 启动时不自动选会话，进入 Electron 同款「新对话欢迎页」（与桌面版启动默认页一致）；
                    // 若环境变量指定了会话索引则选中
                    if let Ok(idx) = std::env::var("KOVA_START_SESSION_INDEX") {
                        if let Ok(i) = idx.parse::<usize>() {
                            self.select_session_by_index(i, cx);
                        }
                    }
                }
                Ok(Err(e)) => {
                    self.bridge_boot_rx = None;
                    self.booting = false;
                    let msg = format!("{e:#}");
                    self.status_line = format!("后端连接失败：{msg}");
                    self.bridge_error = Some(msg);
                }
                Err(std::sync::mpsc::TryRecvError::Empty) => {}
                Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                    self.bridge_boot_rx = None;
                    self.booting = false;
                    self.status_line = "后端启动线程异常退出".into();
                }
            }
        }

        let events: Vec<BridgeEvent> = if let Some(b) = &self.bridge {
            b.event_rx.try_iter().take(3000).collect()
        } else {
            Vec::new()
        };
        let mut dirty = false;
        let mut sessions_dirty = false;

        for ev in events {
            match ev {
                BridgeEvent::Connected => {
                    dirty = true;
                }
                BridgeEvent::Disconnected(msg) => {
                    self.state.running = false;
                    self.status_line = format!("连接断开：{msg}");
                    dirty = true;
                }
                BridgeEvent::KovaEvent { event, payload } => {
                    if event == "pi-chunk-batch" {
                        if let Some(lines) = payload.as_array() {
                            for wire in lines {
                                if let Some(l) = wire.get("l").and_then(Value::as_str) {
                                    if self.state.apply_wire_line(l) {
                                        dirty = true;
                                    }
                                    if l.contains("sessions_changed") {
                                        sessions_dirty = true;
                                    }
                                }
                            }
                        }
                    } else if event == "pi-exit" {
                        self.state.running = false;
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
                                        let bytes: Vec<u8> = arr
                                            .iter()
                                            .filter_map(|v| v.as_u64().map(|n| n as u8))
                                            .collect();
                                        t.feed(&bytes, cx);
                                    }
                                }
                            });
                        }
                    }
                }
                BridgeEvent::UiRequest { ui_req_id, kind, payload } => {
                    self.handle_ui_request(&ui_req_id, &kind, &payload);
                }
                BridgeEvent::RawIpc { .. } => {}
            }
        }

        // 当前流式轮若刚结束，补拉历史以对齐 toolResult 配对与折叠过程
        if self.state.running && self.turn_started_at.is_none() {
            self.turn_started_at = Some(Instant::now());
        }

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

        if sessions_dirty && self.tick % 50 == 0 {
            self.request_sessions();
        }

        if self.state.running {
            self.scroll_handle.scroll_to_bottom();
        }
        if dirty {
            cx.notify();
        }
    }

    fn on_invoke_done(&mut self, tag: InvokeTag, res: Result<Value, String>, cx: &mut Context<Self>) {
        match tag {
            InvokeTag::ListSessions => {
                if let Ok(v) = res {
                    self.state.apply_sessions(&v);
                    if !self.bridge_error.is_none() && self.bridge.is_some() {
                        self.bridge_error = None;
                    }
                    if self.state.active_session_id.is_none() {
                        if let Ok(idx) = std::env::var("KOVA_START_SESSION_INDEX") {
                            if let Ok(i) = idx.parse::<usize>() {
                                self.select_session_by_index(i, cx);
                            }
                        }
                    }
                }
            }
            InvokeTag::History(expected_sid) => {
                if let Ok(path) = std::env::var("KOVA_AUTO_OPEN_FILE") {
                    if std::env::var("KOVA_AUTO_OPEN_DONE").is_err() {
                        unsafe { std::env::set_var("KOVA_AUTO_OPEN_DONE", "1"); }
                        self.open_file_preview(&path, cx);
                    }
                }
                if self.state.active_session_id.as_deref() == Some(&expected_sid) {
                    if let Ok(v) = res {
                        self.state.apply_history(&v);
                        self.is_new_draft = false;
                        self.scroll_handle.scroll_to_bottom();
                        self.scroll_handle.scroll_to_bottom();
                    }
                }
            }
            InvokeTag::ListModels => {
                if let Ok(v) = res {
                    let obj = parse_loose(&v);
                    let mut models = Vec::new();
                    if let Some(arr) = obj.get("models").and_then(Value::as_array) {
                        for m in arr {
                            if m.get("authed").and_then(Value::as_bool).unwrap_or(false) == false
                                || m.get("enabled").and_then(Value::as_bool) == Some(false)
                            {
                                continue;
                            }
                            let provider = m.get("provider").and_then(Value::as_str).unwrap_or("");
                            let model_id = m.get("id").and_then(Value::as_str).unwrap_or("");
                            if provider.is_empty() || model_id.is_empty() {
                                continue;
                            }
                            let name = m.get("name").and_then(Value::as_str).unwrap_or(model_id);
                            models.push(ModelOption {
                                provider: provider.to_string(),
                                model_id: model_id.to_string(),
                                label: name.to_string(),
                            });
                        }
                    }
                    if self.state.model_label.is_empty() {
                        if let Some(m) = models.first() {
                            self.state.model_label = format!("{} / {}", m.provider, m.model_id);
                        }
                    }
                    self.models = models;
                }
            }
            InvokeTag::NewSession => {
                if let Ok(v) = res {
                    let obj = parse_loose(&v);
                    let sid = obj
                        .get("sessionId")
                        .and_then(Value::as_str)
                        .or_else(|| obj.get("threadId").and_then(Value::as_str))
                        .unwrap_or("")
                        .to_string();
                    if !sid.is_empty() {
                        self.select_session(&sid, cx);
                        if let Some(draft) = self.pending_draft_send.take() {
                            self.send_text(draft, cx);
                        }
                    }
                }
            }
            InvokeTag::SendPrompt => {
                if let Err(e) = res {
                    self.state.running = false;
                    self.state.last_error = Some(format!("发送失败：{e}"));
                }
            }
            InvokeTag::ApprovalDone(_) => {}
            InvokeTag::ContextInfo => {
                if let Ok(v) = res {
                    let obj = parse_loose(&v);
                    self.state.apply_wire_line(&obj.to_string());
                }
            }
            InvokeTag::GitBranch => {
                if let Ok(v) = res {
                    let obj = parse_loose(&v);
                    let b = obj.get("branch").or_else(|| obj.get("current")).and_then(Value::as_str).unwrap_or("");
                    if !b.is_empty() { self.branch_name = b.to_string(); }
                    self.panel.git_branch = self.branch_name.clone();
                }
            }
            InvokeTag::GitStatus => {
                if let Ok(v) = res {
                    self.panel.apply_git_status(&v);
                    self.git_changed_count = self.panel.git_dirty_count;
                    self.git_files = self.panel.git_files.iter().map(|f| f.path.clone()).take(100).collect();
                    self.branch_name = self.panel.git_branch.clone();
                    if self.panel.open_tabs.contains(&PanelTabKind::Git) {
                        self.request_git_data();
                    }
                }
            }
            InvokeTag::GitDiff => {
                if let Ok(v) = res { self.panel.apply_git_diff(&v); }
            }
            InvokeTag::FsDir(dir_rel) => {
                if let Ok(v) = res { self.panel.apply_dir_listing(&dir_rel, &v); }
                else { self.panel.loading_dirs.remove(&dir_rel); }
            }
            InvokeTag::FsRead(rel) => {
                if let Ok(v) = res { self.panel.apply_file_content(&rel, &v); }
            }
            InvokeTag::DeleteSession => {
                self.request_sessions();
            }
            InvokeTag::RenameDone => {
                self.request_sessions();
            }
            InvokeTag::Generic(_) => {}
        }

        if !self.state.running {
            let was_running = self.turn_started_at.is_some();
            if let Some(start) = self.turn_started_at.take() {
                self.last_turn_secs = start.elapsed().as_secs().max(1);
            }
            if was_running {
                // 一轮结束：重拉历史把工具输出与折叠关系对齐
                if let (Some(b), Some(sid)) = (&self.bridge, self.state.active_session_id.clone()) {
                    let rx = b.invoke_pi(json!({ "type": "get_history", "sessionId": sid }));
                    self.pending.push(PendingInvoke { receiver: rx, tag: InvokeTag::History(sid) });
                }
            }
        }
    }

    fn handle_ui_request(&mut self, ui_req_id: &str, kind: &str, payload: &Value) {
        let response = match kind {
            "dialog_open" => {
                let is_dir = payload
                    .get("properties")
                    .and_then(Value::as_array)
                    .map(|arr| arr.iter().any(|v| v.as_str() == Some("openDirectory")))
                    .unwrap_or(false);
                let script = if is_dir {
                    "POSIX path of (choose folder with prompt \"选择工作目录\")"
                } else {
                    "POSIX path of (choose file with prompt \"选择文件\")"
                };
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
        if let Some(b) = &self.bridge {
            b.reply_ui(ui_req_id, response);
        }
    }

    // ======================== 业务动作 ========================

    fn request_sessions(&mut self) {
        if let Some(b) = &self.bridge {
            let rx = b.invoke_pi(json!({ "type": "list_sessions", "limit": 300 }));
            self.pending.push(PendingInvoke { receiver: rx, tag: InvokeTag::ListSessions });
        }
    }

    fn request_models(&mut self) {
        if let Some(b) = &self.bridge {
            let rx = b.invoke_pi(json!({ "type": "list_models" }));
            self.pending.push(PendingInvoke { receiver: rx, tag: InvokeTag::ListModels });
        }
    }

    fn effective_cwd(&self) -> String {
        if !self.state.cwd.is_empty() { self.state.cwd.clone() }
        else if !self.selected_file_cwd.is_empty() { self.selected_file_cwd.clone() }
        else { home_dir().to_string_lossy().to_string() }
    }

    fn request_dir_listing(&mut self, rel_dir: &str) {
        if self.panel.loading_dirs.contains(rel_dir) {
            return;
        }
        let cwd = if self.panel.root_cwd.is_empty() { self.effective_cwd() } else { self.panel.root_cwd.clone() };
        if self.panel.root_cwd.is_empty() {
            self.panel.reset_root(cwd.clone());
        }
        if self.panel.dirs.contains_key(rel_dir) {
            return;
        }
        self.panel.loading_dirs.insert(rel_dir.to_string());
        if let Some(b) = &self.bridge {
            let rx = b.invoke("fs_list_dir", json!({ "cwd": cwd, "dir": rel_dir }));
            self.pending.push(PendingInvoke { receiver: rx, tag: InvokeTag::FsDir(rel_dir.to_string()) });
        }
    }

    fn toggle_tree_dir(&mut self, rel: &str, cx: &mut Context<Self>) {
        if self.panel.expanded_dirs.contains(rel) {
            self.panel.expanded_dirs.remove(rel);
        } else {
            self.panel.expanded_dirs.insert(rel.to_string());
            self.request_dir_listing(rel);
        }
        cx.notify();
    }

    fn open_file_preview(&mut self, rel: &str, cx: &mut Context<Self>) {
        let cwd = if self.panel.root_cwd.is_empty() { self.effective_cwd() } else { self.panel.root_cwd.clone() };
        self.panel.selected_file = Some(rel.to_string());
        self.panel.open_tab(PanelTabKind::Preview);
        self.panel.preview = Some(crate::panel_state::FilePreview {
            rel_path: rel.to_string(),
            content: String::new(),
            binary: false,
            truncated: false,
            loading: true,
        });
        if let Some(b) = &self.bridge {
            let rx = b.invoke("fs_read_file", json!({ "cwd": cwd, "path": rel }));
            self.pending.push(PendingInvoke { receiver: rx, tag: InvokeTag::FsRead(rel.to_string()) });
        }
        cx.notify();
    }

    fn open_git_diff(&mut self, path: &str, cx: &mut Context<Self>) {
        self.panel.git_selected_file = Some(path.to_string());
        cx.notify();
    }

    fn request_git_data(&mut self) {
        if self.panel.root_cwd.is_empty() {
            self.panel.reset_root(self.effective_cwd());
        }
        let cwd = if self.panel.root_cwd.is_empty() { self.effective_cwd() } else { self.panel.root_cwd.clone() };
        if let Some(b) = &self.bridge {
            let srx = b.invoke("git_status", json!({ "cwd": cwd }));
            self.pending.push(PendingInvoke { receiver: srx, tag: InvokeTag::GitStatus });
            let drx = b.invoke("git_diff", json!({ "cwd": cwd }));
            self.pending.push(PendingInvoke { receiver: drx, tag: InvokeTag::GitDiff });
        }
    }

    fn delete_session_by_id(&mut self, session_id: &str, cx: &mut Context<Self>) {
        if let Some(b) = &self.bridge {
            let rx = b.invoke_pi(json!({ "type": "delete_session", "sessionId": session_id }));
            self.pending.push(PendingInvoke { receiver: rx, tag: InvokeTag::DeleteSession });
        }
        if self.state.active_session_id.as_deref() == Some(session_id) {
            self.enter_new_chat(cx);
        }
        self.panel.session_menu_target = None;
        self.request_sessions();
        cx.notify();
    }

    fn select_session_by_index(&mut self, idx: usize, cx: &mut Context<Self>) {
        if let Some(s) = self.state.sessions.iter().filter(|s| !s.archived).nth(idx) {
            let sid = s.id.clone();
            self.select_session(&sid, cx);
        }
    }

    fn enter_new_chat(&mut self, cx: &mut Context<Self>) {
        self.state.active_session_id = None;
        self.state.messages.clear();
        self.state.approvals.clear();
        self.state.last_error = None;
        self.state.running = false;
        self.is_new_draft = true;
        self.open_menu = OpenMenu::None;
        cx.notify();
    }

    fn select_session(&mut self, session_id: &str, cx: &mut Context<Self>) {
        self.state.select_session(session_id);
        self.is_new_draft = false;
        self.open_menu = OpenMenu::None;
        self.branch_name.clear();
        self.panel.reset_root(self.state.cwd.clone());
        self.request_dir_listing("");
        if let Some(b) = &self.bridge {
            b.invoke("pi_watch_sessions", json!({ "sessions": [session_id] }));
            let rx = b.invoke_pi(json!({ "type": "get_history", "sessionId": session_id }));
            self.pending.push(PendingInvoke { receiver: rx, tag: InvokeTag::History(session_id.to_string()) });
            let crx = b.invoke_pi(json!({ "type": "context_info", "sessionId": session_id, "threadId": session_id }));
            self.pending.push(PendingInvoke { receiver: crx, tag: InvokeTag::ContextInfo });
        }
        self.refresh_git(cx);
        self.request_git_data();
        self.panel.open_tabs = vec![PanelTabKind::Git, PanelTabKind::Files];
        if self.right_panel_open {
            self.panel.active_tab = PanelTabKind::Git;
        }
        if let Ok(mode) = std::env::var("KOVA_RIGHT_PANEL") {
            self.right_panel_open = true;
            if !self.panel.open_tabs.contains(&PanelTabKind::Preview) && mode == "preview" {
                self.panel.open_tab(PanelTabKind::Preview);
            }
            match mode.as_str() {
                "git" => self.panel.active_tab = PanelTabKind::Git,
                "files" => self.panel.active_tab = PanelTabKind::Files,
                _ => {}
            }
        }
        self.scroll_handle.scroll_to_bottom();
        cx.notify();
    }

    fn refresh_git(&mut self, _cx: &mut Context<Self>) {
        let cwd = if !self.state.cwd.is_empty() {
            self.state.cwd.clone()
        } else {
            return;
        };
        if let Some(b) = &self.bridge {
            let brx = b.invoke("git_branches", json!({ "cwd": cwd }));
            self.pending.push(PendingInvoke { receiver: brx, tag: InvokeTag::GitBranch });
            let srx = b.invoke("git_status", json!({ "cwd": cwd }));
            self.pending.push(PendingInvoke { receiver: srx, tag: InvokeTag::GitStatus });
        }
    }

    fn create_new_session(&mut self, cx: &mut Context<Self>) {
        let cwd = if !self.selected_file_cwd.is_empty() {
            self.selected_file_cwd.clone()
        } else if !self.state.cwd.is_empty() {
            self.state.cwd.clone()
        } else {
            home_dir().to_string_lossy().to_string()
        };
        if let Some(b) = &self.bridge {
            let rx = b.invoke_pi(json!({ "type": "new_session", "cwd": cwd }));
            self.pending.push(PendingInvoke { receiver: rx, tag: InvokeTag::NewSession });
        }
    }

    fn send_from_composer(&mut self, input: &Entity<Input>, cx: &mut Context<Self>) {
        if let Some(text) = input.update(cx, |i, cx| i.take(cx)) {
            if !text.trim().is_empty() {
                self.send_text(text, cx);
            }
        }
    }

    fn send_text(&mut self, text: String, cx: &mut Context<Self>) {
        if self.bridge.is_none() {
            self.state.last_error = Some("本地宿主尚未连接，请稍候…".into());
            cx.notify();
            return;
        }
        let Some(session_id) = self.state.active_session_id.clone().filter(|_| !self.is_new_draft) else {
            self.pending_draft_send = Some(text);
            self.create_new_session(cx);
            return;
        };
        let cwd = if self.state.cwd.is_empty() {
            home_dir().to_string_lossy().to_string()
        } else {
            self.state.cwd.clone()
        };
        self.state.optimistic_user_message(&text);
        self.state.running = true;
        self.turn_started_at = Some(Instant::now());
        self.scroll_handle.scroll_to_bottom();
        if let Some(b) = &self.bridge {
            let req_id = format!("gpui-{}", uuid::Uuid::new_v4().simple());
            let rx = b.invoke(
                "pi_prompt",
                json!({
                    "requestId": req_id,
                    "text": text,
                    "threadId": session_id,
                    "sessionId": session_id,
                    "cwd": cwd,
                    "steer": false,
                }),
            );
            self.pending.push(PendingInvoke { receiver: rx, tag: InvokeTag::SendPrompt });
        }
        cx.notify();
    }

    fn resolve_approval(&mut self, approval_id: &str, approved: bool, remember: bool, cx: &mut Context<Self>) {
        if let Some(b) = &self.bridge {
            let sid = self.state.active_session_id.clone().unwrap_or_default();
            let rx = b.invoke_pi(json!({
                "type": "tool_confirm",
                "threadId": sid,
                "sessionId": sid,
                "approvalId": approval_id,
                "approved": approved,
                "remember": remember,
            }));
            self.pending.push(PendingInvoke { receiver: rx, tag: InvokeTag::ApprovalDone(approval_id.into()) });
        }
        self.state.resolve_approval(approval_id);
        cx.notify();
    }

    fn abort_turn(&mut self, cx: &mut Context<Self>) {
        if let Some(b) = &self.bridge {
            if let Some(sid) = &self.state.active_session_id {
                b.invoke("pi_abort", json!({ "threadId": sid, "sessionId": sid }));
            }
        }
        self.state.running = false;
        cx.notify();
    }

    fn choose_model(&mut self, model: &ModelOption, cx: &mut Context<Self>) {
        self.state.model_label = format!("{}", model.label);
        self.open_menu = OpenMenu::None;
        if let Some(b) = &self.bridge {
            let mut payload = json!({
                "type": "set_model",
                "provider": model.provider,
                "modelId": model.model_id,
            });
            if let Some(sid) = &self.state.active_session_id {
                payload["sessionId"] = json!(sid);
            }
            b.invoke_pi(payload);
        }
        cx.notify();
    }

    fn choose_permission(&mut self, level: &str, cx: &mut Context<Self>) {
        self.state.approval_level = level.to_string();
        self.open_menu = OpenMenu::None;
        if let Some(b) = &self.bridge {
            let mut payload = json!({
                "type": "set_mode",
                "mode": self.state.mode.clone(),
                "approvalLevel": level,
            });
            if let Some(sid) = &self.state.active_session_id {
                payload["threadId"] = json!(sid);
                payload["sessionId"] = json!(sid);
            }
            b.invoke_pi(payload);
        }
        cx.notify();
    }

    fn choose_capability(&mut self, mode: &str, cx: &mut Context<Self>) {
        self.state.mode = mode.to_string();
        self.open_menu = OpenMenu::None;
        if let Some(b) = &self.bridge {
            let mut payload = json!({
                "type": "set_mode",
                "mode": mode,
                "approvalLevel": self.state.approval_level.clone(),
            });
            if let Some(sid) = &self.state.active_session_id {
                payload["threadId"] = json!(sid);
            }
            b.invoke_pi(payload);
        }
        cx.notify();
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
        if self.terminal_view.is_some() {
            return;
        }
        let cwd = if !self.state.cwd.is_empty() {
            self.state.cwd.clone()
        } else {
            home_dir().to_string_lossy().to_string()
        };
        self.terminal_channel_id = format!("ch-pty-{}", uuid::Uuid::new_v4().simple());
        self.terminal_id = format!("pty-{}", uuid::Uuid::new_v4().simple());
        let ch_id_w = self.terminal_channel_id.clone();
        let term_id_w = self.terminal_id.clone();

        let term = cx.new(|cx| Terminal::new_remote(cwd.clone(), cx));

        if let Some(b) = &self.bridge {
            let sender = b.sender();
            let pty_id_for_write = term_id_w.clone();
            let sender_for_resize = sender.clone();
            term.update(cx, |t, _| {
                t.on_input = Some(Arc::new(move |bytes: &[u8]| {
                    sender.invoke("pty_write", json!({ "id": pty_id_for_write, "data": String::from_utf8_lossy(bytes) }));
                }));
                let term_id_for_resize = term_id_w.clone();
                t.on_resize = Some(Arc::new(move |cols: u16, rows: u16| {
                    sender_for_resize.invoke("pty_resize", json!({ "id": term_id_for_resize, "cols": cols, "rows": rows }));
                }));
            });
            b.invoke(
                "pty_open",
                json!({
                    "id": term_id_w,
                    "cwd": cwd,
                    "cols": 80,
                    "rows": 24,
                    "onData": { "__ch__": ch_id_w },
                }),
            );
        }
        self.terminal_view = Some(term);
    }

    fn toggle_tool(&mut self, key: String, cx: &mut Context<Self>) {
        if self.expanded_tools.contains(&key) {
            self.expanded_tools.remove(&key);
        } else {
            self.expanded_tools.insert(key);
        }
        cx.notify();
    }

    fn rename_current_session(&mut self, new_title: &str, cx: &mut Context<Self>) {
        let Some(sid) = self.state.active_session_id.clone() else { return };
        if let Some(b) = &self.bridge {
            b.invoke_pi(json!({ "type": "rename_session", "sessionId": sid, "name": new_title }));
        }
        if let Some(s) = self.state.sessions.iter_mut().find(|s| s.id == sid) {
            s.title = new_title.to_string();
        }
        self.open_menu = OpenMenu::None;
        cx.notify();
    }

    fn archive_current_session(&mut self, cx: &mut Context<Self>) {
        let Some(sid) = self.state.active_session_id.clone() else { return };
        if let Some(b) = &self.bridge {
            b.invoke_pi(json!({ "type": "archive_session", "sessionId": sid, "archived": true }));
        }
        self.request_sessions();
        self.enter_new_chat(cx);
    }
}

// ======================== 渲染部分（严格对齐 Electron 桌面版） ========================

impl KovaApp {
    fn render_sidebar_session_row(&self, s: &crate::chat_state::SessionSummary, cx: &mut Context<Self>) -> gpui::AnyElement {
        let sid = s.id.clone();
        let title = s.display_title();
        let unread = s.unread;
        let is_pinned = self.panel.is_pinned(&s.id);
        let menu_open_for_row = self.panel.session_menu_target.as_deref() == Some(sid.as_str());
        let active = self.state.active_session_id.as_deref() == Some(sid.as_str()) && !self.is_new_draft;

        let mut row = div()
            .id(SharedString::from(format!("sess-{sid}")))
            .relative()
            .w_full()
            .h(px(32.))
            .pl(px(10.))
            .pr(px(4.))
            .rounded(px(6.))
            .cursor_pointer()
            .flex()
            .items_center()
            .gap(px(6.))
            .when(active, |d| d.bg(theme::hover_bg()))
            .when(!active, |d| d.hover(|h| h.bg(theme::hover_bg())));

        if unread {
            row = row.child(div().w(px(5.)).h(px(5.)).rounded_full().flex_shrink_0().bg(theme::primary()));
        } else if is_pinned {
            row = row.child(div().text_size(px(10.)).text_color(theme::muted_foreground()).child("·"));
        }

        row = row.child(
            div()
                .flex_1()
                .min_w_0()
                .overflow_hidden()
                .whitespace_nowrap()
                .text_ellipsis()
                .text_size(px(14.))
                .text_color(theme::foreground())
                .child(title),
        );

        // 行尾 ⋯ 菜单按钮（点击展开/收起行菜单，不触发选中）
        let sid_menu = sid.clone();
        row = row.child(
            div()
                .id(SharedString::from(format!("sess-menu-btn-{sid}")))
                .w(px(22.))
                .h(px(24.))
                .flex_shrink_0()
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(4.))
                .hover(|h| h.bg(theme::border_soft()))
                .text_size(px(13.))
                .text_color(theme::muted_foreground())
                .child("⋯")
                .on_click(cx.listener(move |this, _, _, cx| {
                    if this.panel.session_menu_target.as_deref() == Some(&sid_menu) {
                        this.panel.session_menu_target = None;
                    } else {
                        this.panel.session_menu_target = Some(sid_menu.clone());
                    }
                    cx.stop_propagation();
                    cx.notify();
                })),
        );

        let sid_click = sid.clone();
        row = row.on_click(cx.listener(move |this, _, _, cx| {
            this.panel.session_menu_target = None;
            this.select_session(&sid_click, cx);
        }));

        let row_el = row.into_any_element();
        if menu_open_for_row {
            // 行菜单浮层（absolute 盖在行下方右侧）
            let sid_a = sid.clone();
            let sid_b = sid.clone();
            let sid_c = sid.clone();
            let sid_d = sid.clone();
            let menu = div()
                .w(px(164.))
                .rounded(px(10.))
                .border_1()
                .border_color(theme::border())
                .bg(theme::floating_fill())
                .shadow(theme::shadow())
                .p(px(4.))
                .flex()
                .flex_col()
                .gap(px(1.))
                .child(menu_item_simple(if is_pinned { "取消置顶" } else { "置顶会话" }, false, cx, move |this, cx| {
                    this.panel.toggle_pin_session(&sid_a);
                    this.panel.session_menu_target = None;
                    cx.notify();
                }))
                .child(menu_item_simple("重命名", false, cx, move |this, cx| {
                    let _ = &sid_b;
                    if let Some(s) = this.state.sessions.iter().find(|s| s.id == sid_b).cloned() {
                        // 用原生 dialog 输入新标题
                        let cur = s.display_title();
                        let script = format!("text returned of (display dialog \"重命名会话\" default answer \"{}\" buttons {{\"取消\", \"确定\"}} default button \"确定\")", escape_applescript(&cur));
                        if let Ok(out) = std::process::Command::new("osascript").args(["-e", &script]).output() {
                            if out.status.success() {
                                let name = String::from_utf8_lossy(&out.stdout).trim().to_string();
                                if !name.is_empty() {
                                    if let Some(b) = &this.bridge {
                                        let rx = b.invoke_pi(json!({ "type": "rename_session", "sessionId": sid_b, "name": name }));
                                        this.pending.push(PendingInvoke { receiver: rx, tag: InvokeTag::RenameDone });
                                    }
                                }
                            }
                        }
                    }
                    this.panel.session_menu_target = None;
                    this.request_sessions();
                    cx.notify();
                }))
                .child(menu_item_simple("标记未读", false, cx, move |this, cx| {
                    if let Some(b) = &this.bridge {
                        b.invoke_pi(json!({ "type": "mark_session_unread", "sessionId": sid_c }));
                    }
                    this.panel.session_menu_target = None;
                    this.request_sessions();
                    cx.notify();
                }))
                .child(menu_item_simple("归档", false, cx, move |this, cx| {
                    if let Some(b) = &this.bridge {
                        b.invoke_pi(json!({ "type": "archive_session", "sessionId": sid_d, "archived": true }));
                    }
                    if this.state.active_session_id.as_deref() == Some(&sid_d) {
                        this.enter_new_chat(cx);
                    }
                    this.panel.session_menu_target = None;
                    this.request_sessions();
                    cx.notify();
                }))
                .child(menu_item_simple("删除", false, cx, move |this, cx| {
                    let sid_e = sid.clone();
                    this.delete_session_by_id(&sid_e, cx);
                }));

            // 删除单独用独立 sid（避免闭包捕获同名变量冲突）
            return div()
                .relative()
                .w_full()
                .child(row_el)
                .child(div().relative().h(px(0.)).child(
                    div().absolute().top(px(4.)).right(px(4.)).child(menu),
                ))
                .into_any_element();
        }

        row_el
    }

    fn ghost_icon_btn(
        id: impl Into<SharedString>,
        icon_svg: gpui::Svg,
        on_click: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static,
        cx: &mut Context<Self>,
    ) -> gpui::Stateful<gpui::Div> {
        div()
            .id(id.into())
            .size(px(32.))
            .flex_shrink_0()
            .flex()
            .items_center()
            .justify_center()
            .rounded(px(8.))
            .cursor_pointer()
            .hover(|h| h.bg(theme::hover_bg()))
            .child(icon_svg)
            .on_click(cx.listener(move |this, _, window, cx| {
                on_click(this, window, cx);
            }))
    }

    fn render_sidebar(&mut self, cx: &mut Context<Self>) -> gpui::Stateful<gpui::Div> {
        if self.sidebar_collapsed {
            return div().id("sidebar-root-collapsed").w(px(0.)).h_full();
        }

        // 头部：60px 高，让位 macOS 红绿灯（对齐 macDesktop: ml-18, justify-end, pb-3）
        let header = div()
            .w_full()
            .h(px(60.))
            .flex_shrink_0()
            .pl(px(74.))
            .pr(px(8.))
            .pb(px(12.))
            .flex()
            .items_center()
            .justify_end()
            .gap(px(2.))
            .child(Self::ghost_icon_btn("nav-back", icons::ChevronLeft(), |this, _, cx| {
                let _ = this;
                cx.notify();
            }, cx))
            .child(Self::ghost_icon_btn("nav-search", icons::Search(), |this, _, cx| {
                this.search_mode = !this.search_mode;
                cx.notify();
            }, cx))
            .child(Self::ghost_icon_btn("sidebar-collapse", icons::PanelLeft(), |this, _, cx| {
                this.sidebar_collapsed = true;
                cx.notify();
            }, cx));

        // 五个固定菜单项（对齐 menuItems：新对话 / Inbox / 自动化 / 插件技能 / 资料库）
        let menu_item = |id: &str, label: &str, icon_svg: gpui::Svg, selected: bool, action: fn(&mut Self, &mut Context<Self>), cx: &mut Context<Self>| {
            div()
                .id(SharedString::from(format!("menu-{id}")))
                .w_full()
                .h(px(32.))
                .px(px(10.))
                .rounded(px(6.))
                .cursor_pointer()
                .flex()
                .items_center()
                .gap(px(8.))
                .when(selected, |d| d.bg(theme::hover_bg()))
                .when(!selected, |d| d.hover(|h| h.bg(theme::hover_bg())))
                .child(icon_svg)
                .child(
                    div()
                        .text_size(px(14.))
                        .text_color(theme::foreground())
                        .child(label.to_string()),
                )
                .on_click(cx.listener(move |this, _, _, cx| action(this, cx)))
        };

        let menu_items = div()
            .w_full()
            .px(px(8.))
            .flex()
            .flex_col()
            .gap(px(2.))
            .child(menu_item("new", "新对话", icons::SquarePen(), self.is_new_draft, |this, cx| {
                this.enter_new_chat(cx);
            }, cx))
            .child(menu_item("inbox", "收件箱", icons::Inbox(), false, |_this, _cx| {
                // P4 收件箱页接入位
            }, cx))
            .child(menu_item("automation", "自动化", icons::CalendarCheck(), false, |_this, _cx| {}, cx))
            .child(menu_item("connector", "插件 / 技能", icons::LayoutGrid(), false, |_this, _cx| {}, cx))
            .child(menu_item("files", "资料库", icons::Library(), false, |_this, _cx| {}, cx));

        // 会话列表三分区（对齐桌面版 thread-list 的 置顶 / 项目 / 任务 分区结构）：
        //   1. 置顶：已 pin 的会话（本地置顶清单持久化在 <dataDir>/native-host/pinned-sessions.json）
        //   2. 项目：有项目目录（cwd 非空）且未置顶的会话按目录分组
        //   3. 任务：无工作目录（cwd 为空）或自动扫描任务会话（title 含 [manual]/定时 的保留在任务区）
        let query = self.search_query.to_lowercase();
        let mut pinned_items: Vec<&crate::chat_state::SessionSummary> = Vec::new();
        let mut task_items: Vec<&crate::chat_state::SessionSummary> = Vec::new();
        let mut group_map: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
        let mut project_groups: Vec<(String, String, Vec<&crate::chat_state::SessionSummary>)> = Vec::new();

        for s in &self.state.sessions {
            if s.archived { continue; }
            let title = s.display_title();
            if !query.is_empty() && !title.to_lowercase().contains(&query) { continue; }
            if self.panel.is_pinned(&s.id) {
                pinned_items.push(s);
                continue;
            }
            if s.cwd.is_empty() || s.title.starts_with("[manual]") {
                task_items.push(s);
            } else {
                let key = s.cwd.clone();
                let label = s.cwd.rsplit('/').next().unwrap_or(&s.cwd).to_string();
                let idx = match group_map.get(&key) {
                    Some(i) => *i,
                    None => {
                        project_groups.push((key.clone(), label, Vec::new()));
                        let i = project_groups.len() - 1;
                        group_map.insert(key, i);
                        i
                    }
                };
                project_groups[idx].2.push(s);
            }
        }

        let mut list_col = div().flex().flex_col().gap(px(2.)).w_full();

        // 分区标题渲染闭包（返回渲染行；click 切换折叠）
        // 直接在循环里画

        // 1) 置顶 + 项目总头（项目总头默认展开）
        if !pinned_items.is_empty() {
            let open = !self.collapsed_groups.contains("__pinned__");
            list_col = list_col.child(section_header("sec-pinned", &format!("置顶 ({})", pinned_items.len()), open, "__pinned__", cx));
            if open {
                for s in &pinned_items {
                    list_col = list_col.child(self.render_sidebar_session_row(s, cx));
                }
            }
        }

        // 2) 项目总头 + 各项目分组
        if !project_groups.is_empty() {
            let total_proj: usize = project_groups.iter().map(|g| g.2.len()).sum();
            let open_p = !self.collapsed_groups.contains("__projects_all__");
            list_col = list_col.child(section_header("sec-projects", &format!("项目 ({total_proj})"), open_p, "__projects_all__", cx));
            if open_p {
                for (key, label, items) in &project_groups {
                    let gkey = format!("proj:{key}");
                    let open_g = !self.collapsed_groups.contains(&gkey);
                    let gkey_c = gkey.clone();
                    list_col = list_col.child(
                        div()
                            .id(SharedString::from(format!("pg-hdr-{}", short_id_hash(&gkey))))
                            .w_full()
                            .h(px(28.))
                            .pl(px(14.))
                            .pr(px(10.))
                            .flex()
                            .items_center()
                            .justify_between()
                            .cursor_pointer()
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.))
                                    .child(icons::with_color(icons::FolderClosed(), theme::muted_foreground(), 12.))
                                    .child(
                                        div()
                                            .text_size(px(13.))
                                            .font_weight(gpui::FontWeight::MEDIUM)
                                            .text_color(theme::muted_foreground())
                                            .child(format!("{} ({})", label, items.len())),
                                    ),
                            )
                            .child(icons::with_color(if open_g { icons::ChevronDown() } else { icons::ChevronRight() }, theme::muted_foreground(), 11.))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                if this.collapsed_groups.contains(&gkey_c) { this.collapsed_groups.remove(&gkey_c); }
                                else { this.collapsed_groups.insert(gkey_c.clone()); }
                                cx.notify();
                            })),
                    );
                    if open_g {
                        for s in items {
                            list_col = list_col.child(self.render_sidebar_session_row(s, cx));
                        }
                    }
                }
            }
        }

        // 3) 任务分组
        if !task_items.is_empty() {
            let open_t = !self.collapsed_groups.contains("__tasks__");
            list_col = list_col.child(section_header("sec-tasks", &format!("任务 ({})", task_items.len()), open_t, "__tasks__", cx));
            if open_t {
                for s in &task_items {
                    list_col = list_col.child(self.render_sidebar_session_row(s, cx));
                }
            }
        }

        let list_area: gpui::AnyElement = if self.search_mode {
            div()
                .w_full()
                .flex()
                .flex_col()
                .flex_1()
                .min_h_0()
                .px(px(12.))
                .pt(px(10.))
                .gap(px(6.))
                .child(
                    div()
                        .w_full()
                        .h(px(32.))
                        .px(px(8.))
                        .rounded(px(8.))
                        .bg(theme::muted())
                        .flex()
                        .items_center()
                        .child(self.search_input.clone()),
                )
                .child(
                    div()
                        .id("search-results-scroll")
                        .flex_1()
                        .min_h_0()
                        .overflow_y_scroll()
                        .flex()
                        .flex_col()
                        .gap(px(2.))
                        .children(vec![list_col.into_any_element()]),
                )
                .into_any_element()
        } else {
            div()
                .id("session-list-scroll")
                .flex_1()
                .min_h_0()
                .w_full()
                .overflow_y_scroll()
                .px(px(12.))
                .pt(px(8.))
                .child(list_col)
                .into_any_element()
        };

        // 底部栏：设置（flex-1） + 远程图标 + 用量统计图标
        let bottom = div()
            .w_full()
            .p(px(8.))
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(px(2.))
            .border_t_1()
            .border_color(theme::border_soft())
            .child(
                div()
                    .id("menu-settings")
                    .flex_1()
                    .h(px(32.))
                    .px(px(10.))
                    .rounded(px(6.))
                    .cursor_pointer()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .hover(|h| h.bg(theme::hover_bg()))
                    .child(icons::Settings())
                    .child(
                        div()
                            .text_size(px(14.))
                            .text_color(theme::foreground())
                            .child("设置"),
                    ),
            )
            .child(Self::ghost_icon_btn("menu-remote", icons::Monitor(), |_, _, cx| cx.notify(), cx))
            .child(Self::ghost_icon_btn("menu-stats", icons::BarChart3(), |_, _, cx| cx.notify(), cx));

        div()
            .id("sidebar-root")
            .w(px(self.sidebar_width))
            .h_full()
            .flex_shrink_0()
            .bg(theme::sidebar_fill())
            .border_r_1()
            .border_color(theme::border_soft())
            .flex()
            .flex_col()
            .overflow_hidden()
            .child(header)
            .child(menu_items)
            .child(list_area)
            .child(bottom)
    }

    fn render_header(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let active_session = self
            .state
            .active_session_id
            .as_ref()
            .filter(|_| !self.is_new_draft)
            .and_then(|sid| self.state.sessions.iter().find(|s| &s.id == sid));

        let title: Option<String> = active_session.map(|s| s.display_title());
        let cwd = if self.state.cwd.is_empty() {
            active_session.map(|s| s.cwd.clone()).unwrap_or_default()
        } else {
            self.state.cwd.clone()
        };

        let mut bar = div()
            .w_full()
            .h(px(48.))
            .flex_shrink_0()
            .px(px(16.))
            .flex()
            .items_center()
            .gap(px(8.))
            .when(title.is_some(), |d| d.border_b_1().border_color(theme::border_soft()));

        if self.sidebar_collapsed {
            bar = bar
                .pl(px(84.))
                .child(Self::ghost_icon_btn("expand-sidebar", icons::PanelLeft(), |this, _, cx| {
                    this.sidebar_collapsed = false;
                    cx.notify();
                }, cx));
        }

        // 左侧：标题胶囊（下拉菜单） + 工作区胶囊
        let mut left = div().flex().items_center().gap(px(8.)).min_w_0().flex_1();
        if let Some(t) = &title {
            left = left.child(
                div()
                    .id("header-title-btn")
                    .max_w(px(280.))
                    .h(px(32.))
                    .px(px(8.))
                    .rounded(px(8.))
                    .cursor_pointer()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .hover(|h| h.bg(theme::hover_bg()))
                    .child(
                        div()
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .text_ellipsis()
                            .text_size(px(14.))
                            .font_weight(gpui::FontWeight::MEDIUM)
                            .text_color(theme::foreground())
                            .child(t.clone()),
                    )
                    .child(icons::with_color(icons::ChevronDown(), theme::muted_foreground(), 13.))
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.open_menu = if this.open_menu == OpenMenu::SessionHeader {
                            OpenMenu::None
                        } else {
                            OpenMenu::SessionHeader
                        };
                        cx.notify();
                    })),
            );
        }
        if !cwd.is_empty() {
            let folder_name = cwd.rsplit('/').next().unwrap_or(&cwd).to_string();
            left = left.child(
                div()
                    .id("header-workspace-pill")
                    .max_w(px(200.))
                    .h(px(24.))
                    .px(px(8.))
                    .rounded_full()
                    .bg(theme::muted())
                    .flex()
                    .items_center()
                    .gap(px(5.))
                    .child(icons::with_color(icons::FolderClosed(), theme::muted_foreground(), 12.))
                    .child(
                        div()
                            .text_size(px(12.))
                            .text_color(theme::muted_foreground())
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .text_ellipsis()
                            .child(folder_name),
                    ),
            );
            if !self.branch_name.is_empty() {
                left = left.child(
                    div()
                        .max_w(px(160.))
                        .h(px(24.))
                        .px(px(8.))
                        .rounded_full()
                        .bg(theme::muted())
                        .flex()
                        .items_center()
                        .gap(px(4.))
                        .child(icons::with_color(icons::GitBranch(), theme::muted_foreground(), 12.))
                        .child(
                            div()
                                .text_size(px(12.))
                                .text_color(theme::muted_foreground())
                                .overflow_hidden()
                                .whitespace_nowrap()
                                .text_ellipsis()
                                .child(self.branch_name.clone()),
                        ),
                );
            }
        }
        bar = bar.child(left);

        // 右侧按钮簇：终端 toggle + 快速查看 + 右侧 Agent 面板开关
        let right = div()
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(px(4.))
            .child(Self::ghost_icon_btn("header-terminal", icons::SquareTerminal(), |this, window, cx| {
                this.toggle_terminal(window, cx);
            }, cx))
            .child(
                div()
                    .id("header-panel-toggle")
                    .relative()
                    .size(px(32.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(px(8.))
                    .cursor_pointer()
                    .hover(|h| h.bg(theme::hover_bg()))
                    .child(icons::PanelRight())
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.right_panel_open = !this.right_panel_open;
                        if this.right_panel_open {
                            if this.panel.open_tabs.is_empty() {
                                this.panel.open_tabs = vec![PanelTabKind::Git, PanelTabKind::Files];
                                this.panel.active_tab = PanelTabKind::Git;
                            }
                            this.request_git_data();
                            this.request_dir_listing("");
                        }
                        cx.notify();
                    })),
            );
        bar = bar.child(right);

        // 顶栏下拉菜单浮层
        if self.open_menu == OpenMenu::SessionHeader {
            let rename_title = title.clone().unwrap_or_default();
            let menu = div()
                .absolute()
                .top(px(44.))
                .left(px(16.))
                .w(px(220.))
                .rounded(px(10.))
                .border_1()
                .border_color(theme::border())
                .bg(theme::floating_fill())
                .shadow(theme::shadow())
                .p(px(4.))
                .flex()
                .flex_col()
                .gap(px(2.))
                .child(menu_item_simple("重命名会话", false, cx, move |this, cx| {
                    // 用当前标题加个后缀不友好，弹原生输入框通过 osascript prompt
                    let script = format!("text returned of (display dialog \"重命名会话\" default answer \"{}\" buttons {{\"取消\", \"确定\"}} default button \"确定\")", escape_applescript(&rename_title));
                    if let Ok(out) = std::process::Command::new("osascript").args(["-e", &script]).output() {
                        if out.status.success() {
                            let name = String::from_utf8_lossy(&out.stdout).trim().to_string();
                            if !name.is_empty() {
                                this.rename_current_session(&name, cx);
                            }
                        }
                    }
                    this.open_menu = OpenMenu::None;
                    cx.notify();
                }))
                .child(menu_item_simple("归档会话", false, cx, |this, cx| {
                    this.archive_current_session(cx);
                }))
                .child(menu_item_simple("标记未读", false, cx, |this, cx| {
                    if let (Some(b), Some(sid)) = (&this.bridge, this.state.active_session_id.clone()) {
                        b.invoke_pi(json!({ "type": "mark_session_unread", "sessionId": sid }));
                    }
                    this.open_menu = OpenMenu::None;
                    cx.notify();
                }));
            bar = bar.child(menu);
        }

        bar.into_any_element()
    }

    // -------------------- 消息流与工具折叠行 --------------------

    fn render_tool_row(
        &self,
        tool_key: String,
        name: &str,
        input: &Value,
        output: Option<&Value>,
        is_error: bool,
        cx: &mut Context<Self>,
    ) -> gpui::AnyElement {
        let expanded = self.expanded_tools.contains(&tool_key);
        let running = output.is_none() && self.state.running && !is_error;
        let failed = is_error || output.and_then(|o| o.get("isError")).and_then(Value::as_bool).unwrap_or(false);

        let (verb, primary, icon_svg) = tool_display_meta(name, input);
        let failed_dot = if failed {
            Some(div().w(px(6.)).h(px(6.)).rounded_full().bg(rgb(0xe5484d)).flex_shrink_0())
        } else {
            None
        };

        let mut header = div()
            .id(SharedString::from(format!("tr-btn-{tool_key}")))
            .w_full()
            .min_h(px(28.))
            .py(px(3.))
            .flex()
            .items_center()
            .gap(px(8.))
            .rounded(px(6.))
            .cursor_pointer()
            .hover(|h| h.bg(theme::hover_bg()))
            .child(icon_svg)
            .child(
                div()
                    .flex_shrink_0()
                    .text_size(px(13.))
                    .text_color(theme::foreground())
                    .child(verb),
            );

        // 文件类工具：桌面版用 bg-muted 小 chip 包文件名
        let is_file_tool = matches!(name, "read" | "write" | "edit" | "Edit" | "Read" | "Write" | "MultiEdit");
        if is_file_tool {
            let filename = primary.rsplit('/').next().unwrap_or(&primary).to_string();
            header = header.child(
                div()
                    .max_w_full()
                    .min_w_0()
                    .h(px(20.))
                    .px(px(6.))
                    .rounded(px(5.))
                    .bg(theme::muted())
                    .flex()
                    .items_center()
                    .gap(px(4.))
                    .child(
                        div()
                            .font_family("Menlo")
                            .text_size(px(11.))
                            .text_color(theme::foreground())
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .text_ellipsis()
                            .child(filename),
                    ),
            );
        } else {
            header = header.child(
                div()
                    .min_w_0()
                    .max_w(px(480.))
                    .overflow_hidden()
                    .whitespace_nowrap()
                    .text_ellipsis()
                    .text_size(px(13.))
                    .text_color(theme::muted_foreground())
                    .child(primary),
            );
        }

        header = header.child(
            div().flex_1(),
        );
        if let Some(dot) = failed_dot {
            header = header.child(dot);
        }
        header = header.child(
            icons::with_color(icons::ChevronRight(), theme::muted_foreground(), 12.),
        );

        let mut col = div().w_full().flex().flex_col().gap(px(4.)).child(header);
        if expanded {
            let full_input = compact_value(input, 2000);
            let out_text = output.map(|o| compact_value(o, 4000)).unwrap_or_else(|| {
                if running { "执行中…".into() } else { String::new() }
            });
            let mut box_div = div()
                .ml(px(24.))
                .mr(px(4.))
                .rounded(px(6.))
                .border_1()
                .border_color(theme::border_soft())
                .bg(theme::background())
                .px(px(12.))
                .py(px(8.))
                .flex()
                .flex_col()
                .gap(px(6.))
                .child(
                    div()
                        .text_size(px(11.))
                        .font_family("Menlo")
                        .text_color(theme::muted_foreground())
                        .child(full_input),
                );
            if !out_text.is_empty() {
                box_div = box_div.child(
                    div()
                        .max_h(px(180.))
                        .overflow_hidden()
                        .pt(px(6.))
                        .border_t_1()
                        .border_color(theme::border_soft())
                        .font_family("Menlo")
                        .text_size(px(12.))
                        .text_color(if failed { rgb(0xdc2626).into() } else { theme::muted_foreground() })
                        .child(out_text),
                );
            }
            col = col.child(box_div);
        }

        col.into_any_element()
    }

    /// 按桌面版 Turn 模型渲染一个完整的「轮」（1 条 user + 其后若干条 assistant 消息）
    fn render_turn(&self, turn_msgs: &[(usize, &ChatMessage)], turn_key: String, cx: &mut Context<Self>) -> gpui::AnyElement {
        // 展开状态复用 expanded_tools（键为 "turn:<turn_key>"）
        let toggle_id = format!("turn:{turn_key}");
        let expanded = self.expanded_tools.contains(&toggle_id);

        let mut col = div().w_full().flex().flex_col();

        let is_last_turn = turn_msgs.last().map(|(i, _)| *i + 1 >= self.state.messages.len()).unwrap_or(false);
        let turn_running = is_last_turn && self.state.running;

        // 找最后一个「动手」（工具调用或思考）的位置，其后的 text 是答案面；其余文本/工具/思考归过程面
        let mut last_action_block_pos: Option<usize> = None;
        // 收集所有 (msg_idx, block_idx) 的顺序位置索引
        let mut flat_blocks: Vec<(usize, usize)> = Vec::new();
        for (mi, m) in turn_msgs {
            for bi in 0..m.blocks.len() {
                flat_blocks.push((*mi, bi));
            }
        }
        let flat_ref = turn_msgs;
        let get_block = |mi: usize, bi: usize| -> &Block {
            let found = flat_ref.iter().find(|(midx, _)| *midx == mi).unwrap();
            &found.1.blocks[bi]
        };
        for (pos, (mi, bi)) in flat_blocks.iter().enumerate() {
            if matches!(get_block(*mi, *bi), Block::Tool { .. } | Block::Reasoning(_)) {
                last_action_block_pos = Some(pos);
            }
        }

        // 非空文本下标（用于 fallback：中断轮退回最后一次开口的话）
        let text_positions: Vec<usize> = flat_blocks.iter().enumerate()
            .filter(|(_, (mi, bi))| matches!(get_block(*mi, *bi), Block::Text(t) if !t.trim().is_empty()))
            .map(|(p, _)| p)
            .collect();

        let is_answer_text_pos = |pos: usize| -> bool {
            let Some(last_act) = last_action_block_pos else {
                // 整轮纯思考无工具时：所有文本都是回答
                return true;
            };
            if pos > last_act {
                return true;
            }
            // 兜底：答案为空时取最后一次开口的话
            if !text_positions.iter().any(|&tp| tp > last_act) {
                if let Some(&last_text) = text_positions.last() {
                    return pos == last_text;
                }
            }
            false
        };

        let mut process_items: Vec<gpui::AnyElement> = Vec::new();
        let mut answer_items: Vec<gpui::AnyElement> = Vec::new();
        let mut user_bubbles: Vec<gpui::AnyElement> = Vec::new();

        for (pos, (mi, bi)) in flat_blocks.iter().enumerate() {
            let msg = turn_msgs.iter().find(|(idx, _)| idx == mi).unwrap().1;
            let block = &msg.blocks[*bi];
            match block {
                Block::Text(t) => {
                    if msg.role == "user" {
                        // 同一轮里 steer 并入的额外 user 气泡放在过程/气泡区前部
                        user_bubbles.push(Self::render_user_bubble(t));
                    } else if is_answer_text_pos(pos) {
                        answer_items.push(render_markdown(t, &format!("ans-{}", pos)));
                    } else {
                        process_items.push(
                            div()
                                .pl(px(2.))
                                .text_size(px(14.))
                                .text_color(theme::muted_foreground())
                                .child(render_markdown(t, &format!("proc-txt-{}", pos)))
                                .into_any_element(),
                        );
                    }
                }
                Block::Tool { name, input, output, is_error, .. } => {
                    let tool_key = format!("tool-{mi}-{bi}");
                    process_items.push(self.render_tool_row(tool_key, name, input, output.as_ref(), *is_error, cx));
                }
                Block::Reasoning(t) => {
                    let rkey = format!("r-{mi}-{bi}");
                    let rexpanded = self.expanded_tools.contains(&rkey);
                    let preview: String = t.chars().take(110).collect();
                    let mut rcol = div()
                        .id(SharedString::from(format!("btn-{rkey}")))
                        .w_full()
                        .py(px(2.))
                        .flex()
                        .flex_col()
                        .gap(px(4.))
                        .cursor_pointer()
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(8.))
                                .child(icons::with_color(icons::Brain(), theme::muted_foreground(), 14.))
                                .child(div().text_size(px(13.)).text_color(theme::muted_foreground()).child("思考")),
                        );
                    if rexpanded {
                        rcol = rcol.child(
                            div()
                                .ml(px(20.))
                                .pl(px(10.))
                                .border_l_1()
                                .border_color(theme::border_soft())
                                .text_size(px(13.))
                                .line_height(px(20.))
                                .text_color(theme::muted_foreground())
                                .child(t.clone()),
                        );
                    } else {
                        rcol = rcol.child(
                            div()
                                .ml(px(22.))
                                .text_size(px(12.))
                                .text_color(theme::muted_foreground())
                                .overflow_hidden()
                                .whitespace_nowrap()
                                .text_ellipsis()
                                .child(if preview.chars().count() < t.chars().count() { format!("{preview}…") } else { preview }),
                        );
                    }
                    let kc = rkey.clone();
                    process_items.push(rcol.on_click(cx.listener(move |this, _, _, cx| {
                        this.toggle_tool(kc.clone(), cx);
                    })).into_any_element());
                }
            }
        }

        // 1. user 气泡
        for ub in user_bubbles {
            col = col.child(ub);
        }

        // 2. 摘要行（轮内没有过程零件时不显示空面板——与桌面版一致）
        if !process_items.is_empty() {
            let elapsed_label = self.turn_elapsed_label();
            let label = if turn_running {
                if elapsed_label.is_empty() { "工作中".to_string() } else { format!("工作中 {elapsed_label}") }
            } else {
                if elapsed_label.is_empty() { "本轮过程".to_string() } else { format!("工作完成，用时 {elapsed_label}") }
            };

            let summary = div()
                .id(SharedString::from(format!("proc-sum-{}", toggle_id)))
                .w_full()
                .h(px(32.))
                .flex()
                .items_center()
                .gap(px(6.))
                .cursor_pointer()
                .rounded(px(6.))
                .hover(|h| h.bg(theme::hover_bg()))
                .child(div().text_size(px(13.)).text_color(theme::muted_foreground()).child(label))
                .child(
                    icons::with_color(
                        if expanded { icons::ChevronDown() } else { icons::ChevronRight() },
                        theme::muted_foreground(),
                        12.,
                    ),
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.toggle_tool(toggle_id.clone(), cx);
                }));

            col = col.child(summary);

            if expanded || turn_running {
                let pbox = div()
                    .w_full()
                    .py(px(4.))
                    .flex()
                    .flex_col()
                    .gap(px(2.))
                    .children(process_items);
                col = col.child(pbox);
            }
            if turn_running {
                col = col.child(div().w_full().h(px(1.)).my(px(4.)).bg(theme::border_soft()));
            }
        }

        // 3. 答案面（始终显示）
        for a in answer_items {
            col = col.child(
                div()
                    .w_full()
                    .py(px(6.))
                    .child(a),
            );
        }

        col.into_any_element()
    }

    fn render_user_bubble(text: &str) -> gpui::AnyElement {
        div()
            .w_full()
            .flex()
            .justify_end()
            .px(px(8.))
            .pt(px(10.))
            .pb(px(4.))
            .child(
                div()
                    .max_w(px(512.))
                    .min_w_0()
                    .px(px(16.))
                    .py(px(8.))
                    .rounded(px(12.))
                    .bg(theme::user_bubble_fill())
                    .text_color(theme::foreground())
                    .text_size(px(15.))
                    .line_height(px(24.))
                    .child(text.to_string()),
            )
            .into_any_element()
    }

    fn turn_elapsed_label(&self) -> String {
        if self.state.running {
            if let Some(start) = self.turn_started_at {
                let secs = start.elapsed().as_secs().max(1);
                if secs >= 60 { return format!("{} 分 {} 秒", secs / 60, secs % 60); }
                return format!("{secs} 秒");
            }
        } else if self.last_turn_secs > 0 {
            let secs = self.last_turn_secs;
            if secs >= 60 { return format!("{} 分 {} 秒", secs / 60, secs % 60); }
            return format!("{secs} 秒");
        }
        String::new()
    }

    // -------------------- 审批卡 / Question 入口 / 上下文条 --------------------

    fn render_approvals(&self, cx: &mut Context<Self>) -> Vec<gpui::AnyElement> {
        self.state
            .approvals
            .iter()
            .map(|ap| {
                let aid = ap.approval_id.clone();
                let aid2 = ap.approval_id.clone();
                let aid3 = ap.approval_id.clone();
                let detail = tool_detail_preview(&ap.tool_name, &ap.input);
                div()
                    .w_full()
                    .max_w(px(840.))
                    .mb(px(8.))
                    .rounded(px(12.))
                    .border_1()
                    .border_color(theme::border())
                    .bg(theme::background())
                    .shadow(vec![gpui::BoxShadow::new(px(0.), px(2.), rgba(0x00000014).into()).blur_radius(px(8.))])
                    .px(px(14.))
                    .py(px(12.))
                    .flex()
                    .flex_col()
                    .gap(px(10.))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .child(icons::with_color(icons::Shield(), theme::primary(), 15.))
                            .child(
                                div()
                                    .text_size(px(14.))
                                    .font_weight(gpui::FontWeight::MEDIUM)
                                    .text_color(theme::foreground())
                                    .child("权限请求"),
                            )
                            .child(
                                div()
                                    .h(px(20.))
                                    .px(px(6.))
                                    .rounded(px(5.))
                                    .bg(theme::muted())
                                    .font_family("Menlo")
                                    .text_size(px(11.))
                                    .flex()
                                    .items_center()
                                    .text_color(theme::muted_foreground())
                                    .child(ap.tool_name.clone()),
                            ),
                    )
                    .child(
                        div()
                            .max_h(px(120.))
                            .overflow_hidden()
                            .rounded(px(6.))
                            .bg(theme::muted())
                            .px(px(10.))
                            .py(px(6.))
                            .font_family("Menlo")
                            .text_size(px(12.))
                            .line_height(px(18.))
                            .text_color(theme::foreground())
                            .child(detail),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .child(
                                div()
                                    .id(SharedString::from(format!("rej-{aid}")))
                                    .h(px(30.))
                                    .px(px(12.))
                                    .rounded(px(8.))
                                    .cursor_pointer()
                                    .bg(theme::muted())
                                    .text_color(theme::foreground())
                                    .text_size(px(13.))
                                    .flex()
                                    .items_center()
                                    .child("拒绝")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.resolve_approval(&aid, false, false, cx);
                                    })),
                            )
                            .child(
                                div()
                                    .id(SharedString::from(format!("ok-{aid2}")))
                                    .h(px(30.))
                                    .px(px(12.))
                                    .rounded(px(8.))
                                    .cursor_pointer()
                                    .bg(theme::primary())
                                    .text_color(theme::primary_foreground())
                                    .text_size(px(13.))
                                    .flex()
                                    .items_center()
                                    .child("允许")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.resolve_approval(&aid2, true, false, cx);
                                    })),
                            )
                            .when(ap.can_remember, |d| {
                                d.child(
                                    div()
                                        .id(SharedString::from(format!("ok-mem-{aid3}")))
                                        .h(px(30.))
                                        .px(px(12.))
                                        .rounded(px(8.))
                                        .cursor_pointer()
                                        .bg(theme::muted())
                                        .text_color(theme::muted_foreground())
                                        .text_size(px(13.))
                                        .flex()
                                        .items_center()
                                        .child("允许并记住")
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.resolve_approval(&aid3, true, true, cx);
                                        })),
                                )
                            }),
                    )
                    .into_any_element()
            })
            .collect()
    }

    // -------------------- Composer（24px 圆角白卡 + 权限档 + 模型 + 上下文 + 圆形↑） --------------------

    fn render_composer(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        // 权限档标签（对齐 mode-picker PERMISSION_OPTIONS）
        let perm_label = match self.state.approval_level.as_str() {
            "ask" => "主动询问",
            "workspace-write" => "工作区内自动",
            "review" => "AI 审查",
            "auto" => "完全访问",
            "auto-edit" => "自动编辑",
            _ => "主动询问",
        };
        let perm_icon: gpui::Svg = match self.state.approval_level.as_str() {
            "ask" => icons::Hand(),
            "workspace-write" => icons::FolderLock(),
            "auto" => icons::LockOpen(),
            _ => icons::Shield(),
        };
        let perm_color: Hsla = match self.state.approval_level.as_str() {
            "workspace-write" => rgba(0x059669ff).into(),
            "review" => rgba(0x2563ebff).into(),
            "auto" => rgba(0xdc2626ff).into(),
            _ => theme::foreground(),
        };

        // 能力模式胶囊（plan / goal / ask 非默认能力态时展示）
        let cap_chip: Option<gpui::AnyElement> = match self.state.mode.as_str() {
            "plan" => Some(cap_chip_el("计划模式", theme::muted_foreground(), "cap-chip", cx, |this, cx| {
                this.choose_capability("agent", cx);
            })),
            "goal" => Some(cap_chip_el("目标模式", theme::muted_foreground(), "cap-chip", cx, |this, cx| {
                this.choose_capability("agent", cx);
            })),
            "ask" => Some(cap_chip_el("问答模式", theme::muted_foreground(), "cap-chip", cx, |this, cx| {
                this.choose_capability("agent", cx);
            })),
            _ => None,
        };

        // 上下文用量文本（对齐 context-button）
        let ctx_text: Option<String> = if self.state.context_window > 0 {
            let pct = (self.state.context_used as f64 * 100.0 / self.state.context_window as f64).round() as u64;
            Some(format!("上下文 {pct}%"))
        } else {
            None
        };

        let model_label: SharedString = if self.state.model_label.is_empty() {
            "选择模型".into()
        } else {
            let short = self
                .state
                .model_label
                .split('/')
                .last()
                .unwrap_or(&self.state.model_label)
                .to_string();
            short.into()
        };

        // 发送按钮：对齐 composer-send（运行且无内容 → 28px 深色实心圆 + 内嵌白方块；否则蓝色圆形 ↑）
        let has_draft = !self.composer_input.read(cx).text().trim().is_empty();
        let send_btn: gpui::AnyElement = if self.state.running && !has_draft {
            div()
                .id("composer-cancel")
                .size(px(28.))
                .rounded_full()
                .bg(theme::primary())
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .child(div().size(px(10.)).rounded(px(2.)).bg(theme::primary_foreground()))
                .on_click(cx.listener(|this, _, _, cx| this.abort_turn(cx)))
                .into_any_element()
        } else {
            div()
                .id("composer-send")
                .size(px(28.))
                .rounded_full()
                .when(!self.bridge_booting(), |d| d.bg(theme::primary()).cursor_pointer())
                .when(self.bridge_booting(), |d| d.bg(theme::muted()))
                .flex()
                .items_center()
                .justify_center()
                .child(icons::with_color(icons::ArrowUp(), theme::primary_foreground(), 16.))
                .on_click(cx.listener(|this, _, _, cx| {
                    let input = this.composer_input.clone();
                    this.send_from_composer(&input, cx);
                }))
                .into_any_element()
        };

        // 工具栏（上：输入框；下：左 [+] [权限档] [能力胶囊]，右 [上下文] [模型选择] [↑]）
        let toolbar = div()
            .w_full()
            .mt(px(10.))
            .px(px(4.))
            .flex()
            .flex_wrap()
            .items_center()
            .justify_between()
            .gap_y(px(6.))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .child(Self::ghost_icon_btn("composer-plus", icons::Plus(), |this, _, cx| {
                        this.open_menu = if this.open_menu == OpenMenu::Plus { OpenMenu::None } else { OpenMenu::Plus };
                        cx.notify();
                    }, cx))
                    .child(
                        div()
                            .id("composer-permission-btn")
                            .h(px(32.))
                            .px(px(10.))
                            .rounded(px(8.))
                            .cursor_pointer()
                            .flex()
                            .items_center()
                            .gap(px(4.))
                            .hover(|h| h.bg(theme::muted()))
                            .child(icons::with_color(perm_icon, perm_color, 14.))
                            .child(
                                div()
                                    .text_size(px(13.))
                                    .text_color(perm_color)
                                    .child(perm_label),
                            )
                            .child(icons::with_color(icons::ChevronDown(), perm_color, 13.))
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
                    .when_some(ctx_text, |d, t| {
                        d.child(
                            div()
                                .h(px(28.))
                                .px(px(8.))
                                .rounded(px(8.))
                                .text_size(px(11.))
                                .font_family("Menlo")
                                .text_color(theme::muted_foreground())
                                .flex()
                                .items_center()
                                .child(t),
                        )
                    })
                    .child(
                        div()
                            .id("composer-model-btn")
                            .h(px(32.))
                            .max_w(px(240.))
                            .px(px(10.))
                            .rounded(px(8.))
                            .cursor_pointer()
                            .flex()
                            .items_center()
                            .gap(px(6.))
                            .hover(|h| h.bg(theme::muted()))
                            .text_color(theme::muted_foreground())
                            .child(
                                div()
                                    .max_w(px(175.))
                                    .overflow_hidden()
                                    .whitespace_nowrap()
                                    .text_ellipsis()
                                    .text_size(px(13.))
                                    .child(model_label),
                            )
                            .child(icons::ChevronDown())
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.open_menu = if this.open_menu == OpenMenu::Model { OpenMenu::None } else { OpenMenu::Model };
                                cx.notify();
                            })),
                    )
                    .child(send_btn),
            );

        let card = div()
            .relative()
            .w_full()
            .flex()
            .flex_col()
            .gap(px(8.))
            .rounded(px(24.))
            .border_1()
            .border_color(theme::composer_hairline())
            .bg(theme::background())
            .px(px(6.))
            .pt(px(7.))
            .pb(px(9.))
            .shadow(vec![gpui::BoxShadow::new(px(0.), px(1.), rgba(0x0000000a).into()).blur_radius(px(1.))])
            .child(
                div()
                    .w_full()
                    .min_h(px(44.))
                    .px(px(8.))
                    .py(px(4.))
                    .text_size(px(15.))
                    .text_color(theme::foreground())
                    .child(self.composer_input.clone()),
            )
            .child(toolbar);

        // 下方工作区胶囊条（对齐 ComposerWorkspaceFooter：文件夹胶囊 + git 分支）
        let mut footer_left = div().flex().items_center().gap(px(6.)).text_size(px(12.));
        let ws_label = if self.state.cwd.is_empty() {
            "未选择工作目录".to_string()
        } else {
            self.state
                .cwd
                .rsplit('/')
                .next()
                .unwrap_or(&self.state.cwd)
                .to_string()
        };
        footer_left = footer_left.child(
            div()
                .id("composer-ws-pill")
                .h(px(26.))
                .px(px(8.))
                .rounded(px(8.))
                .cursor_pointer()
                .flex()
                .items_center()
                .gap(px(5.))
                .hover(|h| h.bg(theme::hover_bg()))
                .child(icons::with_color(icons::FolderClosed(), theme::muted_foreground(), 13.))
                .child(
                    div()
                        .text_color(theme::muted_foreground())
                        .child(ws_label),
                )
                .on_click(cx.listener(|this, _, _, cx| {
                    this.open_menu = if this.open_menu == OpenMenu::Workspace { OpenMenu::None } else { OpenMenu::Workspace };
                    cx.notify();
                })),
        );
        if !self.branch_name.is_empty() {
            footer_left = footer_left.child(
                div()
                    .h(px(26.))
                    .px(px(8.))
                    .rounded(px(8.))
                    .flex()
                    .items_center()
                    .gap(px(4.))
                    .child(icons::with_color(icons::GitBranch(), theme::muted_foreground(), 12.))
                    .child(div().text_color(theme::muted_foreground()).child(self.branch_name.clone())),
            );
        }
        if self.git_changed_count > 0 {
            footer_left = footer_left.child(
                div()
                    .text_size(px(11.))
                    .text_color(theme::muted_foreground())
                    .child(format!("{} 个变更", self.git_changed_count)),
            );
        }

        let mut outer = div()
            .w_full()
            .max_w(px(840.))
            .px(px(8.))
            .flex()
            .flex_col()
            .child(card)
            .child(div().w_full().flex().items_center().justify_between().px(px(6.)).mt(px(6.)).child(footer_left));

        // Composer 下拉浮层挂在卡片上方
        if self.open_menu == OpenMenu::Permission {
            outer = outer.child(self.render_permission_menu(cx));
        } else if self.open_menu == OpenMenu::Model {
            outer = outer.child(self.render_model_menu(cx));
        } else if self.open_menu == OpenMenu::Plus {
            outer = outer.child(self.render_plus_menu(cx));
        } else if self.open_menu == OpenMenu::Workspace {
            outer = outer.child(self.render_workspace_menu(cx));
        }

        // 让菜单浮在输入框上方而不是撑开页面底部：改为 absolute 定位包在外层 relative 容器里
        let inner = div()
            .w_full()
            .max_w(px(840.))
            .px(px(8.))
            .relative()
            .flex()
            .flex_col()
            .child(outer)
            .children(self.render_active_dropdown(cx))
            .into_any_element();

        div()
            .w_full()
            .px(px(12.))
            .pb(px(10.))
            .pt(px(4.))
            .flex()
            .justify_center()
            .bg(theme::background())
            .child(inner)
            .into_any_element()
    }

    fn bridge_booting(&self) -> bool {
        self.booting || self.bridge.is_none()
    }

    // -------------------- 下拉菜单组 --------------------

    fn render_permission_menu(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let options = [
            ("ask", "主动询问", "需要权限时主动询问确认"),
            ("workspace-write", "工作区内自动", "项目内 write/edit 免确认，命令仍确认"),
            ("review", "AI 审查", "由模型逐次判风险，低风险直接执行"),
            ("auto", "完全访问", "全部自动执行，减少确认次数"),
        ];
        let mut list = dropdown_card();
        for (lv, label, desc) in options {
            let current = self.state.approval_level == lv;
            let lc = lv.to_string();
            list = list.child(
                div()
                    .id(SharedString::from(format!("perm-opt-{lv}")))
                    .w_full()
                    .px(px(10.))
                    .py(px(6.))
                    .rounded(px(6.))
                    .cursor_pointer()
                    .hover(|h| h.bg(theme::hover_bg()))
                    .flex()
                    .flex_col()
                    .gap(px(1.))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(div().text_size(px(13.)).text_color(theme::foreground()).child(label))
                            .when(current, |d| d.child(icons::with_color(icons::Check(), theme::primary(), 13.))),
                    )
                    .child(div().text_size(px(11.)).text_color(theme::muted_foreground()).child(desc))
                    .on_click(cx.listener(move |this, _, _, cx| this.choose_permission(&lc, cx))),
            );
        }
        list = list.child(div().w_full().h(px(1.)).my(px(4.)).bg(theme::border_soft()));
        // 能力模式区
        list = list.child(
            div().px(px(10.)).pt(px(2.)).pb(px(3.)).text_size(px(11.)).text_color(theme::muted_foreground()).child("工作模式"),
        );
        for (md, label) in [("agent", "默认执行"), ("plan", "计划模式"), ("ask", "问答模式"), ("goal", "目标模式")] {
            let current = self.state.mode == md;
            let mc = md.to_string();
            list = list.child(
                div()
                    .id(SharedString::from(format!("mode-opt-{md}")))
                    .w_full()
                    .h(px(30.))
                    .px(px(10.))
                    .rounded(px(6.))
                    .cursor_pointer()
                    .hover(|h| h.bg(theme::hover_bg()))
                    .flex()
                    .items_center()
                    .justify_between()
                    .text_size(px(13.))
                    .text_color(theme::foreground())
                    .child(label)
                    .when(current, |d| d.child(icons::with_color(icons::Check(), theme::primary(), 13.)))
                    .on_click(cx.listener(move |this, _, _, cx| this.choose_capability(&mc, cx))),
            );
        }
        div()
            .absolute()
            .bottom(px(84.))
            .left(px(8.))
            .child(list)
            .into_any_element()
    }

    fn render_model_menu(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let mut list = dropdown_card().w(px(320.)).max_h(px(360.));
        let mut rows = div()
            .id("model-menu-rows")
            .max_h(px(320.))
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap(px(1.));
        for m in self.models.iter().take(100) {
            let clone = m.clone();
            let cur = self.state.model_label.contains(&m.model_id);
            rows = rows.child(
                div()
                    .id(SharedString::from(format!("model-opt-{}-{}", m.provider, m.model_id)))
                    .w_full()
                    .px(px(10.))
                    .py(px(6.))
                    .rounded(px(6.))
                    .cursor_pointer()
                    .hover(|h| h.bg(theme::hover_bg()))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(8.))
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .child(div().text_size(px(13.)).text_color(theme::foreground()).child(m.label.clone()))
                            .child(div().text_size(px(11.)).font_family("Menlo").text_color(theme::muted_foreground()).child(m.provider.clone())),
                    )
                    .when(cur, |d| d.child(icons::with_color(icons::Check(), theme::primary(), 13.)))
                    .on_click(cx.listener(move |this, _, _, cx| this.choose_model(&clone, cx))),
            );
        }
        list = list.child(rows);
        div()
            .absolute()
            .bottom(px(84.))
            .right(px(48.))
            .child(list)
            .into_any_element()
    }

    fn render_plus_menu(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let list = dropdown_card()
            .child(menu_item_simple("引用文件（@）", false, cx, |_this, cx| {
                // 触发原生目录选择后提示路径可引用
                cx.notify();
            }))
            .child(menu_item_simple("选择工作目录…", false, cx, |this, cx| {
                if let Ok(out) = std::process::Command::new("osascript")
                    .args(["-e", "POSIX path of (choose folder with prompt \"选择工作目录\")"])
                    .output()
                {
                    if out.status.success() {
                        this.state.cwd = String::from_utf8_lossy(&out.stdout).trim().to_string();
                        this.selected_file_cwd = this.state.cwd.clone();
                    }
                }
                this.open_menu = OpenMenu::None;
                cx.notify();
            }))
            .child(menu_item_simple("切换到计划模式", false, cx, |this, cx| {
                this.choose_capability("plan", cx);
            }));
        div().absolute().bottom(px(84.)).left(px(8.)).child(list).into_any_element()
    }

    fn render_workspace_menu(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let list = dropdown_card()
            .child(menu_item_simple("选择本地文件夹…", false, cx, |this, cx| {
                if let Ok(out) = std::process::Command::new("osascript")
                    .args(["-e", "POSIX path of (choose folder with prompt \"选择工作目录\")"])
                    .output()
                {
                    if out.status.success() {
                        this.state.cwd = String::from_utf8_lossy(&out.stdout).trim().to_string();
                        this.selected_file_cwd = this.state.cwd.clone();
                        this.refresh_git(cx);
                    }
                }
                this.open_menu = OpenMenu::None;
                cx.notify();
            }))
            .child(menu_item_simple("在 Finder 中打开当前目录", false, cx, |this, cx| {
                let cwd = this.state.cwd.clone();
                if !cwd.is_empty() {
                    let _ = std::process::Command::new("open").arg(cwd).spawn();
                }
                this.open_menu = OpenMenu::None;
                cx.notify();
            }));
        div().absolute().bottom(px(48.)).left(px(8.)).child(list).into_any_element()
    }

    fn render_active_dropdown(&self, cx: &mut Context<Self>) -> Vec<gpui::AnyElement> {
        Vec::new()
    }

    // -------------------- 右侧 Agent 面板（多标签：Git / 文件 / 预览，对齐桌面版） --------------------

    fn render_right_panel(&mut self, cx: &mut Context<Self>) -> gpui::AnyElement {
        // 确保文件树根与当前会话工作目录一致
        if self.panel.open_tabs.is_empty() {
            self.panel.open_tab(PanelTabKind::Files);
        }
        if self.panel.root_cwd.is_empty() && !self.state.cwd.is_empty() {
            self.panel.reset_root(self.state.cwd.clone());
            self.request_dir_listing("");
        }

        let mut tabs_bar = div()
            .w_full()
            .min_h(px(36.))
            .px(px(6.))
            .py(px(4.))
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(2.));

        for kind in self.panel.open_tabs.clone() {
            let active = self.panel.active_tab == kind;
            let title: String = match kind {
                PanelTabKind::Git => "Git".into(),
                PanelTabKind::Files => "文件".into(),
                PanelTabKind::Preview => {
                    self.panel.selected_file.as_deref()
                        .and_then(|p| p.rsplit('/').next())
                        .unwrap_or("预览")
                        .to_string()
                }
                PanelTabKind::Terminal => "终端".into(),
                PanelTabKind::Browser => "浏览器".into(),
            };
            let title_short: String = title.chars().take(16).collect();
            let tab_bg = if active { theme::muted() } else { theme::background() };

            let mut tab_el = div()
                .id(SharedString::from(format!("ptab-{:?}", kind)))
                .h(px(28.))
                .max_w(px(165.))
                .px(px(8.))
                .rounded(px(7.))
                .cursor_pointer()
                .flex()
                .items_center()
                .gap(px(4.))
                .bg(tab_bg)
                .when(!active, |d| d.hover(|h| h.bg(theme::hover_bg())))
                .border_1()
                .border_color(if active { theme::border_soft() } else { rgba(0x00000000).into() })
                .child(
                    div()
                        .min_w_0()
                        .overflow_hidden()
                        .whitespace_nowrap()
                        .text_ellipsis()
                        .text_size(px(12.))
                        .text_color(theme::foreground())
                        .child(title_short),
                );

            // 非核心标签或全部标签可关闭（Git/文件固定开着更方便，这里文件/Git也可关但自动保活一个）
            if kind != PanelTabKind::Files {
                let k = kind;
                tab_el = tab_el.child(
                    div()
                        .id(SharedString::from(format!("ptab-close-{:?}", kind)))
                        .size(px(14.))
                        .rounded(px(4.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .text_size(px(11.))
                        .text_color(theme::muted_foreground())
                        .hover(|h| h.bg(theme::border_soft()))
                        .child("×")
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.panel.close_tab(k);
                            cx.notify();
                        })),
                );
            }
            let k_click = kind;
            tab_el = tab_el.on_click(cx.listener(move |this, _, _, cx| {
                this.panel.active_tab = k_click;
                if k_click == PanelTabKind::Git {
                    this.request_git_data();
                }
                cx.notify();
            }));
            tabs_bar = tabs_bar.child(tab_el);
        }

        // `+` 新标签按钮 + 右侧收起按钮
        let plus_btn = div()
            .id("panel-plus-btn")
            .h(px(28.))
            .px(px(8.))
            .rounded(px(7.))
            .cursor_pointer()
            .flex()
            .items_center()
            .hover(|h| h.bg(theme::muted()))
            .child(icons::Plus())
            .on_click(cx.listener(|this, _, _, cx| {
                this.open_menu = if this.open_menu == OpenMenu::PanelPlus { OpenMenu::None } else { OpenMenu::PanelPlus };
                cx.notify();
            }));
        let mut tabs_wrapper = div().relative().flex().items_center().gap(px(2.)).child(tabs_bar).child(plus_btn);
        if self.open_menu == OpenMenu::PanelPlus {
            let menu = div()
                .absolute()
                .top(px(34.))
                .left(px(40.))
                .w(px(170.))
                .rounded(px(10.))
                .border_1()
                .border_color(theme::border())
                .bg(theme::floating_fill())
                .shadow(theme::shadow())
                .p(px(4.))
                .flex()
                .flex_col()
                .gap(px(1.))
                .child(menu_item_simple("Git 变更", false, cx, |this, cx| {
                    this.panel.open_tab(PanelTabKind::Git);
                    this.request_git_data();
                    this.open_menu = OpenMenu::None;
                    cx.notify();
                }))
                .child(menu_item_simple("文件浏览", false, cx, |this, cx| {
                    this.panel.open_tab(PanelTabKind::Files);
                    this.open_menu = OpenMenu::None;
                    cx.notify();
                }))
                .child(menu_item_simple("终端", false, cx, |this, cx| {
                    this.panel.open_tab(PanelTabKind::Terminal);
                    this.ensure_terminal(cx);
                    this.open_menu = OpenMenu::None;
                    cx.notify();
                }));
            tabs_wrapper = tabs_wrapper.child(menu);
        }
        // 用 flex_1 占位把收起按钮推到右边
        let bar_row = div()
            .w_full()
            .h(px(40.))
            .px(px(6.))
            .border_b_1()
            .border_color(theme::border_soft())
            .flex()
            .items_center()
            .justify_between()
            .child(tabs_wrapper)
            .child(Self::ghost_icon_btn("close-panel", icons::PanelRight(), |this, _, cx| {
                this.right_panel_open = false;
                cx.notify();
            }, cx));

        let content: gpui::AnyElement = match self.panel.active_tab {
            PanelTabKind::Git => self.render_git_tab(cx),
            PanelTabKind::Files => self.render_files_tab(cx),
            PanelTabKind::Preview => self.render_preview_tab(cx),
            PanelTabKind::Terminal => {
                // 打开底部/右侧终端
                div().w_full().flex_1().flex().flex_col().child(self.render_terminal_tab_inner(cx)).into_any_element()
            }
            PanelTabKind::Browser => div()
                .w_full()
                .flex_1()
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .gap(px(8.))
                .text_color(theme::muted_foreground())
                .child("内置浏览器面板将在 P5（Chromium + CDP）接入")
                .into_any_element(),
        };

        let mut col = div()
            .w(px(420.))
            .h_full()
            .flex_shrink_0()
            .bg(theme::background())
            .border_l_1()
            .border_color(theme::border_soft())
            .flex()
            .flex_col()
            .overflow_hidden()
            .child(bar_row)
            .child(content);

        col.into_any_element()
    }

    fn render_terminal_tab_inner(&self, _cx: &mut Context<Self>) -> gpui::AnyElement {
        if let Some(t) = &self.terminal_view {
            div().w_full().flex_1().min_h_0().bg(rgb(0x171717)).child(t.clone()).into_any_element()
        } else {
            div()
                .w_full()
                .flex_1()
                .flex()
                .items_center()
                .justify_center()
                .text_size(px(12.))
                .text_color(theme::muted_foreground())
                .child("点击右上角终端图标启动终端")
                .into_any_element()
        }
    }

    fn render_files_tab(&mut self, cx: &mut Context<Self>) -> gpui::AnyElement {
        // 未加载根目录则立即触发加载
        self.request_dir_listing("");
        let rows = self.panel.visible_tree_rows();
        let mut list = div()
            .id("files-tree-scroll")
            .flex_1()
            .min_h_0()
            .w_full()
            .overflow_y_scroll()
            .py(px(6.))
            .px(px(4.))
            .flex()
            .flex_col();

        let cwd_label = if self.panel.root_cwd.is_empty() {
            self.effective_cwd()
        } else {
            self.panel.root_cwd.clone()
        };
        let root_name = cwd_label.rsplit('/').next().unwrap_or(&cwd_label).to_string();

        // 顶部根目录路径条 + 刷新按钮
        let root_bar = div()
            .w_full()
            .px(px(10.))
            .py(px(6.))
            .border_b_1()
            .border_color(theme::border_soft())
            .flex()
            .items_center()
            .justify_between()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .child(icons::with_color(icons::FolderOpen(), theme::primary(), 14.))
                    .child(
                        div()
                            .text_size(px(12.))
                            .font_weight(gpui::FontWeight::MEDIUM)
                            .text_color(theme::foreground())
                            .child(root_name),
                    ),
            )
            .child(
                div()
                    .id("fs-refresh-root")
                    .h(px(22.))
                    .px(px(6.))
                    .rounded(px(4.))
                    .cursor_pointer()
                    .text_size(px(11.))
                    .text_color(theme::muted_foreground())
                    .hover(|h| h.bg(theme::hover_bg()))
                    .flex()
                    .items_center()
                    .child("刷新")
                    .on_click(cx.listener(|this, _, _, cx| {
                        let root = this.panel.root_cwd.clone();
                        this.panel.dirs.remove("");
                        this.request_dir_listing("");
                        this.refresh_git(cx);
                        let _ = root;
                        cx.notify();
                    })),
            );

        if rows.is_empty() {
            list = list.child(
                div()
                    .px(px(14.))
                    .py(px(20.))
                    .text_size(px(12.))
                    .text_color(theme::muted_foreground())
                    .child("目录加载中或为空…"),
            );
        }

        for r in rows {
            let selected = self.panel.selected_file.as_deref() == Some(r.rel_path.as_str());
            let rel = r.rel_path.clone();
            let is_dir = r.is_dir;
            let indent = 8. + r.depth as f32 * 14.;
            let chev: gpui::AnyElement = if r.is_dir {
                div().w(px(14.)).flex_shrink_0().child(
                    if r.expanded {
                        icons::with_color(icons::ChevronDown(), theme::muted_foreground(), 11.)
                    } else {
                        icons::with_color(icons::ChevronRight(), theme::muted_foreground(), 11.)
                    },
                ).into_any_element()
            } else {
                div().w(px(14.)).flex_shrink_0().into_any_element()
            };
            let icon_svg: gpui::Svg = if r.is_dir {
                icons::with_color(icons::FolderClosed(), theme::muted_foreground(), 13.)
            } else {
                icons::with_color(icons::FileText(), theme::muted_foreground(), 13.)
            };

            list = list.child(
                div()
                    .id(SharedString::from(format!("fs-row-{}", r.rel_path)))
                    .w_full()
                    .h(px(26.))
                    .pl(px(indent))
                    .pr(px(8.))
                    .rounded(px(5.))
                    .cursor_pointer()
                    .flex()
                    .items_center()
                    .gap(px(5.))
                    .when(selected, |d| d.bg(theme::hover_bg()))
                    .when(!selected, |d| d.hover(|h| h.bg(theme::hover_bg())))
                    .child(chev)
                    .child(icon_svg)
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .text_ellipsis()
                            .text_size(px(12.))
                            .text_color(if is_dir { theme::foreground() } else { theme::foreground() })
                            .child(r.name),
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if is_dir {
                            this.toggle_tree_dir(&rel, cx);
                        } else {
                            this.open_file_preview(&rel, cx);
                        }
                    })),
            );
        }

        div()
            .w_full()
            .flex_1()
            .min_h_0()
            .flex()
            .flex_col()
            .child(root_bar)
            .child(list)
            .into_any_element()
    }

    fn render_preview_tab(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let mut col = div().w_full().flex_1().min_h_0().flex().flex_col();
        let Some(preview) = &self.panel.preview else {
            return div()
                .w_full()
                .flex_1()
                .flex()
                .items_center()
                .justify_center()
                .text_size(px(12.))
                .text_color(theme::muted_foreground())
                .child("在「文件」标签点击任意文件查看内容")
                .into_any_element();
        };

        let fname = preview.rel_path.rsplit('/').next().unwrap_or(&preview.rel_path).to_string();
        // 工具栏：返回文件树按钮 + 路径 + 在编辑器打开
        let bar = div()
            .w_full()
            .px(px(10.))
            .py(px(6.))
            .border_b_1()
            .border_color(theme::border_soft())
            .flex()
            .items_center()
            .justify_between()
            .child(
                div()
                    .id("preview-back-files")
                    .h(px(24.))
                    .px(px(8.))
                    .rounded(px(5.))
                    .cursor_pointer()
                    .flex()
                    .items_center()
                    .gap(px(4.))
                    .hover(|h| h.bg(theme::hover_bg()))
                    .text_size(px(11.))
                    .text_color(theme::muted_foreground())
                    .child("‹ 文件")
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.panel.active_tab = PanelTabKind::Files;
                        cx.notify();
                    })),
            )
            .child(
                div()
                    .min_w_0()
                    .flex_1()
                    .px(px(8.))
                    .overflow_hidden()
                    .whitespace_nowrap()
                    .text_ellipsis()
                    .text_size(px(11.))
                    .font_family("Menlo")
                    .text_color(theme::muted_foreground())
                    .child(fname),
            );

        col = col.child(bar);

        if preview.loading {
            return col.child(div().p(px(12.)).text_size(px(12.)).text_color(theme::muted_foreground()).child("读取文件中…")).into_any_element();
        }
        if preview.binary {
            return col.child(div().p(px(12.)).text_size(px(12.)).text_color(theme::muted_foreground()).child("二进制文件，不支持文本预览")).into_any_element();
        }

        let lines_text = preview.content.clone();
        let content_div = if let Some(hl) = highlight(HighlightRequest {
            source: &lines_text,
            path: Some(&preview.rel_path),
            fence_tag: None,
        }).ok() {
            // 用语法高亮构造文本行（用 StyledText 带上高亮 HighlightStyle 列表）
            let line_strings: Vec<String> = lines_text.split('\n').map(|s| s.to_string()).collect();
            let mut col_lines = div().flex().flex_col().px(px(10.)).py(px(8.));
            for (li, line) in line_strings.iter().enumerate() {
                let ranges: Vec<gpui::HighlightStyle> = Vec::new();
                let _ = ranges;
                let mut styled = gpui::StyledText::new(SharedString::from(line.clone()));
                let styles: Vec<(std::ops::Range<usize>, gpui::HighlightStyle)> = hl
                    .lines
                    .get(li)
                    .map(|spans| {
                        spans.iter().map(|s| {
                            let color = if theme::is_light() { crate::markdown::map_light_code_color(s.color) } else { s.color };
                            (s.range.clone(), gpui::HighlightStyle { color: Some(rgb(color).into()), ..Default::default() })
                        }).collect()
                    })
                    .unwrap_or_default();
                if !styles.is_empty() {
                    styled = styled.with_highlights(styles);
                }
                col_lines = col_lines.child(
                    div()
                        .flex()
                        .items_start()
                        .gap(px(10.))
                        .text_size(px(11.5))
                        .line_height(px(17.))
                        .child(
                            div()
                                .w(px(28.))
                                .flex_shrink_0()
                                .text_right()
                                .font_family("Menlo")
                                .text_color(theme::muted_foreground())
                                .text_size(px(10.))
                                .child(format!("{}", li + 1)),
                        )
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .font_family("Menlo")
                                .child(styled),
                        ),
                );
            }
            col_lines.into_any_element()
        } else {
            div()
                .px(px(10.))
                .py(px(8.))
                .font_family("Menlo")
                .text_size(px(11.5))
                .line_height(px(17.))
                .text_color(theme::foreground())
                .child(preview.content.clone())
                .into_any_element()
        };

        col = col.child(
            div()
                .id("preview-content-scroll")
                .flex_1()
                .min_h_0()
                .w_full()
                .overflow_y_scroll()
                .overflow_x_scroll()
                .child(content_div),
        );
        col.into_any_element()
    }

    fn render_git_tab(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let mut top = div()
            .w_full()
            .px(px(12.))
            .py(px(8.))
            .border_b_1()
            .border_color(theme::border_soft())
            .flex()
            .items_center()
            .justify_between()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .child(icons::with_color(icons::GitBranch(), theme::foreground(), 13.))
                    .child(
                        div()
                            .text_size(px(12.))
                            .font_weight(gpui::FontWeight::MEDIUM)
                            .text_color(theme::foreground())
                            .child(if self.panel.git_branch.is_empty() { "非 Git 仓库".to_string() } else { self.panel.git_branch.clone() }),
                    ),
            )
            .child(
                div()
                    .id("git-refresh-btn")
                    .h(px(22.))
                    .px(px(6.))
                    .rounded(px(4.))
                    .cursor_pointer()
                    .text_size(px(11.))
                    .text_color(theme::muted_foreground())
                    .hover(|h| h.bg(theme::hover_bg()))
                    .flex()
                    .items_center()
                    .child("刷新")
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.request_git_data();
                        cx.notify();
                    })),
            );

        // 上半部分：变更文件列表（紧凑 24px 行，显示状态字母 + 文件名 + +/-）
        let mut file_list = div()
            .w_full()
            .max_h(px(210.))
            .id("git-file-list")
            .overflow_y_scroll()
            .border_b_1()
            .border_color(theme::border_soft())
            .py(px(4.))
            .px(px(6.))
            .flex()
            .flex_col();

        if self.panel.git_files.is_empty() {
            file_list = file_list.child(
                div().px(px(10.)).py(px(8.)).text_size(px(12.)).text_color(theme::muted_foreground()).child("工作区干净，没有未提交变更"),
            );
        }
        for f in &self.panel.git_files {
            let selected = self.panel.git_selected_file.as_deref() == Some(f.path.as_str());
            let st_char_static: String = match f.status.as_str() {
                "?" => "?".into(), "M" => "M".into(), "A" => "A".into(), "D" => "D".into(), _ => f.status.chars().take(1).collect(),
            };
            let st_color: Hsla = match st_char_static.as_str() {
                "A" | "?" => rgba(0x16a34aff).into(),
                "D" => rgba(0xdc2626ff).into(),
                _ => rgba(0xd97706ff).into(),
            };
            let path = f.path.clone();
            file_list = file_list.child(
                div()
                    .id(SharedString::from(format!("gdiff-{}", f.path)))
                    .w_full()
                    .h(px(25.))
                    .px(px(6.))
                    .rounded(px(5.))
                    .cursor_pointer()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .when(selected, |d| d.bg(theme::hover_bg()))
                    .when(!selected, |d| d.hover(|h| h.bg(theme::hover_bg())))
                    .child(div().w(px(12.)).flex_shrink_0().font_family("Menlo").text_size(px(11.)).font_weight(gpui::FontWeight::BOLD).text_color(st_color).child(st_char_static))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .text_ellipsis()
                            .font_family("Menlo")
                            .text_size(px(11.5))
                            .text_color(theme::foreground())
                            .child(f.path.clone()),
                    )
                    .when(f.added > 0 || f.removed > 0, |d| {
                        d.child(
                            div().flex().items_center().gap(px(4.)).font_family("Menlo").text_size(px(10.)).flex_shrink_0()
                                .child(div().text_color(rgba(0x16a34aff)).child(format!("+{}", f.added)))
                                .child(div().text_color(rgba(0xdc2626ff)).child(format!("-{}", f.removed))),
                        )
                    })
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.open_git_diff(&path, cx);
                    })),
            );
        }

        // 下半部分：选中文件的彩色 Diff 内容
        let mut diff_view = div()
            .id("git-diff-content")
            .flex_1()
            .min_h_0()
            .w_full()
            .overflow_y_scroll()
            .p(px(10.))
            .flex()
            .flex_col()
            .font_family("Menlo")
            .text_size(px(11.))
            .line_height(px(16.));

        let sel_diff = self
            .panel
            .git_selected_file
            .as_ref()
            .and_then(|p| self.panel.git_files.iter().find(|f| &f.path == p));

        if let Some(df) = sel_diff {
            if df.binary {
                diff_view = diff_view.child(div().text_color(theme::muted_foreground()).child("二进制文件无法显示 Diff"));
            } else if df.patch.is_empty() {
                diff_view = diff_view.child(div().text_color(theme::muted_foreground()).child(if df.status == "?" { "未跟踪的新文件" } else { "暂无文本差异" }));
            } else {
                let patch_lines: Vec<&str> = df.patch.split('\n').take(600).collect();
                for pl in patch_lines {
                    let (fg, bg): (Hsla, Option<Hsla>) = if pl.starts_with('+') && !pl.starts_with("+++") {
                        (rgba(0x15803dff).into(), Some(rgba(0xdcfce7ff).into()))
                    } else if pl.starts_with('-') && !pl.starts_with("---") {
                        (rgba(0xb91c1cff).into(), Some(rgba(0xfee2e2ff).into()))
                    } else if pl.starts_with("@@") {
                        (rgba(0x2563ebff).into(), Some(rgba(0xeff6ffff).into()))
                    } else if pl.starts_with("diff --git") || pl.starts_with("index ") {
                        (theme::muted_foreground(), None)
                    } else {
                        (theme::foreground(), None)
                    };
                    let mut row = div().w_full().px(px(4.)).text_color(fg).child(if pl.is_empty() { " ".to_string() } else { pl.to_string() });
                    if let Some(b) = bg {
                        row = row.bg(b);
                    }
                    diff_view = diff_view.child(row);
                }
            }
        } else {
            diff_view = diff_view.child(div().text_color(theme::muted_foreground()).child("点击上方文件查看变更差异"));
        }

        div()
            .w_full()
            .flex_1()
            .min_h_0()
            .flex()
            .flex_col()
            .child(top)
            .child(file_list)
            .child(diff_view)
            .into_any_element()
    }

    // -------------------- 空态欢迎页（编码 / 工作 分段按钮 + 时段问候语） --------------------

    fn render_app_mode_segmented(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let seg_item = |val: &'static str, label: &'static str, active: bool, cx: &mut Context<Self>| {
            let v = val.to_string();
            div()
                .id(SharedString::from(format!("appmode-{val}")))
                .w(px(96.))
                .h(px(34.))
                .rounded(px(8.))
                .cursor_pointer()
                .flex()
                .items_center()
                .justify_center()
                .when(active, |d| d.bg(theme::primary()).shadow(vec![gpui::BoxShadow::new(px(0.), px(1.), rgba(0x00000022).into()).blur_radius(px(2.))]))
                .child(
                    div()
                        .text_size(px(14.))
                        .font_weight(gpui::FontWeight::MEDIUM)
                        .text_color(if active { theme::primary_foreground() } else { theme::muted_foreground() })
                        .child(label),
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.app_mode = v.clone();
                    if let Some(b) = &this.bridge {
                        b.invoke_pi(json!({ "type": "set_app_mode", "appMode": v }));
                    }
                    cx.notify();
                }))
        };

        div()
            .p(px(3.))
            .rounded(px(11.))
            .bg(theme::muted())
            .border_1()
            .border_color(theme::border_soft())
            .flex()
            .items_center()
            .gap(px(2.))
            .child(seg_item("code", "编码", self.app_mode == "code", cx))
            .child(seg_item("work", "工作", self.app_mode == "work", cx))
            .into_any_element()
    }
}

impl Focusable for KovaApp {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl Render for KovaApp {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl gpui::IntoElement {
        let is_empty = self.state.messages.is_empty() && !self.state.running && !self.state.history_loading;

        let approvals = self.render_approvals(cx);
        let composer = self.render_composer(cx);

        // 主内容区域：
        // 空态 → 居中 [编码/工作分段按钮] + [大问候语] + [Composer]（对齐 thread.tsx 的 isEmpty justify-center）
        // 非空态 → 顶部 header + 滚动消息流 + 审批卡 + Composer
        let center_body: gpui::AnyElement = if is_empty {
            div()
                .id("welcome-scroll")
                .flex_1()
                .min_h_0()
                .w_full()
                .overflow_y_scroll()
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .pb(px(32.))
                .child(
                    div()
                        .w_full()
                        .max_w(px(840.))
                        .px(px(24.))
                        .flex()
                        .flex_col()
                        .items_center()
                        .gap(px(14.))
                        .child(self.render_app_mode_segmented(cx))
                        .child(
                            div()
                                .text_size(px(28.))
                                .font_weight(gpui::FontWeight::MEDIUM)
                                .text_color(theme::foreground())
                                .child(self.greeting.clone()),
                        )
                        .child(div().w_full().mt(px(6.)).child(composer)),
                )
                .into_any_element()
        } else {
            let mut msgs_col = div()
                .w_full()
                .max_w(px(840.))
                .px(px(8.))
                .flex()
                .flex_col();

            if self.state.history_loading {
                msgs_col = msgs_col.child(
                    div()
                        .text_size(px(13.))
                        .text_color(theme::muted_foreground())
                        .py(px(12.))
                        .child("加载历史消息…"),
                );
            }

            // 按轮切分：从每条 user 消息到下一条 user 之前为一轮
            let mut turns: Vec<(usize, Vec<(usize, &ChatMessage)>)> = Vec::new();
            for (i, m) in self.state.messages.iter().enumerate() {
                if m.role == "user" || turns.is_empty() {
                    turns.push((i, vec![(i, m)]));
                } else {
                    turns.last_mut().unwrap().1.push((i, m));
                }
            }
            for (start_idx, turn_msgs) in turns {
                let tkey = format!("t{}", start_idx);
                msgs_col = msgs_col.child(self.render_turn(&turn_msgs, tkey, cx));
            }

            div()
                .w_full()
                .flex_1()
                .min_h_0()
                .flex()
                .flex_col()
                .child(self.render_header(cx))
                .child(
                    div()
                        .id("messages-scroll")
                        .flex_1()
                        .min_h_0()
                        .w_full()
                        .overflow_y_scroll()
                        .track_scroll(&self.scroll_handle)
                        .py(px(16.))
                        .flex()
                        .flex_col()
                        .items_center()
                        .child(msgs_col),
                )
                .child(
                    div()
                        .w_full()
                        .flex()
                        .flex_col()
                        .items_center()
                        .children(approvals)
                        .when_some(self.state.last_error.clone(), |d, err| {
                            d.child(
                                div()
                                    .w_full()
                                    .max_w(px(840.))
                                    .mb(px(6.))
                                    .px(px(12.))
                                    .py(px(7.))
                                    .rounded(px(8.))
                                    .bg(rgba(0xfef2f2ff))
                                    .text_color(rgba(0xdc2626ff))
                                    .text_size(px(12.))
                                    .child(err),
                            )
                        }),
                )
                .child(composer)
                .into_any_element()
        };

        // 终端坞：挂在聊天列卡片内下缘（对齐 base.tsx TerminalDockGate）
        let chat_column = div()
            .flex_1()
            .min_w_0()
            .h_full()
            .flex()
            .flex_col()
            .bg(theme::background())
            .border_l_1()
            .border_r_1()
            .border_color(theme::border_soft())
            .child(center_body)
            .children(if self.terminal_open {
                self.terminal_view.as_ref().map(|t| {
                    div()
                        .w_full()
                        .h(px(240.))
                        .flex_shrink_0()
                        .border_t_1()
                        .border_color(theme::border())
                        .bg(rgba(0x171717ff))
                        .child(t.clone())
                        .into_any_element()
                })
            } else {
                None
            });

        let mut root = div()
            .size_full()
            .flex()
            .bg(theme::sidebar_fill())
            .text_color(theme::foreground())
            .font_family("PingFang SC")
            .track_focus(&self.focus)
            .child(self.render_sidebar(cx));

        if self.sidebar_collapsed {
            // 侧栏折叠时也需要 Header 顶部工具栏（render_header 已在非空分支，空态补一条顶部小工具栏）
        }

        // 左侧栏折叠时，非空分支已内嵌 header；空态时补一条顶部浮动展开按钮
        if self.sidebar_collapsed && is_empty {
            root = root.child(
                div()
                    .absolute()
                    .top(px(12.))
                    .left(px(84.))
                    .child(Self::ghost_icon_btn("expand-sidebar-float", icons::PanelLeft(), |this, _, cx| {
                        this.sidebar_collapsed = false;
                        cx.notify();
                    }, cx)),
            );
        }

        root = root.child(chat_column);

        if self.right_panel_open {
            if self.panel.open_tabs.is_empty() {
                self.panel.open_tabs = vec![PanelTabKind::Git, PanelTabKind::Files];
            }
            root = root.child(self.render_right_panel(cx));
        }

        // 后端启动中顶部小提示（不遮挡内容）
        if self.booting {
            root = root.child(
                div()
                    .absolute()
                    .top(px(12.))
                    .right(px(16.))
                    .px(px(10.))
                    .py(px(5.))
                    .rounded_full()
                    .bg(theme::muted())
                    .text_size(px(11.))
                    .text_color(theme::muted_foreground())
                    .child("正在连接本地宿主…"),
            );
        } else if !self.status_line.is_empty() && self.bridge.is_some() {
            // 连接就绪不显示底噪状态文字
        }

        root
    }
}

// -------------------- 纯函数辅助 --------------------

fn dropdown_card() -> gpui::Stateful<gpui::Div> {
    div()
        .id(SharedString::from(format!("dd-{}", uuid::Uuid::new_v4().simple())))
        .w(px(260.))
        .rounded(px(12.))
        .border_1()
        .border_color(theme::border_soft())
        .bg(theme::floating_fill())
        .shadow(theme::shadow())
        .p(px(4.))
        .flex()
        .flex_col()
        .gap(px(1.))
}

fn menu_item_simple(
    label: &'static str,
    _selected: bool,
    cx: &mut Context<KovaApp>,
    f: impl Fn(&mut KovaApp, &mut Context<KovaApp>) + 'static,
) -> gpui::Stateful<gpui::Div> {
    div()
        .id(SharedString::from(format!("mi-{}-{}", label, uuid::Uuid::new_v4().simple())))
        .w_full()
        .h(px(30.))
        .px(px(10.))
        .rounded(px(6.))
        .cursor_pointer()
        .flex()
        .items_center()
        .hover(|h| h.bg(theme::hover_bg()))
        .text_size(px(13.))
        .text_color(theme::foreground())
        .child(label.to_string())
        .on_click(cx.listener(move |this, _, _, cx| {
            f(this, cx);
        }))
}

fn cap_chip_el(
    label: &str,
    color: Hsla,
    id: &str,
    cx: &mut Context<KovaApp>,
    on_click: impl Fn(&mut KovaApp, &mut Context<KovaApp>) + 'static,
) -> gpui::AnyElement {
    div()
        .id(SharedString::from(id.to_string()))
        .h(px(28.))
        .px(px(10.))
        .rounded(px(8.))
        .cursor_pointer()
        .flex()
        .items_center()
        .bg(theme::muted())
        .text_size(px(12.))
        .text_color(color)
        .child(label.to_string())
        .on_click(cx.listener(move |this, _, _, cx| on_click(this, cx)))
        .into_any_element()
}

fn tool_display_meta(name: &str, input: &Value) -> (String, String, gpui::Svg) {
    let lower = name.to_lowercase();
    let (verb, svg) = match lower.as_str() {
        "read" => ("读取", icons::FileText()),
        "write" => ("写入", icons::Pencil()),
        "edit" | "multiedit" => ("编辑", icons::Pencil()),
        "bash" => ("运行", icons::SquareTerminal()),
        "glob" | "grep" | "search" => ("查找", icons::Search()),
        n if n.starts_with("browser_") => ("浏览", icons::Monitor()),
        _ => (name, icons::Sparkles()),
    };
    let primary = if let Some(c) = input.get("command").and_then(Value::as_str) {
        c.to_string()
    } else if let Some(p) = input.get("file_path").or_else(|| input.get("path")).and_then(Value::as_str) {
        p.to_string()
    } else if let Some(pat) = input.get("pattern").and_then(Value::as_str) {
        pat.to_string()
    } else {
        compact_value(input, 90)
    };
    (verb.to_string(), primary, svg)
}

fn tool_detail_preview(name: &str, input: &Value) -> String {
    if let Some(c) = input.get("command").and_then(Value::as_str) {
        return c.to_string();
    }
    let s = compact_value(input, 600);
    if s == "null" || s.is_empty() {
        name.to_string()
    } else {
        s
    }
}

fn compact_value(v: &Value, max_chars: usize) -> String {
    let s = match v {
        Value::String(s) => s.clone(),
        other => serde_json::to_string_pretty(other).unwrap_or_else(|_| other.to_string()),
    };
    if s.chars().count() > max_chars {
        format!("{}…", s.chars().take(max_chars).collect::<String>())
    } else {
        s
    }
}

fn escape_applescript(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"").chars().take(120).collect()
}

fn local_hour() -> u32 {
    std::process::Command::new("date")
        .arg("+%H")
        .output()
        .ok()
        .and_then(|o| String::from_utf8_lossy(&o.stdout).trim().parse::<u32>().ok())
        .unwrap_or(14)
}

fn section_header(id: &str, label: &str, open: bool, group_key: &str, cx: &mut Context<KovaApp>) -> gpui::AnyElement {
    let gk = group_key.to_string();
    let label_s: String = label.to_string();
    div()
        .id(SharedString::from(id.to_string()))
        .w_full()
        .h(px(28.))
        .px(px(10.))
        .flex()
        .items_center()
        .justify_between()
        .cursor_pointer()
        .child(
            div()
                .text_size(px(13.))
                .font_weight(gpui::FontWeight::MEDIUM)
                .text_color(theme::muted_foreground())
                .child(label_s),
        )
        .child(icons::with_color(if open { icons::ChevronDown() } else { icons::ChevronRight() }, theme::muted_foreground(), 12.))
        .on_click(cx.listener(move |this, _, _, cx| {
            if this.collapsed_groups.contains(&gk) { this.collapsed_groups.remove(&gk); }
            else { this.collapsed_groups.insert(gk.clone()); }
            cx.notify();
        }))
        .into_any_element()
}

fn short_id_hash(s: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    s.hash(&mut h);
    h.finish()
}
