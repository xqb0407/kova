use crate::bridge::{spawn_or_connect, BridgeConfig, BridgeEvent, BridgeHandle, InvokeReceiver};
use crate::chat_state::{parse_loose, Block, ChatMessage, ChatState};
use crate::input::{self, Input, Submitted};
use crate::markdown_view::render_markdown;
use crate::terminal::{self, Terminal};
use crate::theme;
use gpui::{rgba,
    div, prelude::*, px, rgb, size, AnyElement, App, Context, Entity, FocusHandle, Focusable, Hsla,
    ScrollHandle, SharedString, Subscription, Window,
};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;
static INSTANCES: std::sync::OnceLock<std::sync::Mutex<Vec<gpui::WeakEntity<KovaApp>>>> = std::sync::OnceLock::new();
pub fn instances_registry() -> &'static std::sync::Mutex<Vec<gpui::WeakEntity<KovaApp>>> {
    INSTANCES.get_or_init(|| std::sync::Mutex::new(Vec::new()))
}
use std::time::Duration;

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
    Generic(String),
}

pub struct KovaApp {
    focus: FocusHandle,
    bridge: Option<BridgeHandle>,
    bridge_error: Option<String>,
    state: ChatState,
    search_input: Entity<Input>,
    composer_input: Entity<Input>,
    terminal_view: Option<Entity<Terminal>>,
    terminal_open: bool,
    terminal_channel_id: String,
    terminal_id: String,
    pending: Vec<PendingInvoke>,
    pending_draft_send: Option<String>,
    subscriptions: Vec<Subscription>,
    models: Vec<ModelOption>,
    model_dropdown_open: bool,
    mode_dropdown_open: bool,
    scroll_handle: ScrollHandle,
    status_line: String,
    selected_file_cwd: String,
    show_archived: bool,
    tick: usize,
    sidebar_query: String,
}

impl KovaApp {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let search_input = cx.new(|cx| Input::search(cx));
        let composer_input = cx.new(|cx| {
            let mut i = Input::session_composer(cx);
            i.set_placeholder("给 Kova 发送消息…（Enter 发送，Shift+Enter 换行）", cx);
            i
        });
        terminal::bind(cx);
        input::bind(cx);

        let sub = cx.subscribe_in(&composer_input, window, |this, input, _: &Submitted, window, cx| {
            this.send_from_composer(input, cx);
        });
        // 搜索框过滤会话
        let sub2 = cx.subscribe(&search_input, |this, input, _: &crate::input::Changed, cx| {
            this.sidebar_query = input.read(cx).text();
            cx.notify();
        });

        let mut app = Self {
            focus: cx.focus_handle(),
            bridge: None,
            bridge_error: None,
            state: ChatState {
                mode: "agent".into(),
                approval_level: "ask".into(),
                ..Default::default()
            },
            search_input,
            composer_input,
            terminal_view: None,
            terminal_open: false,
            terminal_channel_id: String::new(),
            terminal_id: String::new(),
            pending: Vec::new(),
            pending_draft_send: None,
            subscriptions: vec![sub, sub2],
            models: Vec::new(),
            model_dropdown_open: false,
            mode_dropdown_open: false,
            scroll_handle: ScrollHandle::new(),
            status_line: "正在启动本地宿主后端…".into(),
            selected_file_cwd: String::new(),
            show_archived: false,
            tick: 0,
            sidebar_query: String::new(),
        };
        window.focus(&app.composer_input.read(cx).focus_handle(cx), cx);
        app.start_backend(cx);
        app.spawn_pump(cx);
        // 注册到全局实例表供退出钩子收尸（在 cx.new 构造后由外部注册亦可，此处通过弱引用延迟由调用方注册）
        app
    }

    fn start_backend(&mut self, cx: &mut Context<Self>) {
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
        match spawn_or_connect(cfg) {
            Ok(handle) => {
                self.status_line = "本地宿主已连接".into();
                self.bridge = Some(handle);
                self.request_sessions(cx);
                self.request_models(cx);
            }
            Err(e) => {
                let msg = format!("{e:#}");
                self.bridge_error = Some(msg.clone());
                self.status_line = format!("连接后端失败：{msg}");
            }
        }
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

    fn request_sessions(&mut self, _cx: &mut Context<Self>) {
        if let Some(b) = &self.bridge {
            let rx = b.invoke_pi(json!({ "type": "list_sessions", "limit": 300 }));
            self.pending.push(PendingInvoke { receiver: rx, tag: InvokeTag::ListSessions });
        }
    }

    fn request_models(&mut self, _cx: &mut Context<Self>) {
        if let Some(b) = &self.bridge {
            let rx = b.invoke_pi(json!({ "type": "list_models" }));
            self.pending.push(PendingInvoke { receiver: rx, tag: InvokeTag::ListModels });
        }
    }

    pub fn shutdown_bridge(&mut self) {
        if let Some(b) = self.bridge.take() {
            b.shutdown();
        }
    }

    fn pump_once(&mut self, cx: &mut Context<Self>) {
        self.tick += 1;
        let events: Vec<BridgeEvent> = if let Some(b) = &self.bridge {
            b.event_rx.try_iter().take(2000).collect()
        } else {
            Vec::new()
        };
        let mut dirty = false;
        let mut sessions_dirty = false;

        for ev in events {
            match ev {
                BridgeEvent::Connected => {
                    self.status_line = "本地宿主已连接".into();
                    dirty = true;
                }
                BridgeEvent::Disconnected(msg) => {
                    self.state.running = false;
                    self.status_line = format!("宿主连接断开：{msg}");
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

        // 轮询 invoke 结算
        let mut remaining = Vec::new();
        let current_pending = std::mem::take(&mut self.pending);
        let mut finished = Vec::new();
        for p in current_pending {
            match p.receiver.try_recv() {
                Ok(res) => {
                    finished.push((p.tag, res));
                }
                Err(std::sync::mpsc::TryRecvError::Empty) => remaining.push(p),
                Err(std::sync::mpsc::TryRecvError::Disconnected) => {}
            }
        }
        self.pending = remaining;
        for (tag, res) in finished {
            self.on_invoke_done(tag, res, cx);
            dirty = true;
        }

        if sessions_dirty && self.tick % 40 == 0 {
            self.request_sessions(cx);
        }

        // 流式过程中保持滚动到底（当用户停留底部）
        if self.state.running {
            self.scroll_handle.scroll_to_bottom();
        }

        if dirty {
            cx.notify();
        }
    }

    fn on_invoke_done(&mut self, tag: InvokeTag, res: Result<Value, String>, cx: &mut Context<Self>) {
        match tag {
            InvokeTag::ListSessions => match res {
                Ok(v) => {
                    let had_active = self.state.active_session_id.is_some();
                    self.state.apply_sessions(&v);
                    self.status_line = format!("已同步 {} 个会话", self.state.sessions.len());
                    if !had_active {
                        let idx = std::env::var("KOVA_START_SESSION_INDEX")
                            .ok()
                            .and_then(|s| s.parse::<usize>().ok())
                            .unwrap_or(0);
                        if let Some(first) = self.state.sessions.iter().filter(|s| !s.archived).nth(idx).map(|s| s.id.clone()) {
                            self.select_session(&first, cx);
                        }
                    }
                }
                Err(e) => {
                    self.status_line = format!("读取会话失败：{e}");
                }
            },
            InvokeTag::History(expected_sid) => {
                if self.state.active_session_id.as_deref() == Some(&expected_sid) {
                    match res {
                        Ok(v) => {
                            self.state.apply_history(&v);
                            self.scroll_handle.scroll_to_bottom();
                        }
                        Err(e) => {
                            self.state.history_loading = false;
                            self.state.last_error = Some(format!("读取历史失败：{e}"));
                        }
                    }
                }
            }
            InvokeTag::ListModels => {
                if let Ok(v) = res {
                    let obj = parse_loose(&v);
                    let mut models = Vec::new();
                    if let Some(arr) = obj.get("models").and_then(Value::as_array) {
                        for m in arr {
                            let authed = m.get("authed").and_then(Value::as_bool).unwrap_or(false);
                            let enabled = m.get("enabled").and_then(Value::as_bool).unwrap_or(true);
                            if !authed || !enabled {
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
                            if models.len() >= 150 {
                                break;
                            }
                        }
                    }
                    if !models.is_empty() && self.state.model_label.is_empty() {
                        self.state.model_label = format!("{} / {}", models[0].provider, models[0].model_id);
                    }
                    self.models = models;
                }
            }
            InvokeTag::NewSession => match res {
                Ok(v) => {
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
                Err(e) => {
                    self.state.last_error = Some(format!("新建会话失败：{e}"));
                }
            },
            InvokeTag::SendPrompt => {
                if let Err(e) = res {
                    self.state.running = false;
                    self.state.last_error = Some(format!("发送失败：{e}"));
                }
            }
            InvokeTag::ApprovalDone(_id) => {}
            InvokeTag::Generic(what) => {
                if what == "abort" {
                    self.state.running = false;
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

    fn select_session(&mut self, session_id: &str, cx: &mut Context<Self>) {
        self.state.select_session(session_id);
        if let Some(b) = &self.bridge {
            b.invoke("pi_watch_sessions", json!({ "sessions": [session_id] }));
            let rx = b.invoke_pi(json!({ "type": "get_history", "sessionId": session_id }));
            self.pending.push(PendingInvoke { receiver: rx, tag: InvokeTag::History(session_id.to_string()) });
        }
        self.scroll_handle.scroll_to_bottom();
        cx.notify();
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
        let Some(b) = self.bridge.as_ref() else {
            self.state.last_error = Some("本地宿主尚未连接".into());
            return;
        };
        let Some(session_id) = self.state.active_session_id.clone() else {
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
        self.scroll_handle.scroll_to_bottom();
        let req_id = format!("gpui-{}", uuid::Uuid::new_v4().simple());
        let steer = self.state.running;
        let rx = b.invoke(
            "pi_prompt",
            json!({
                "requestId": req_id,
                "text": text,
                "threadId": session_id,
                "sessionId": session_id,
                "cwd": cwd,
                "steer": steer,
            }),
        );
        self.pending.push(PendingInvoke { receiver: rx, tag: InvokeTag::SendPrompt });
        cx.notify();
    }

    fn resolve_approval(&mut self, approval_id: &str, approved: bool, remember: bool, cx: &mut Context<Self>) {
        let Some(b) = &self.bridge else { return };
        let sid = self.state.active_session_id.clone().unwrap_or_default();
        let rx = b.invoke_pi(json!({
            "type": "tool_confirm",
            "threadId": sid,
            "sessionId": sid,
            "approvalId": approval_id,
            "approved": approved,
            "remember": remember,
        }));
        self.state.resolve_approval(approval_id);
        self.pending.push(PendingInvoke { receiver: rx, tag: InvokeTag::ApprovalDone(approval_id.into()) });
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
        self.state.model_label = format!("{} / {}", model.provider, model.model_id);
        self.model_dropdown_open = false;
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

    fn choose_mode(&mut self, mode: &str, cx: &mut Context<Self>) {
        self.state.mode = mode.to_string();
        self.mode_dropdown_open = false;
        if let Some(b) = &self.bridge {
            let mut payload = json!({ "type": "set_mode", "mode": mode });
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

    // ---------------- 渲染辅助 ----------------

    fn render_sidebar(&mut self, cx: &mut Context<Self>) -> impl IntoElement {
        let query = self.sidebar_query.to_lowercase();
        let show_arch = self.show_archived;
        let active = self.state.active_session_id.clone();
        let items: Vec<AnyElement> = self
            .state
            .sessions
            .iter()
            .filter(|s| show_arch || !s.archived)
            .filter(|s| {
                if query.is_empty() {
                    return true;
                }
                s.display_title().to_lowercase().contains(&query)
            })
            .take(200)
            .map(|s| {
                let sid = s.id.clone();
                let title = s.display_title();
                let sub = if s.cwd.is_empty() {
                    String::new()
                } else {
                    s.cwd.rsplit('/').next().unwrap_or(&s.cwd).to_string()
                };
                let unread = s.unread;
                let is_active = active.as_deref() == Some(sid.as_str());
                div()
                    .id(SharedString::from(format!("sess-{sid}")))
                    .w_full()
                    .px(px(10.))
                    .py(px(7.))
                    .mx(px(6.))
                    .rounded(px(7.))
                    .cursor_pointer()
                    .when(is_active, |d| d.bg(theme::content(0.12)))
                    .when(!is_active, |d| d.hover(|h| h.bg(theme::content(0.06))))
                    .flex()
                    .flex_col()
                    .gap(px(2.))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(6.))
                            .when(unread, |d| {
                                d.child(div().w(px(6.)).h(px(6.)).rounded_full().bg(theme::accent_color()))
                            })
                            .child(
                                div()
                                    .text_size(px(13.))
                                    .text_color(theme::content(0.92))
                                    .whitespace_nowrap()
                                    .text_ellipsis()
                                    .max_w(px(200.))
                                    .child(title),
                            ),
                    )
                    .child(
                        div()
                            .text_size(px(11.))
                            .text_color(theme::content(0.42))
                            .child(sub),
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.select_session(&sid, cx);
                    }))
                    .into_any_element()
            })
            .collect();

        div()
            .w(px(256.))
            .h_full()
            .flex_shrink_0()
            .bg(theme::shell_fill())
            .border_r_1()
            .border_color(theme::content(0.08))
            .flex()
            .flex_col()
            .child(
                div()
                    .px(px(14.))
                    .pt(px(14.))
                    .pb(px(10.))
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .text_size(px(15.))
                            .font_weight(gpui::FontWeight::BOLD)
                            .text_color(theme::content(0.95))
                            .child("Kova"),
                    )
                    .child(
                        div()
                            .id("new-session-btn")
                            .px(px(10.))
                            .py(px(4.))
                            .rounded(px(6.))
                            .cursor_pointer()
                            .bg(theme::accent_color().opacity(0.16))
                            .text_color(theme::accent_color())
                            .text_size(px(12.))
                            .child("＋ 新会话")
                            .on_click(cx.listener(|this, _, _, cx| this.create_new_session(cx))),
                    ),
            )
            .child(
                div()
                    .px(px(12.))
                    .pb(px(8.))
                    .child(self.search_input.clone()),
            )
            .child(
                div()
                    .px(px(14.))
                    .pb(px(4.))
                    .flex()
                    .items_center()
                    .justify_between()
                    .text_size(px(11.))
                    .text_color(theme::content(0.45))
                    .child(format!("会话 ({})", self.state.sessions.len()))
                    .child(
                        div()
                            .id("toggle-archived")
                            .cursor_pointer()
                            .child(if self.show_archived { "显示归档 ✓" } else { "归档" })
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.show_archived = !this.show_archived;
                                cx.notify();
                            })),
                    ),
            )
            .child(
                div()
                    .id("session-list-scroll")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .py(px(4.))
                    .children(items),
            )
            .child(
                div()
                    .w_full()
                    .px(px(12.))
                    .py(px(8.))
                    .border_t_1()
                    .border_color(theme::content(0.06))
                    .text_size(px(11.))
                    .text_color(theme::content(0.45))
                    .child(self.status_line.clone()),
            )
    }

    fn render_message(&self, msg: &ChatMessage, idx: usize, cx: &mut Context<Self>) -> AnyElement {
        let is_user = msg.role == "user";
        let mut inner = div().flex().flex_col().gap(px(8.)).w_full();

        for (bi, b) in msg.blocks.iter().enumerate() {
            match b {
                Block::Text(t) => {
                    inner = inner.child(render_markdown(t, &format!("m{idx}-b{bi}")));
                }
                Block::Reasoning(t) => {
                    inner = inner.child(
                        div()
                            .w_full()
                            .px(px(10.))
                            .py(px(6.))
                            .rounded(px(6.))
                            .bg(theme::content(0.04))
                            .border_l_2()
                            .border_color(theme::content(0.2))
                            .text_size(px(12.))
                            .text_color(theme::content(0.48))
                            .child(t.clone()),
                    );
                }
                Block::Tool {
                    id: _,
                    name,
                    input,
                    output,
                    is_error,
                } => {
                    let summary = tool_summary(name, input);
                    let out_preview = output.as_ref().map(|o| compact_value(o, 240));
                    inner = inner.child(
                        div()
                            .w_full()
                            .rounded(px(7.))
                            .border_1()
                            .border_color(if *is_error {
                                rgba(0xf8717144).into()
                            } else {
                                theme::content(0.1)
                            })
                            .bg(theme::content(0.03))
                            .px(px(10.))
                            .py(px(7.))
                            .flex()
                            .flex_col()
                            .gap(px(4.))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.))
                                    .text_size(px(12.))
                                    .child(
                                        div()
                                            .text_color(if *is_error {
                                                rgb(0xf87171).into()
                                            } else {
                                                theme::accent_color()
                                            })
                                            .child(if output.is_some() { "✓" } else { "⚙" }),
                                    )
                                    .child(
                                        div()
                                            .font_weight(gpui::FontWeight::MEDIUM)
                                            .text_color(theme::content(0.85))
                                            .child(name.clone()),
                                    )
                                    .child(
                                        div()
                                            .text_color(theme::content(0.6))
                                            .text_ellipsis()
                                            .max_w(px(560.))
                                            .child(summary),
                                    ),
                            )
                            .when_some(out_preview, |d, preview| {
                                d.child(
                                    div()
                                        .text_size(px(11.))
                                        .font_family("JetBrains Mono")
                                        .text_color(if *is_error {
                                            rgba(0xf87171cc).into()
                                        } else {
                                            theme::content(0.5)
                                        })
                                        .child(preview),
                                )
                            }),
                    );
                }
            }
        }

        if is_user {
            div()
                .w_full()
                .flex()
                .justify_end()
                .mb(px(6.))
                .child(
                    div()
                        .max_w(px(720.))
                        .px(px(14.))
                        .py(px(9.))
                        .rounded(px(12.))
                        .bg(theme::user_bubble_fill())
                        .text_color(theme::content(0.95))
                        .text_size(px(14.))
                        .line_height(px(22.))
                        .child(inner),
                )
                .into_any_element()
        } else {
            div()
                .w_full()
                .flex()
                .justify_start()
                .mb(px(8.))
                .child(
                    div()
                        .w_full()
                        .max_w(px(840.))
                        .px(px(4.))
                        .py(px(4.))
                        .child(inner),
                )
                .into_any_element()
        }
    }

    fn render_approvals(&self, cx: &mut Context<Self>) -> Vec<AnyElement> {
        self.state
            .approvals
            .iter()
            .map(|ap| {
                let aid = ap.approval_id.clone();
                let aid2 = ap.approval_id.clone();
                let aid3 = ap.approval_id.clone();
                let can_remember = ap.can_remember;
                let detail = tool_summary(&ap.tool_name, &ap.input);
                let full_input = compact_value(&ap.input, 600);
                div()
                    .w_full()
                    .max_w(px(840.))
                    .mb(px(10.))
                    .rounded(px(10.))
                    .border_1()
                    .border_color(theme::accent_color().opacity(0.4))
                    .bg(rgb(0x1e232d))
                    .px(px(14.))
                    .py(px(10.))
                    .flex()
                    .flex_col()
                    .gap(px(8.))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .text_size(px(13.))
                            .child(
                                div()
                                    .text_color(theme::accent_color())
                                    .font_weight(gpui::FontWeight::BOLD)
                                    .child("需要权限审批"),
                            )
                            .child(
                                div()
                                    .px(px(6.))
                                    .py(px(1.))
                                    .rounded(px(4.))
                                    .bg(theme::content(0.08))
                                    .text_color(theme::content(0.9))
                                    .text_size(px(12.))
                                    .child(ap.tool_name.clone()),
                            ),
                    )
                    .child(
                        div()
                            .text_size(px(12.))
                            .text_color(theme::content(0.75))
                            .font_family("JetBrains Mono")
                            .child(if full_input.len() < 120 { detail } else { full_input }),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .child(
                                div()
                                    .id(SharedString::from(format!("rej-{aid}")))
                                    .px(px(12.))
                                    .py(px(5.))
                                    .rounded(px(6.))
                                    .cursor_pointer()
                                    .bg(theme::content(0.08))
                                    .text_color(theme::content(0.85))
                                    .text_size(px(12.))
                                    .child("拒绝")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.resolve_approval(&aid, false, false, cx);
                                    })),
                            )
                            .child(
                                div()
                                    .id(SharedString::from(format!("ok-{aid2}")))
                                    .px(px(12.))
                                    .py(px(5.))
                                    .rounded(px(6.))
                                    .cursor_pointer()
                                    .bg(theme::accent_color())
                                    .text_color(rgb(0xffffff))
                                    .text_size(px(12.))
                                    .child("允许")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.resolve_approval(&aid2, true, false, cx);
                                    })),
                            )
                            .when(can_remember, |d| {
                                d.child(
                                    div()
                                        .id(SharedString::from(format!("ok-remember-{aid3}")))
                                        .px(px(12.))
                                        .py(px(5.))
                                        .rounded(px(6.))
                                        .cursor_pointer()
                                        .bg(theme::content(0.12))
                                        .text_color(theme::content(0.9))
                                        .text_size(px(12.))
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

    fn render_toolbar(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let cur_title = self
            .state
            .active_session_id
            .as_ref()
            .and_then(|sid| self.state.sessions.iter().find(|s| &s.id == sid))
            .map(|s| s.display_title())
            .unwrap_or_else(|| "未选择会话".into());

        div()
            .w_full()
            .h(px(44.))
            .px(px(16.))
            .flex()
            .items_center()
            .justify_between()
            .border_b_1()
            .border_color(theme::content(0.07))
            .bg(theme::background_base())
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(10.))
                    .child(
                        div()
                            .text_size(px(13.))
                            .font_weight(gpui::FontWeight::MEDIUM)
                            .text_color(theme::content(0.88))
                            .child(cur_title),
                    )
                    .when(self.state.running, |d| {
                        d.child(
                            div()
                                .text_size(px(11.))
                                .text_color(theme::accent_color())
                                .child("● 运行中"),
                        )
                    }),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .child(
                        div()
                            .id("terminal-toggle")
                            .px(px(10.))
                            .py(px(4.))
                            .rounded(px(6.))
                            .cursor_pointer()
                            .bg(if self.terminal_open {
                                theme::content(0.14)
                            } else {
                                theme::content(0.06)
                            })
                            .text_size(px(12.))
                            .text_color(theme::content(0.8))
                            .child("终端")
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.toggle_terminal(window, cx);
                            })),
                    ),
            )
    }

    fn render_composer(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let cur_model_label: SharedString = if self.state.model_label.is_empty() {
            "选择模型 ▾".into()
        } else {
            format!("{} ▾", self.state.model_label).into()
        };

        div()
            .w_full()
            .px(px(20.))
            .pt(px(6.))
            .pb(px(12.))
            .bg(theme::background_base())
            .flex()
            .justify_center()
            .child(
                div()
                    .w_full()
                    .max_w(px(860.))
                    .relative()
                    .flex()
                    .flex_col()
                    .rounded(px(12.))
                    .border_1()
                    .border_color(theme::composer_border(true))
                    .bg(theme::composer_fill())
                    .child(
                        div()
                            .w_full()
                            .px(px(14.))
                            .pt(px(10.))
                            .pb(px(4.))
                            .min_h(px(54.))
                            .child(self.composer_input.clone()),
                    )
                    .child(
                        div()
                            .w_full()
                            .px(px(12.))
                            .py(px(8.))
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(8.))
                                    // 模式选择按钮
                                    .child({
                                        let mode = self.state.mode.clone();
                                        div()
                                            .id("mode-picker-btn")
                                            .px(px(9.))
                                            .py(px(4.))
                                            .rounded(px(6.))
                                            .cursor_pointer()
                                            .bg(theme::content(0.07))
                                            .text_size(px(12.))
                                            .text_color(theme::content(0.85))
                                            .child(format!("{mode} ▾"))
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.mode_dropdown_open = !this.mode_dropdown_open;
                                                this.model_dropdown_open = false;
                                                cx.notify();
                                            }))
                                    })
                                    // 模型选择按钮
                                    .child(
                                        div()
                                            .id("model-picker-btn")
                                            .px(px(9.))
                                            .py(px(4.))
                                            .rounded(px(6.))
                                            .cursor_pointer()
                                            .bg(theme::content(0.07))
                                            .text_size(px(12.))
                                            .text_color(theme::content(0.88))
                                            .child(cur_model_label)
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.model_dropdown_open = !this.model_dropdown_open;
                                                this.mode_dropdown_open = false;
                                                cx.notify();
                                            })),
                                    ),
                            )
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(8.))
                                    .when(self.state.running, |d| {
                                        d.child(
                                            div()
                                                .id("abort-btn")
                                                .px(px(11.))
                                                .py(px(5.))
                                                .rounded(px(7.))
                                                .cursor_pointer()
                                                .bg(rgb(0xb91c1c))
                                                .text_color(rgb(0xffffff))
                                                .text_size(px(12.))
                                                .child("停止")
                                                .on_click(cx.listener(|this, _, _, cx| this.abort_turn(cx))),
                                        )
                                    })
                                    .child(
                                        div()
                                            .id("send-btn")
                                            .px(px(14.))
                                            .py(px(5.))
                                            .rounded(px(7.))
                                            .cursor_pointer()
                                            .bg(theme::accent_color())
                                            .text_color(rgb(0xffffff))
                                            .text_size(px(12.))
                                            .font_weight(gpui::FontWeight::MEDIUM)
                                            .child("发送")
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                let input = this.composer_input.clone();
                                                this.send_from_composer(&input, cx);
                                            })),
                                    ),
                            ),
                    ),
            )
    }

    fn render_dropdowns(&self, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let mut out: Vec<AnyElement> = Vec::new();
        if self.mode_dropdown_open {
            let mut list = div()
                .absolute()
                .bottom(px(54.))
                .left(px(0.))
                .w(px(180.))
                .rounded(px(10.))
                .border_1()
                .border_color(theme::content(0.12))
                .bg(theme::floating_fill())
                .shadow_lg()
                .p(px(4.))
                .flex()
                .flex_col();
            for (mode, label) in [
                ("agent", "Agent · 自主执行"),
                ("plan", "Plan · 先出计划"),
                ("ask", "Ask · 仅问答"),
            ] {
                let m = mode.to_string();
                list = list.child(
                    div()
                        .id(SharedString::from(format!("mode-opt-{mode}")))
                        .px(px(10.))
                        .py(px(6.))
                        .rounded(px(6.))
                        .cursor_pointer()
                        .hover(|h| h.bg(theme::content(0.08)))
                        .text_size(px(12.))
                        .text_color(theme::content(0.9))
                        .child(label)
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.choose_mode(&m, cx);
                        })),
                );
            }
            out.push(list.into_any_element());
        }
        if self.model_dropdown_open {
            let mut list = div()
                .id("model-dropdown-scroll")
                .absolute()
                .bottom(px(54.))
                .left(px(180.))
                .w(px(320.))
                .max_h(px(360.))
                .rounded(px(10.))
                .border_1()
                .border_color(theme::content(0.12))
                .bg(theme::floating_fill())
                .shadow_lg()
                .p(px(4.))
                .overflow_y_scroll();
            for m in self.models.iter().take(80) {
                let clone = m.clone();
                let label = format!("{} / {}", m.provider, m.label);
                list = list.child(
                    div()
                        .id(SharedString::from(format!("model-{}-{}", m.provider, m.model_id)))
                        .px(px(10.))
                        .py(px(6.))
                        .rounded(px(6.))
                        .cursor_pointer()
                        .hover(|h| h.bg(theme::content(0.08)))
                        .text_size(px(12.))
                        .text_color(theme::content(0.9))
                        .child(label)
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.choose_model(&clone, cx);
                        })),
                );
            }
            out.push(list.into_any_element());
        }
        out
    }
}

impl Focusable for KovaApp {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl Render for KovaApp {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        // 若 new_session 回调里还没填进 sidebar 等，处理 pending_draft_send 兜底
        let messages: Vec<AnyElement> = self
            .state
            .messages
            .iter()
            .enumerate()
            .map(|(i, m)| self.render_message(m, i, cx))
            .collect();
        let approvals = self.render_approvals(cx);
        let dropdowns = self.render_dropdowns(cx);

        let center: AnyElement = if let Some(err) = &self.bridge_error {
            div()
                .size_full()
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .gap(px(12.))
                .child(div().text_size(px(15.)).text_color(rgb(0xf87171)).child("无法连接本地宿主后端"))
                .child(
                    div()
                        .max_w(px(600.))
                        .text_size(px(12.))
                        .text_color(theme::content(0.7))
                        .child(err.clone()),
                )
                .into_any_element()
        } else {
            div()
                .flex_1()
                .min_h_0()
                .flex()
                .flex_col()
                .relative()
                .bg(theme::background_base())
                .child(self.render_toolbar(cx))
                .child(
                    div()
                        .id("messages-scroll")
                        .flex_1()
                        .min_h_0()
                        .overflow_y_scroll()
                        .track_scroll(&self.scroll_handle)
                        .py(px(16.))
                        .flex()
                        .flex_col()
                        .items_center()
                        .child(
                            div()
                                .w_full()
                                .max_w(px(880.))
                                .px(px(20.))
                                .flex()
                                .flex_col()
                                .when(self.state.history_loading, |d| {
                                    d.child(
                                        div()
                                            .text_color(theme::content(0.5))
                                            .text_size(px(13.))
                                            .child("加载历史消息…"),
                                    )
                                })
                                .when(self.state.messages.is_empty() && !self.state.history_loading, |d| {
                                    d.child(
                                        div()
                                            .w_full()
                                            .pt(px(80.))
                                            .flex()
                                            .flex_col()
                                            .items_center()
                                            .gap(px(10.))
                                            .child(
                                                div()
                                                    .text_size(px(22.))
                                                    .font_weight(gpui::FontWeight::BOLD)
                                                    .text_color(theme::content(0.9))
                                                    .child("Kova Native"),
                                            )
                                            .child(
                                                div()
                                                    .text_size(px(13.))
                                                    .text_color(theme::content(0.5))
                                                    .child("原生 GPUI 客户端 · 直连 Kova harness · 与桌面版共享数据"),
                                            ),
                                    )
                                })
                                .children(messages),
                        ),
                )
                .children(dropdowns)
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
                                    .py(px(8.))
                                    .rounded(px(8.))
                                    .bg(rgba(0x7f1d1d66))
                                    .text_color(rgb(0xfca5a5))
                                    .text_size(px(12.))
                                    .child(err),
                            )
                        }),
                )
                .child(self.render_composer(cx))
                .children(if self.terminal_open {
                    self.terminal_view.as_ref().map(|t| {
                        div()
                            .w_full()
                            .h(px(240.))
                            .flex_shrink_0()
                            .border_t_1()
                            .border_color(theme::content(0.1))
                            .bg(rgb(0x171717))
                            .child(t.clone())
                            .into_any_element()
                    })
                } else {
                    None
                })
                .into_any_element()
        };

        div()
            .size_full()
            .flex()
            .bg(theme::background_base())
            .text_color(theme::content(1.0))
            .font_family("PingFang SC")
            .track_focus(&self.focus)
            .child(self.render_sidebar(cx))
            .child(center)
    }
}

fn tool_summary(name: &str, input: &Value) -> String {
    let v = input;
    if let Some(cmd) = v.get("command").and_then(Value::as_str) {
        return cmd.chars().take(120).collect();
    }
    if let Some(p) = v
        .get("file_path")
        .or_else(|| v.get("path"))
        .and_then(Value::as_str)
    {
        return p.to_string();
    }
    if let Some(pat) = v.get("pattern").and_then(Value::as_str) {
        return pat.to_string();
    }
    let s = compact_value(v, 120);
    if s.is_empty() {
        name.to_string()
    } else {
        s
    }
}

fn compact_value(v: &Value, max_chars: usize) -> String {
    let s = match v {
        Value::String(s) => s.clone(),
        other => serde_json::to_string(other).unwrap_or_default(),
    };
    let s: String = s.chars().take(max_chars).collect();
    if v.to_string().chars().count() > max_chars {
        format!("{s}…")
    } else {
        s
    }
}
