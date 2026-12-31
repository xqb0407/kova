//! Kova harness 原生接入（Kova 私有宿主协议 over `kova-native-host` WebSocket 桥）。
//!
//! 不走 ACP：直接连 Kova 的无 Electron 宿主后端 `native-host`，由它按桌面版宿主模式
//! 拉起 `kova-worker`（PI_SESSIONS_DIR + host_query），把 Kova 的 NDJSON 流式行
//! （thread_event / data-toolApproval / data-question / data-planningState / queue_update）
//! 原样翻译成 MonoCode 自身的 `Event` / `ToolCall` / `Approval` / `Question`。
//! UI 完全使用 MonoCode 现成组件与交互，逻辑 100% 来自 Kova harness。

use super::*;
use std::sync::atomic::AtomicU64;

/// 找到可执行 Node ≥ 22（native-host 运行需要 node:sqlite 与 node-pty）
fn find_node_binary(_request: &Request) -> String {
    if let Ok(p) = std::env::var("KOVA_NODE_BIN") {
        if !p.is_empty() {
            return p;
        }
    }
    for key in ["PATH"] {
        let _ = key;
    }
    let home = crate::accounts::home().unwrap_or_default();
    for cand in [
        format!("{}/.nvm/versions/node/v22.22.0/bin/node", home.display()),
        "/opt/homebrew/bin/node".to_string(),
        "/usr/local/bin/node".to_string(),
    ] {
        if PathBuf::from(&cand).exists() {
            return cand;
        }
    }
    "node".into()
}

fn resolve_node_in_env(request: &Request) -> String {
    let mut base = find_node_binary(request);
    if let Some(v) = request.settings.environment.get("KOVA_NODE_BIN") {
        if !v.is_empty() { base = v.clone(); }
    }
    base
}

fn find_host_bundle(request: &Request) -> Option<PathBuf> {
    if let Some(p) = request.settings.environment.get("KOVA_HOST_BUNDLE") {
        let pb = PathBuf::from(p);
        if pb.exists() { return Some(pb); }
    }
    if let Ok(p) = std::env::var("KOVA_HOST_BUNDLE") {
        let pb = PathBuf::from(&p);
        if pb.exists() { return Some(pb); }
    }
    // 本仓布局（kova worktree: native/crates/monocode-gpui → ../../../../apps/native-host/dist）
    // 编译期确定，换机后只要在 kova worktree 里编译就自动对上。
    let repo_relative = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../apps/native-host/dist/main-native.cjs");
    if repo_relative.exists() {
        return Some(repo_relative);
    }
    // 常见固定开发路径兜底
    for cand in [
        "/Users/herther/Desktop/kova-electron-worktrees/gpui-native/apps/native-host/dist/main-native.cjs",
        "/Users/herther/Desktop/kova-electron/apps/native-host/dist/main-native.cjs",
    ] {
        let pb = PathBuf::from(cand);
        if pb.exists() { return Some(pb); }
    }
    None
}

/// native-host 端点（从 stdout 拉起或发现已有）
struct HostEndpoint {
    port: u16,
    token: String,
}

/// 持有本进程拉起的 native-host Child（避免句柄提前 drop 丢失追踪；进程退出由后端自带看门狗兜底）
static OWNED_HOSTS: std::sync::OnceLock<std::sync::Mutex<Vec<std::process::Child>>> = std::sync::OnceLock::new();
fn keep_host_child(child: std::process::Child) {
    let slot = OWNED_HOSTS.get_or_init(|| std::sync::Mutex::new(Vec::new()));
    slot.lock().unwrap_or_else(|e| e.into_inner()).push(child);
}

/// 串行化 native-host 的发现/拉起：多会话并发首次启动时，若两个线程同时看到
/// endpoint 缺失并各自 spawn，第二个会因数据目录锁（instance-lock）以 exit 3 退出，
/// 表现为第二个会话直接失败。锁内二次检查 endpoint 即可让后来者复用到刚拉起的宿主。
static HOST_START_LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();

fn ensure_native_host(request: &Request, cancel: &AtomicBool) -> Result<HostEndpoint, String> {
    if let Some(port_str) = request.settings.environment.get("KOVA_HOST_PORT").cloned().or_else(|| std::env::var("KOVA_HOST_PORT").ok()) {
        if let Ok(port) = port_str.parse::<u16>() {
            let token = request.settings.environment.get("KOVA_HOST_TOKEN").cloned()
                .or_else(|| std::env::var("KOVA_HOST_TOKEN").ok())
                .unwrap_or_else(|| {
                    let dir = request.settings.environment.get("KOVA_DATA_DIR").cloned()
                        .or_else(|| std::env::var("KOVA_DATA_DIR").ok())
                        .unwrap_or_else(|| format!("{}/Library/Application Support/com.kova.assistant.dev", crate::accounts::home().unwrap_or_default().display()));
                    std::fs::read_to_string(PathBuf::from(dir).join("native-host/token")).unwrap_or_default().trim().to_string()
                });
            return Ok(HostEndpoint { port, token });
        }
    }

    let bundle = find_host_bundle(request).ok_or_else(|| {
        "未找到 Kova native-host bundle（apps/native-host/dist/main-native.cjs）。请先运行 node apps/native-host/scripts/build.mjs，或设置 KOVA_HOST_BUNDLE。".to_string()
    })?;
    let node_bin = resolve_node_in_env(request);
    let data_dir = request.settings.environment.get("KOVA_DATA_DIR").cloned()
        .or_else(|| std::env::var("KOVA_DATA_DIR").ok())
        .unwrap_or_else(|| format!("{}/Library/Application Support/com.kova.assistant.dev", crate::accounts::home().unwrap_or_default().display()));
    std::fs::create_dir_all(&data_dir).map_err(|e| e.to_string())?;

    // 从读取 endpoint / 拉起宿主到拿到 listening 全程串行；锁内会二次检查。
    let start_lock = HOST_START_LOCK.get_or_init(|| std::sync::Mutex::new(()));
    let _start_guard = start_lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());

    // 若该数据目录已有活着的 endpoint.json 指向的进程且 /healthz 通，直接复用
    let ep_file = PathBuf::from(&data_dir).join("native-host/endpoint.json");
    if let Ok(txt) = std::fs::read_to_string(&ep_file) {
        if let Ok(v) = serde_json::from_str::<Value>(&txt) {
            let pid = v["pid"].as_u64().unwrap_or(0) as i32;
            let port = v["port"].as_u64().unwrap_or(0) as u16;
            if pid > 0 && port > 0 && process_alive(pid) {
                let tok_file = v["tokenFile"].as_str().map(str::to_string).unwrap_or_else(|| PathBuf::from(&data_dir).join("native-host/token").to_string_lossy().to_string());
                if let Ok(tok) = std::fs::read_to_string(&tok_file) {
                    if !tok.trim().is_empty() {
                        return Ok(HostEndpoint { port, token: tok.trim().to_string() });
                    }
                }
            }
        }
    }

    // 自己拉起一个 native-host
    let mut cmd = Command::new(&node_bin);
    cmd.arg("--disable-warning=ExperimentalWarning")
        .arg(&bundle)
        .env("KOVA_DATA_DIR", &data_dir)
        .env("KOVA_NATIVE_RESTORE_REMOTE", "0")
        .env("KOVA_CREDENTIALS_FILE", PathBuf::from(&data_dir).join("shared-credentials.json"))
        .current_dir(bundle.parent().unwrap_or(std::path::Path::new(".")))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(workdir_data) = request.settings.environment.get("KOVA_DATA_DIR") {
        // 显式沙箱数据目录时不覆盖 credentials 文件为桌面真实路径（上面已指向 dataDir 内部）
        let _ = workdir_data;
    }
    for key in ["KOVA_WORKER_BIN", "KOVA_AUTOMATION_BIN", "KOVA_SECRET_BACKEND"] {
        if let Some(v) = request.settings.environment.get(key) {
            cmd.env(key, v);
        }
    }
    process::isolate(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("拉起 Kova native-host 失败: {e}"))?;
    let stdout = child.stdout.take().ok_or("native-host 无 stdout")?;
    let (tx, rx) = mpsc::channel::<String>();
    thread::spawn(move || {
        use std::io::BufRead;
        let r = std::io::BufReader::new(stdout);
        // 必须持续排空到 EOF：即使 rx 已释放也不能 break，否则 stdout 管道写满会卡死 native-host
        for line in r.lines() {
            match line {
                Ok(l) if !l.trim().is_empty() => {
                    eprintln!("[kova-native-host] {l}");
                    let _ = tx.send(l);
                }
                Ok(_) => {}
                Err(_) => break,
            }
        }
    });

    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(30) {
        if cancel.load(Ordering::Relaxed) {
            let _ = child.kill();
            return Err("Stopped".into());
        }
        match rx.recv_timeout(Duration::from_millis(200)) {
            Ok(l) => {
                if let Ok(v) = serde_json::from_str::<Value>(&l) {
                    if v["event"] == "native-host-listening" {
                        let port = v["port"].as_u64().unwrap_or(0) as u16;
                        let token_file = v["tokenFile"].as_str().map(PathBuf::from)
                            .unwrap_or_else(|| PathBuf::from(&data_dir).join("native-host/token"));
                        let token = std::fs::read_to_string(&token_file)
                            .or_else(|_| std::fs::read_to_string(PathBuf::from(&data_dir).join("native-host/token")))
                            .map(|s| s.trim().to_string()).unwrap_or_default();
                        if port > 0 && !token.is_empty() {
                            keep_host_child(child);
                            return Ok(HostEndpoint { port, token });
                        }
                    } else if v["event"] == "fatal" {
                        let msg = v["error"].as_str().unwrap_or("native-host fatal").to_string();
                        let _ = child.kill();
                        return Err(format!("Kova 宿主启动失败：{msg}"));
                    }
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if let Ok(Some(st)) = child.try_wait() {
                    return Err(format!("Kova native-host 提前退出 ({st})"));
                }
            }
            Err(_) => return Err("native-host stdout 断开".into()),
        }
    }
    let _ = child.kill();
    Err("等待 Kova native-host 就绪超时".into())
}

fn process_alive(pid: i32) -> bool {
    #[cfg(unix)]
    unsafe {
        libc::kill(pid, 0) == 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

// ==================== 基于 std 线程 + 同步 tungstenite 的 WS 客户端 ====================

enum WsCmd {
    Text(String),
    Close,
}

pub(super) enum WsMsg {
    Text(String),
    Closed(String),
}

pub struct HostClient {
    tx: mpsc::Sender<WsCmd>,
    rx: mpsc::Receiver<WsMsg>,
    seq: AtomicU64,
    inbox: std::collections::VecDeque<String>,
}

impl HostClient {
    pub fn connect(port: u16, token: &str, label: &str) -> Result<Self, String> {
        let label = label.to_string();
        use tungstenite::{connect, Message};
        let url = format!("ws://127.0.0.1:{port}/?token={token}&label={label}");
        let (mut ws, _) = connect(url.as_str()).map_err(|e| format!("WS 连接 native-host 失败: {e}"))?;
        ws.get_mut();
        let (cmd_tx, cmd_rx) = mpsc::channel::<WsCmd>();
        let (msg_tx, msg_rx) = mpsc::channel::<WsMsg>();

        // 读写线程：每 20ms 一次非阻塞/超时循环，既能及时把发送请求推出去，也能及时收事件
        thread::spawn(move || {
            #[cfg(unix)]
            if let tungstenite::stream::MaybeTlsStream::Plain(s) = ws.get_mut() {
                let _ = s.set_read_timeout(Some(Duration::from_millis(20)));
            }
            let hello = json!({ "type": "hello", "label": label }).to_string();
            let _ = ws.send(Message::Text(hello.into()));
            loop {
                while let Ok(cmd) = cmd_rx.try_recv() {
                    match cmd {
                        WsCmd::Text(t) => {
                            if ws.send(Message::Text(t.into())).is_err() {
                                let _ = msg_tx.send(WsMsg::Closed("ws send failed".into()));
                                return;
                            }
                        }
                        WsCmd::Close => {
                            let _ = ws.close(None);
                            return;
                        }
                    }
                }
                match ws.read() {
                    Ok(Message::Text(t)) => {
                        if msg_tx.send(WsMsg::Text(t.to_string())).is_err() {
                            return;
                        }
                    }
                    Ok(Message::Ping(p)) => { let _ = ws.send(Message::Pong(p)); }
                    Ok(Message::Close(_)) => {
                        let _ = msg_tx.send(WsMsg::Closed("ws closed".into()));
                        return;
                    }
                    Ok(_) => {}
                    Err(tungstenite::Error::Io(ref e)) if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut => continue,
                    Err(e) => {
                        let _ = msg_tx.send(WsMsg::Closed(e.to_string()));
                        return;
                    }
                }
            }
        });

        Ok(Self { tx: cmd_tx, rx: msg_rx, seq: AtomicU64::new(1), inbox: std::collections::VecDeque::new() })
    }

    pub fn send_raw(&self, v: Value) -> Result<(), String> {
        self.tx.send(WsCmd::Text(v.to_string())).map_err(|e| e.to_string())
    }

    fn recv_timeout(&self, dur: Duration) -> Option<WsMsg> {
        self.rx.recv_timeout(dur).ok()
    }

    pub(super) fn try_recv(&mut self) -> Option<WsMsg> {
        if let Some(text) = self.inbox.pop_front() {
            return Some(WsMsg::Text(text));
        }
        self.rx.try_recv().ok()
    }

    /// 同步请求-响应（在连接阶段或命令回复时用；流式阶段用循环手动消费以同时处理 events/controls）
    pub fn rpc(&mut self, cmd: &str, args: Value, timeout: Duration) -> Result<Value, String> {
        let req_id = format!("kh-{}", self.seq.fetch_add(1, Ordering::Relaxed));
        self.send_raw(json!({ "type": "invoke", "reqId": req_id, "cmd": cmd, "args": args }))?;
        let start = Instant::now();
        while start.elapsed() < timeout {
            match self.recv_timeout(Duration::from_millis(100)) {
                Some(WsMsg::Text(t)) => {
                    if let Ok(v) = serde_json::from_str::<Value>(&t) {
                        if v["type"] == "invoke_result" && v["reqId"] == req_id {
                            if v["ok"].as_bool().unwrap_or(false) {
                                return Ok(v.get("value").cloned().unwrap_or(Value::Null));
                            }
                            return Err(v["error"].as_str().unwrap_or("command failed").to_string());
                        }
                        self.inbox.push_back(t);
                    }
                }
                Some(WsMsg::Closed(reason)) => return Err(format!("ws closed: {reason}")),
                None => {}
            }
        }
        Err(format!("命令超时: {cmd}"))
    }

    pub fn pi_rpc(&mut self, payload: Value, timeout: Duration) -> Result<Value, String> {
        self.rpc("pi_request", json!({ "payload": payload, "timeoutMs": timeout.as_millis() as u64 }), timeout + Duration::from_secs(5))
    }

    pub fn close(&self) {
        let _ = self.tx.send(WsCmd::Close);
    }
}

// ==================== 模型目录（probe） ====================

/// pi_request 的 value 有时是 JSON 字符串、有时直接是对象。
fn rpc_json(res: &Value) -> Value {
    match res.as_str() {
        Some(text) => serde_json::from_str::<Value>(text).unwrap_or_else(|_| res.clone()),
        None => res.clone(),
    }
}

/// 读取 Kova 侧的默认/最近模型（与桌面端新会话优先级一致：lastUsed → 默认模型）。
fn model_preferences(client: &mut HostClient) -> (Option<String>, Option<String>) {
    let Ok(res) = client.pi_rpc(json!({ "type": "get_model" }), Duration::from_secs(10)) else {
        return (None, None);
    };
    let v = rpc_json(&res);
    let joined = |provider_key: &str, model_key: &str| -> Option<String> {
        let provider = v[provider_key].as_str().filter(|s| !s.is_empty())?;
        let model = v[model_key].as_str().filter(|s| !s.is_empty())?;
        Some(format!("{provider}/{model}"))
    };
    (
        joined("lastUsedProvider", "lastUsedModelId"),
        joined("provider", "modelId"),
    )
}

fn kova_catalog_json(client: &mut HostClient) -> Result<Value, String> {
    let (last_used, current) = model_preferences(client);
    let res = client.pi_rpc(json!({ "type": "list_models" }), Duration::from_secs(30))?;
    let parsed = rpc_json(&res);
    let models = parsed["models"].as_array().cloned().unwrap_or_default();
    let mut opts = Vec::new();
    let mut kova_models = Vec::new();
    for m in models {
        if m["authed"].as_bool() == Some(false) || m["enabled"].as_bool() == Some(false) { continue; }
        let provider = m["provider"].as_str().unwrap_or("");
        let provider_name = m["providerName"].as_str().filter(|s| !s.is_empty()).unwrap_or(provider);
        let id = m["id"].as_str().unwrap_or("");
        if provider.is_empty() || id.is_empty() { continue; }
        let name = m["name"].as_str().filter(|s| !s.is_empty()).unwrap_or(id);
        let combined = format!("{provider}/{id}");
        let supports_image = m["input"].as_array().map(|arr| arr.iter().any(|v| v == "image")).unwrap_or(false)
            || m["supportsImage"].as_bool().unwrap_or(false);
        let thinking_levels: Vec<String> = m["supportedThinkingLevels"].as_array().map(|arr| {
            arr.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()
        }).unwrap_or_default();

        let mut row_thoughts: Vec<Value> = vec![json!({"value": "off", "name": "关闭"})];
        for lvl in &thinking_levels {
            row_thoughts.push(json!({"value": lvl, "name": lvl}));
        }
        let row_current = if thinking_levels.iter().any(|l| l == "high") {
            "high"
        } else if let Some(first) = thinking_levels.first() {
            first.as_str()
        } else {
            "off"
        };
        opts.push(json!({
            "value": combined,
            "name": name,
            "kovaProvider": provider,
            "kovaProviderName": provider_name,
            "kovaVision": supports_image,
            "kovaThinkingLevels": thinking_levels,
            "configOptions": [{
                "type": "select", "id": "thought_level", "category": "thought_level",
                "name": "思考深度", "currentValue": row_current, "options": row_thoughts
            }],
        }));
        kova_models.push(json!({
            "value": combined,
            "provider": provider,
            "providerName": provider_name,
            "id": id,
            "name": name,
            "vision": supports_image,
            "thinkingLevels": thinking_levels,
        }));
        if opts.len() >= 600 { break; }
    }
    // 默认模型优先对齐 Kova 的 lastUsed / 全局默认（都不可用时落第一个可用模型），
    // 这样 acp_models 会把 default 标在真实会应答的模型上，UI 不再显示“请选择模型”。
    let chosen = |candidate: Option<String>| {
        candidate.filter(|target| {
            kova_models
                .iter()
                .any(|m| m["value"].as_str() == Some(target.as_str()))
        })
    };
    let current_value = chosen(last_used)
        .or_else(|| chosen(current))
        .or_else(|| kova_models.first().and_then(|m| m["value"].as_str().map(str::to_owned)))
        .unwrap_or_default();
    // 思考档位下拉（monocode 原生 effort 控件读取 thought_level configOption）
    let thought_levels: Vec<Value> = [
        ("off", "关闭"), ("minimal", "最小"), ("low", "轻度"),
        ("medium", "中"), ("high", "高"), ("xhigh", "很高"), ("max", "最高"),
    ].into_iter().map(|(v, label)| json!({"value": v, "name": label})).collect();

    Ok(json!({
        "kovaProviders": kova_models,
        "configOptions": [
            { "type": "select", "id": "model", "category": "model", "name": "Model", "currentValue": current_value, "options": opts },
            { "type": "select", "id": "thought_level", "category": "thought_level", "name": "思考深度", "currentValue": "high", "options": thought_levels }
        ]
    }))
}

// ==================== 模型、模式与权限档映射 ====================

/// monocode 的 AccessMode → Kova 的 approvalLevel
fn approval_for_access(access: AccessMode) -> &'static str {
    match access {
        AccessMode::ReadOnly => "ask",
        AccessMode::Supervised => "ask",
        AccessMode::AutoAcceptEdits => "workspace-write",
        AccessMode::Auto => "review",
        AccessMode::FullAccess => "auto",
    }
}

fn apply_session_model_and_mode(client: &mut HostClient, sid: &str, request: &Request) {
    let model = request.model.as_deref().or(request.settings.model.as_deref()).unwrap_or("");
    if let Some((p, m)) = model.split_once('/').filter(|(p, m)| !p.is_empty() && !m.is_empty()) {
        let _ = client.pi_rpc(json!({ "type": "set_model", "provider": p, "modelId": m, "sessionId": sid }), Duration::from_secs(15));
    }
    let mode = request
        .settings
        .kova_mode
        .as_deref()
        .filter(|m| matches!(*m, "agent" | "plan" | "ask" | "goal"))
        .unwrap_or(if request.settings.plan { "plan" } else { "agent" });
    let level = approval_for_access(request.settings.access);
    let _ = client.pi_rpc(json!({ "type": "set_mode", "mode": mode, "approvalLevel": level, "threadId": sid, "sessionId": sid }), Duration::from_secs(15));
    if let Some(effort) = &request.settings.effort {
        let valid = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
        if valid.contains(&effort.as_str()) {
            let _ = client.pi_rpc(json!({ "type": "set_thinking", "level": effort, "sessionId": sid }), Duration::from_secs(15));
        }
    }
}

// ==================== 工具转换辅助 ====================

fn tool_result_text(res: &Value) -> String {
    if let Some(s) = res.as_str() { return s.to_string(); }
    if let Some(arr) = res.get("content").and_then(Value::as_array) {
        let parts: Vec<String> = arr.iter().filter_map(|c| {
            if c["type"] == "text" { c["text"].as_str().map(|s| s.to_string()) } else { None }
        }).collect();
        if !parts.is_empty() { return parts.join("\n"); }
    }
    res.to_string()
}

fn format_approval_detail(input: &Value, note: Option<&str>) -> String {
    let body = if let Some(c) = input["command"].as_str() {
        c.to_string()
    } else {
        serde_json::to_string_pretty(input).unwrap_or_default()
    };
    match note {
        Some(n) if !n.is_empty() => format!("{n}\n\n{body}"),
        _ => body,
    }
}

fn build_question_event(q_payload: &Value) -> Option<Event> {
    let id = q_payload["questionId"].as_str()?.to_string();
    let qs = q_payload["questions"].as_array()?;
    let items: Vec<crate::agent::QuestionItem> = qs.iter().enumerate().map(|(i, q)| {
        let qid = format!("q-{i}");
        let options: Vec<crate::agent::QuestionOption> = q["options"].as_array().map(|arr| {
            arr.iter().enumerate().map(|(j, o)| {
                crate::agent::QuestionOption {
                    id: format!("o-{j}"),
                    label: o["title"].as_str().unwrap_or("").to_string(),
                    description: o["description"].as_str().unwrap_or("").to_string(),
                }
            }).collect()
        }).unwrap_or_default();
        let free_text = q["freeText"].as_bool().unwrap_or(false);
        crate::agent::QuestionItem {
            id: qid,
            prompt: q["title"].as_str().unwrap_or("").to_string(),
            multiple: q["multiSelect"].as_bool().unwrap_or(false),
            allow_custom: if free_text { true } else { q["allowOther"].as_bool().unwrap_or(true) },
            options,
        }
    }).collect();
    let auto_resolve_at = q_payload["expiresAt"]
        .as_str()
        .and_then(|text| chrono::DateTime::parse_from_rfc3339(text).ok())
        .map(|at| at.timestamp_millis().max(0) as u64);
    Some(Event::Question(crate::agent::Question {
        id,
        title: "Kova 提问".to_string(),
        items,
        auto_resolve_at,
    }))
}

fn match_option_ids(q_payload: &Value, answers: &[Vec<String>]) -> Value {
    let qs = q_payload["questions"].as_array().cloned().unwrap_or_default();
    let items: Vec<Value> = qs.iter().enumerate().map(|(i, q)| {
        let opts = q["options"].as_array().cloned().unwrap_or_default();
        let given = answers.get(i).cloned().unwrap_or_default();
        let mut selected_ids = Vec::new();
        let mut other_text: Option<String> = None;
        for a in &given {
            // 先按 label 匹配选项，再按 id（o-0）匹配
            let found = opts.iter().enumerate().find(|(j, o)| {
                o["title"].as_str() == Some(a.as_str()) || format!("o-{j}") == a.as_str()
            });
            if let Some((j, _)) = found {
                selected_ids.push(json!(format!("o-{j}")));
            } else if !a.trim().is_empty() {
                other_text = Some(match &other_text {
                    Some(prev) => format!("{prev}\n{a}"),
                    None => a.clone(),
                });
            }
        }
        let mut item = json!({ "questionId": format!("q-{i}"), "selectedIds": selected_ids });
        if let Some(ot) = other_text {
            item["otherText"] = json!(ot);
        }
        if item["selectedIds"].as_array().map(|a| a.is_empty()).unwrap_or(true) && item.get("otherText").is_none() {
            item["skipped"] = json!(true);
        }
        item
    }).collect();
    Value::Array(items)
}

// ==================== 轮内状态（跟踪流式文本/工具块状态，适配 monocode Transcript） ====================

struct StreamState {
    last_text_block: String,
    last_think_block: String,
    tools_sent: std::collections::HashSet<String>,
    tool_cache: std::collections::HashMap<String, crate::tool::ToolCall>,
    approvals: std::collections::HashMap<String, Value>, // approval_id -> tool_confirm 原始参数缓存（plan_exit 等）
    questions_raw: std::collections::HashMap<String, Value>, // question_id -> questions payload 原始快照
    expected_finishes: std::collections::HashSet<String>,
    /// agent_end 报错但错误分片可能被吞掉时的兜底错误文本。
    terminal_error: Option<String>,
}

impl StreamState {
    fn new() -> Self {
        Self {
            last_text_block: String::new(),
            last_think_block: String::new(),
            tools_sent: std::collections::HashSet::new(),
            tool_cache: std::collections::HashMap::new(),
            approvals: std::collections::HashMap::new(),
            questions_raw: std::collections::HashMap::new(),
            expected_finishes: std::collections::HashSet::new(),
            terminal_error: None,
        }
    }

    fn reset_partial(&mut self) {
        self.last_text_block.clear();
        self.last_think_block.clear();
    }

    /// 处理一行 NDJSON（来自 `pi-chunk-batch`），产出 monocode `Event`
    fn on_wire_line(&mut self, line: &str) -> Vec<Event> {
        let mut out = Vec::new();
        let Ok(v) = serde_json::from_str::<Value>(line) else { return out };

        if v["type"] == "thread_event" {
            let ev = &v["event"];
            match ev["type"].as_str().unwrap_or("") {
                "message_start" => {
                    self.reset_partial();
                    out.push(Event::BeginAssistant);
                }
                "message_update" => {
                    if let Some(d) = ev["assistantMessageEvent"].as_object() {
                        match d.get("type").and_then(Value::as_str).unwrap_or("") {
                            "text_delta" => {
                                if let Some(t) = d.get("delta").and_then(Value::as_str) {
                                    out.push(Event::Text(t.to_string()));
                                }
                            }
                            "thinking_delta" => {
                                if let Some(t) = d.get("delta").and_then(Value::as_str) {
                                    out.push(Event::Reasoning(t.to_string()));
                                }
                            }
                            _ => {}
                        }
                    }
                }
                "tool_execution_start" => {
                    let id = ev["toolCallId"].as_str().unwrap_or("").to_string();
                    let name = ev["toolName"].as_str().unwrap_or("tool").to_string();
                    let args = &ev["args"];
                    let mut tc = crate::tool::ToolCall::new(&id, &name);
                    tc.input = serde_json::to_string(args).unwrap_or_default();
                    self.tools_sent.insert(id.clone());
                    self.tool_cache.insert(id.clone(), tc.clone());
                    out.push(Event::Tool(tc));
                }
                "tool_execution_update" => {
                    let id = ev["toolCallId"].as_str().unwrap_or("").to_string();
                    if let Some(tc) = self.tool_cache.get_mut(&id) {
                        tc.output = tool_result_text(&ev["partialResult"]);
                        out.push(Event::Tool(tc.clone()));
                    }
                }
                "tool_execution_end" => {
                    let id = ev["toolCallId"].as_str().unwrap_or("").to_string();
                    let mut tc = self.tool_cache.get(&id).cloned().unwrap_or_else(|| crate::tool::ToolCall::new(&id, "tool"));
                    tc.state = if ev["isError"].as_bool().unwrap_or(false) {
                        crate::tool::ToolState::Failed
                    } else {
                        crate::tool::ToolState::Completed
                    };
                    tc.output = tool_result_text(&ev["result"]);
                    self.tool_cache.insert(id, tc.clone());
                    out.push(Event::Tool(tc));
                }
                "session_info_changed" => {
                    if let Some(name) = ev["name"].as_str().filter(|n| !n.trim().is_empty()) {
                        out.push(Event::Title(name.to_string()));
                    }
                }
                "compaction_start" => {
                    out.push(Event::Status("正在压缩上下文…".to_string()));
                }
                "compaction_end" => {
                    out.push(Event::Interjection {
                        text: "上下文已压缩".to_string(),
                        custom_type: "compaction".to_string(),
                        severity: None,
                    });
                }
                "agent_end" => {
                    let reason = ev["stopReason"].as_str().unwrap_or("");
                    if reason == "error" {
                        let msg = ev["errorMessage"]
                            .as_str()
                            .filter(|s| !s.trim().is_empty())
                            .unwrap_or("Agent 执行错误")
                            .to_string();
                        self.terminal_error = Some(msg.clone());
                        out.push(Event::Status(format!("错误：{msg}")));
                    } else if reason == "aborted" {
                        out.push(Event::Status("已停止".to_string()));
                    }
                }
                _ => {}
            }
            return out;
        }

        if let Some(chunk) = v.get("chunk") {
            match chunk["type"].as_str().unwrap_or("") {
                "data-toolApproval" => {
                    if let Some(data) = chunk.get("data") {
                        let id = data["approvalId"].as_str().unwrap_or("").to_string();
                        let name = data["toolName"].as_str().unwrap_or("tool");
                        let input = &data["input"];
                        let (title, detail) = if name == "plan_exit" {
                            let t = input["title"].as_str().unwrap_or("批准实施计划");
                            let rationale = input["rationale"].as_str().unwrap_or("");
                            let md = input["markdown"].as_str().unwrap_or("");
                            (format!("计划审批：{t}"), format!("{rationale}\n\n{md}"))
                        } else {
                            (format!("允许执行 {name}？"), format_approval_detail(input, data["note"].as_str()))
                        };
                        self.approvals.insert(id.clone(), data.clone());
                        out.push(Event::Approval(crate::agent::Approval {
                            id,
                            title,
                            detail,
                            can_remember: data["canRemember"].as_bool().unwrap_or(false) && name != "plan_exit",
                        }));
                    }
                }
                "data-question" => {
                    if let Some(data) = chunk.get("data") {
                        if let Some(q) = build_question_event(data) {
                            if let Event::Question(qv) = &q {
                                self.questions_raw.insert(qv.id.clone(), data.clone());
                            }
                            out.push(q);
                        }
                    }
                }
                "data-stopped" => {
                    out.push(Event::Interjection {
                        text: "已停止".to_string(),
                        custom_type: "stopped".to_string(),
                        severity: Some("warning".to_string()),
                    });
                }
                "data-interactionResolved" => {
                    if let Some(id) = chunk["data"]["interactionId"].as_str() {
                        // 只结算实际存在的类型，避免重复 resolved / 误发 QuestionResolved
                        let was_approval = self.approvals.remove(id).is_some();
                        let was_question = self.questions_raw.remove(id).is_some();
                        if was_approval {
                            out.push(Event::ApprovalResolved(id.to_string()));
                        }
                        if was_question {
                            out.push(Event::QuestionResolved(id.to_string()));
                        }
                    }
                }
                "context_changed" => {
                    // context_changed 顶层帧处理在下方
                }
                "finish" => {
                    // 由外层循环统一发 Done
                }
                "error" => {
                    let msg = chunk["errorText"].as_str().unwrap_or("Agent 流错误");
                    out.push(Event::Status(format!("错误：{msg}")));
                }
                _ => {}
            }
        }

        if v["type"] == "context_changed" {
            out.push(Event::Context {
                used: v["usedTokens"].as_u64(),
                window: v["contextWindow"].as_u64(),
            });
        }
        out
    }

    /// 处理 monocode 回传的 Control（审批、提问、插话）。全部非阻塞发送，避免流式期间丢帧。
    fn on_control(&mut self, client: &mut HostClient, sid: &str, control: Control) -> Vec<Event> {
        let mut out = Vec::new();
        match control.decision {
            Decision::Allow => {
                client.pi_invoke("tool_confirm", json!({
                    "threadId": sid, "sessionId": sid,
                    "approvalId": control.id, "approved": true, "remember": false
                }));
                self.approvals.remove(&control.id);
                out.push(Event::ApprovalResolved(control.id));
            }
            Decision::Session => {
                client.pi_invoke("tool_confirm", json!({
                    "threadId": sid, "sessionId": sid,
                    "approvalId": control.id, "approved": true, "remember": true
                }));
                self.approvals.remove(&control.id);
                out.push(Event::ApprovalResolved(control.id));
            }
            Decision::KeepOpen => {
                // 用户只是暂时收起卡片，保持后端等待状态，不做任何取消
            }
            Decision::Deny => {
                if self.questions_raw.contains_key(&control.id) {
                    self.questions_raw.remove(&control.id);
                    client.pi_invoke("question_answer", json!({
                        "threadId": sid, "sessionId": sid,
                        "questionId": control.id, "answers": [], "cancelled": true
                    }));
                    out.push(Event::QuestionResolved(control.id));
                } else {
                    client.pi_invoke("tool_confirm", json!({
                        "threadId": sid, "sessionId": sid,
                        "approvalId": control.id, "approved": false, "remember": false
                    }));
                    self.approvals.remove(&control.id);
                    out.push(Event::ApprovalResolved(control.id));
                }
            }
            Decision::Answer(answers) => {
                if let Some(q) = self.questions_raw.remove(&control.id) {
                    let formatted = match_option_ids(&q, &answers);
                    client.pi_invoke("question_answer", json!({
                        "threadId": sid, "sessionId": sid,
                        "questionId": control.id, "answers": formatted, "cancelled": false
                    }));
                    out.push(Event::QuestionResolved(control.id));
                } else {
                    // plan_exit 等非提问审批带修改意见拒绝：reason 传给 Kova
                    let reason = answers.into_iter().flatten().collect::<Vec<_>>().join("\n");
                    client.pi_invoke("tool_confirm", json!({
                        "threadId": sid, "sessionId": sid,
                        "approvalId": control.id, "approved": false, "reason": reason
                    }));
                    self.approvals.remove(&control.id);
                    out.push(Event::ApprovalResolved(control.id));
                }
            }
            Decision::Steer(msg) => {
                let text = msg.prepared_prompt.clone().unwrap_or_else(|| msg.text.clone());
                let req_id = if msg.id.is_empty() { format!("pi-{}", uuid::Uuid::new_v4().simple()) } else { msg.id.clone() };
                client.invoke_fire("pi_prompt", json!({
                    "requestId": req_id, "text": text,
                    "threadId": sid, "sessionId": sid, "steer": msg.steer
                }));
                self.expected_finishes.insert(req_id);
                out.push(Event::FollowUp(msg));
            }
        }
        out
    }
}

// ==================== 主入口：run 与 probe（供 provider.rs / catalog_for 调用） ====================

pub(super) fn catalog_probe(request: &Request, cancel: &Arc<AtomicBool>) -> Result<Option<Value>, String> {
    let host = ensure_native_host(request, cancel)?;
    let mut client = HostClient::connect(host.port, &host.token, "kova-catalog")?;
    let result = kova_catalog_json(&mut client);
    client.close();
    result.map(Some)
}

pub(super) fn run(
    request: Request,
    cancel: Arc<AtomicBool>,
    controls: Option<mpsc::Receiver<Control>>,
    probe: bool,
    compact: bool,
    mut emit: impl FnMut(Vec<Event>) -> Result<(), String>,
) -> Result<Option<Value>, String> {
    if probe {
        return catalog_probe(&request, &cancel);
    }
    let host = ensure_native_host(&request, &cancel)?;
    let label = format!("kova-{}", uuid::Uuid::new_v4().simple());
    let mut client = HostClient::connect(host.port, &host.token, &label)?;

    // 若当前 host 是刚拉起的新后端，等一下 sidecar 就绪（pi_request ping 探测）
    let start = Instant::now();
    loop {
        if cancel.load(Ordering::Relaxed) {
            client.close();
            return Err("Stopped".into());
        }
        match client.pi_rpc(json!({ "type": "ping" }), Duration::from_secs(5)) {
            Ok(v) if v.to_string().contains("pong") => break,
            _ => {
                if start.elapsed() > Duration::from_secs(45) {
                    client.close();
                    return Err("Kova Agent sidecar 启动超时".into());
                }
                thread::sleep(Duration::from_millis(400));
            }
        }
    }

    // 会话解析：provider_id 有值 = 继续已有 Kova 会话；否则新建会话
    let sid = if let Some(existing) = &request.provider_id {
        if !existing.is_empty() { existing.clone() } else { create_new_session(&mut client, &request)? }
    } else {
        create_new_session(&mut client, &request)?
    };

    apply_session_model_and_mode(&mut client, &sid, &request);
    emit(vec![Event::SessionId(sid.clone())])?;
    if let Some(m) = &request.model {
        if !m.is_empty() { emit(vec![Event::Model(m.clone())])?; }
    }

    client.invoke_fire("pi_watch_sessions", json!({ "sessions": [sid] }));
    if let Ok(info) = client.pi_rpc(json!({ "type": "context_info", "threadId": sid, "sessionId": sid }), Duration::from_secs(10)) {
        let obj: Value = info.as_str().and_then(|s| serde_json::from_str(s).ok()).unwrap_or(info);
        if let Some(w) = obj["contextWindow"].as_u64() {
            emit(vec![Event::Context { used: obj["usedTokens"].as_u64(), window: Some(w) }])?;
        }
    }

    let mut state = StreamState::new();

    // 上下文压缩（monocode 的 compact 操作）
    if compact {
        let _ = client.pi_rpc(
            json!({ "type": "compact", "threadId": sid, "sessionId": sid }),
            Duration::from_secs(180),
        );
        if let Ok(info) = client.pi_rpc(json!({ "type": "context_info", "threadId": sid, "sessionId": sid }), Duration::from_secs(10)) {
            let obj: Value = info.as_str().and_then(|s| serde_json::from_str(s).ok()).unwrap_or(info);
            if let Some(w) = obj["contextWindow"].as_u64() {
                emit(vec![Event::Context { used: obj["usedTokens"].as_u64(), window: Some(w) }])?;
            }
        }
        emit(vec![Event::Done])?;
        client.close();
        return Ok(None);
    }

    // 恢复在跑会话未结算的审批与提问卡
    if let Ok(pending) = client.pi_rpc(json!({ "type": "list_pending", "threadId": sid, "sessionId": sid }), Duration::from_secs(10)) {
        for ev in state.apply_pending_list(&pending) {
            let _ = emit(vec![ev]);
        }
    }

    let initial_text = request.settings.prepared_prompt.clone().unwrap_or_else(|| request.prompt.clone());
    let mut collected_text = String::new();
    if !initial_text.trim().is_empty() || !request.settings.attachments.is_empty() {
        let req_id = send_prompt_rpc(&client, &request, &sid, &initial_text);
        state.expected_finishes.insert(req_id);
    } else {
        emit(vec![Event::Done])?;
        client.close();
        return Ok(None);
    }

    let mut last_activity = Instant::now();
    let mut finish_drain_deadline: Option<Instant> = None;
    loop {
        if cancel.load(Ordering::Relaxed) {
            client.invoke_fire("pi_abort", json!({ "threadId": sid, "sessionId": sid }));
            emit(vec![Event::Status("已停止".into())])?;
            client.close();
            return Err("Stopped".into());
        }

        if let Some(controls) = &controls {
            while let Ok(ctrl) = controls.try_recv() {
                let evs = state.on_control(&mut client, &sid, ctrl);
                if !evs.is_empty() { emit(evs)?; }
            }
        }

        let mut got_any = false;
        while let Some(msg) = client.try_recv() {
            got_any = true;
            last_activity = Instant::now();
            match msg {
                WsMsg::Text(text) => {
                    let Ok(v) = serde_json::from_str::<Value>(&text) else { continue };
                    if v["type"] != "ipc" || v["channel"] != "kova-event" {
                        continue;
                    }
                    let Some(first) = v["args"].get(0) else { continue };
                    let ev_name = first["event"].as_str().unwrap_or("");
                    if ev_name == "pi-chunk-batch" {
                        if let Some(lines) = first["payload"].as_array() {
                            for line_obj in lines {
                                let Some(l) = line_obj["l"].as_str() else { continue };
                                let Ok(lv) = serde_json::from_str::<Value>(l) else { continue };

                                if !l.contains("text_delta") && !l.contains("thinking_delta") && !l.contains("reasoning-delta") && !l.contains("text-delta") {
                                }
                                if lv["type"] == "thread_event" {
                                    let ev_sid = lv["sessionId"].as_str().unwrap_or("");
                                    if !ev_sid.is_empty() && ev_sid != sid { continue; }
                                    if request.settings.text_only {
                                        collect_text_delta(&lv, &mut collected_text);
                                    }
                                    emit_vec(&state.on_wire_line(l), &mut emit)?;
                                    continue;
                                }
                                if lv["type"] == "context_changed" {
                                    if lv["sessionId"].as_str() == Some(sid.as_str()) {
                                        emit(vec![Event::Context {
                                            used: lv["usedTokens"].as_u64(),
                                            window: lv["contextWindow"].as_u64(),
                                        }])?;
                                    }
                                    continue;
                                }

                                let Some(chunk) = lv.get("chunk") else { continue };
                                let chunk_req = lv["id"].as_str().unwrap_or("");
                                let ctype = chunk["type"].as_str().unwrap_or("");

                                let is_expected = state.expected_finishes.contains(chunk_req);
                                let is_interaction = ctype.starts_with("data-") || ctype == "abort";
                                if !is_expected {
                                    if ctype == "start" && chunk_req.starts_with("pi-") {
                                        finish_drain_deadline = None;
                                        state.expected_finishes.insert(chunk_req.to_string());
                                    } else if !(is_interaction && !state.expected_finishes.is_empty()) {
                                        // 不属于本轮的广播帧（其他会话或其它连接的 finish）：忽略
                                        continue;
                                    }
                                }

                                if ctype == "finish" || ctype == "error" {
                                    state.expected_finishes.remove(chunk_req);
                                    if ctype == "error" {
                                        // 桌面端把 error 分片当本轮终结信号；这里必须转成 provider
                                        // Err，runtime 才会写入错误行并把状态显示给用户，而不是被
                                        // 随后的 Done 覆盖成“Ready”只剩一个空气泡。
                                        let msg_text = chunk["errorText"]
                                            .as_str()
                                            .filter(|s| !s.trim().is_empty())
                                            .unwrap_or("Agent 执行出错")
                                            .to_string();
                                        client.close();
                                        return Err(msg_text);
                                    }
                                    // 给同批可能紧接着到达的 steer 补发 finish 留一拍窗口
                                    // 如果在 drain 窗口内收到了新的正文/工具事件，说明轮次仍在推进（如 steer 并入），重新武装
                                    if !state.expected_finishes.is_empty() {
                                        finish_drain_deadline = None;
                                    }
                                    if state.expected_finishes.is_empty() {
                                        finish_drain_deadline.get_or_insert_with(|| Instant::now() + Duration::from_millis(200));
                                    }
                                    continue;
                                }

                                let evs = state.on_wire_line(l);
                                emit_vec(&evs, &mut emit)?;
                            }
                        }
                    } else if ev_name == "pi-exit" {
                        client.close();
                        return Err("Kova Agent sidecar 退出".into());
                    }
                }
                WsMsg::Closed(reason) => {
                    emit(vec![Event::Status(format!("与 Kova 宿主连接断开：{reason}")), Event::Done])?;
                    client.close();
                    return Err(format!("与 Kova 宿主连接断开：{reason}"));
                }
            }
        }

        if state.expected_finishes.is_empty() {
            let ready = finish_drain_deadline.map(|d| Instant::now() >= d).unwrap_or(false);
            if ready && !got_any {
                if let Some(error) = state.terminal_error.take() {
                    client.close();
                    return Err(error);
                }
                emit(vec![Event::Done])?;
                // Kova 的会话标题在轮末异步生成：Done 后再补拉一次并补发 Title，
                // 让侧栏/标签页显示与 Electron 桌面端一致的自动标题。
                if let Some(name) = fetch_session_title(&mut client, &sid) {
                    let _ = emit(vec![Event::Title(name)]);
                }
                break;
            }
        }

        let waiting_interaction = !state.approvals.is_empty() || !state.questions_raw.is_empty();
        if !waiting_interaction && last_activity.elapsed() > Duration::from_secs(600) {
            client.close();
            return Err("本轮响应超时（10 分钟无响应）".into());
        }
        if !got_any {
            thread::sleep(Duration::from_millis(15));
        }
    }
    client.close();
    if request.settings.text_only {
        return Ok(Some(json!({ "response": collected_text })));
    }
    Ok(None)
}


/// 轮末补拉会话标题：session_summary 的 summary.name（异步生成，最多重试 3 次）。
fn fetch_session_title(client: &mut HostClient, sid: &str) -> Option<String> {
    for attempt in 0..3 {
        if attempt > 0 {
            thread::sleep(Duration::from_millis(400));
        }
        let Ok(res) = client.pi_rpc(
            json!({ "type": "session_summary", "sessionId": sid }),
            Duration::from_secs(8),
        ) else {
            continue;
        };
        let v: Value = res
            .as_str()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or(res);
        if let Some(name) = v["summary"]["name"].as_str().filter(|n| !n.trim().is_empty()) {
            return Some(name.to_string());
        }
        if let Some(name) = v["name"].as_str().filter(|n| !n.trim().is_empty()) {
            return Some(name.to_string());
        }
    }
    None
}

fn emit_vec(evs: &[Event], emit: &mut impl FnMut(Vec<Event>) -> Result<(), String>) -> Result<(), String> {
    if !evs.is_empty() {
        emit(evs.to_vec())?;
    }
    Ok(())
}

fn collect_text_delta(v: &Value, out: &mut String) {
    let ev = &v["event"];
    if ev["type"] == "message_update" {
        if let Some(d) = ev["assistantMessageEvent"]["delta"].as_str() {
            if ev["assistantMessageEvent"]["type"] == "text_delta" {
                out.push_str(d);
            }
        }
    }
}

impl HostClient {
    pub fn invoke_fire(&self, cmd: &str, args: Value) {
        let req_id = format!("fire-{}", self.seq.fetch_add(1, Ordering::Relaxed));
        let _ = self.send_raw(json!({ "type": "invoke", "reqId": req_id, "cmd": cmd, "args": args }));
    }

    pub fn pi_invoke(&self, payload_type: &str, mut payload: Value) {
        payload["type"] = json!(payload_type);
        self.invoke_fire("pi_request", json!({ "payload": payload, "timeoutMs": 15000 }));
    }
}

impl StreamState {
    /// 把 list_pending 返回的未结算审批/提问恢复成 UI 卡片
    fn apply_pending_list(&mut self, res: &Value) -> Vec<Event> {
        let v: Value = res.as_str().and_then(|s| serde_json::from_str(s).ok()).unwrap_or_else(|| res.clone());
        let items = v["items"].as_array().or_else(|| v["pending"].as_array());
        let Some(items) = items else { return Vec::new() };
        let mut out = Vec::new();
        for item in items {
            let kind = item["kind"].as_str().unwrap_or("");
            let payload = item.get("payload").filter(|v| v.is_object()).unwrap_or(item);
            if kind == "question" || payload.get("questions").is_some() {
                let mut question_payload = payload.clone();
                if question_payload.get("questionId").and_then(Value::as_str).is_none() {
                    if let Some(id) = item["interactionId"].as_str().or_else(|| item["questionId"].as_str()) {
                        question_payload["questionId"] = json!(id);
                    }
                }
                if let Some(ev) = build_question_event(&question_payload) {
                    if let Event::Question(q) = &ev {
                        self.questions_raw.insert(q.id.clone(), question_payload);
                    }
                    out.push(ev);
                }
            } else {
                let mut approval_payload = payload.clone();
                if approval_payload.get("approvalId").and_then(Value::as_str).is_none() {
                    if let Some(id) = item["interactionId"].as_str().or_else(|| item["approvalId"].as_str()) {
                        approval_payload["approvalId"] = json!(id);
                    }
                }
                let id = approval_payload["approvalId"].as_str().unwrap_or("").to_string();
                if id.is_empty() { continue; }
                let name = approval_payload["toolName"].as_str().unwrap_or("tool");
                let input = &approval_payload["input"];
                let (title, detail) = if name == "plan_exit" {
                    let t = input["title"].as_str().unwrap_or("批准实施计划");
                    let rationale = input["rationale"].as_str().unwrap_or("");
                    let md = input["markdown"].as_str().unwrap_or("");
                    (format!("计划审批：{t}"), format!("{rationale}\n\n{md}"))
                } else {
                    (format!("允许执行 {name}？"), format_approval_detail(input, approval_payload["note"].as_str()))
                };
                self.approvals.insert(id.clone(), approval_payload.clone());
                out.push(Event::Approval(crate::agent::Approval {
                    id,
                    title,
                    detail,
                    can_remember: approval_payload["canRemember"].as_bool().unwrap_or(false) && name != "plan_exit",
                }));
            }
        }
        out
    }
}

fn create_new_session(client: &mut HostClient, request: &Request) -> Result<String, String> {
    let cwd = request.cwd.to_string_lossy().to_string();
    let mut payload = json!({ "type": "new_session", "cwd": cwd, "threadId": format!("pi-{}", uuid::Uuid::new_v4().simple()) });
    if let Some(model) = &request.model {
        if let Some((p, m)) = model.split_once('/') {
            payload["model"] = json!({ "provider": p, "modelId": m });
        }
    }
    let res = client.pi_rpc(payload, Duration::from_secs(30))?;
    let v: Value = if let Some(s) = res.as_str() { serde_json::from_str(s).unwrap_or(res) } else { res };
    v["sessionId"].as_str().map(|s| s.to_string()).ok_or_else(|| format!("new_session 响应缺少 sessionId: {v}"))
}

fn send_prompt_rpc(client: &HostClient, request: &Request, sid: &str, text: &str) -> String {
    let req_id = format!("pi-{}", uuid::Uuid::new_v4().simple());
    let cwd = request.cwd.to_string_lossy().to_string();
    let mut attachments = Vec::new();
    for p in &request.settings.attachments {
        if let Ok(meta) = std::fs::metadata(p) {
            if meta.is_file() {
                let ext = p.extension().and_then(|s| s.to_str()).unwrap_or("").to_lowercase();
                let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("file").to_string();
                attachments.push(json!({ "name": name, "mimeType": mime_for_ext(&ext), "path": p.to_string_lossy() }));
            }
        }
    }
    let mut args = json!({
        "requestId": req_id,
        "text": text,
        "threadId": sid,
        "sessionId": sid,
        "cwd": cwd,
        "steer": false,
    });
    if !attachments.is_empty() {
        args["attachments"] = Value::Array(attachments);
    }
    client.invoke_fire("pi_prompt", args);
    req_id
}

fn mime_for_ext(ext: &str) -> &'static str {
    match ext {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn data_question_chunk_becomes_question_event_with_full_contract() {
        let mut state = StreamState::new();
        let line = serde_json::json!({
            "id": "pi-test",
            "chunk": {
                "type": "data-question",
                "data": {
                    "questionId": "call_q1",
                    "expiresAt": "2026-12-31T12:00:00.000Z",
                    "questions": [{
                        "title": "选哪个方案？",
                        "multiSelect": false,
                        "allowOther": true,
                        "options": [
                            { "title": "方案 A", "description": "稳妥" },
                            { "title": "方案 B" }
                        ]
                    }]
                }
            }
        })
        .to_string();
        let events = state.on_wire_line(&line);
        let question = events.iter().find_map(|event| match event {
            Event::Question(question) => Some(question),
            _ => None,
        }).expect("question event");
        assert_eq!(question.id, "call_q1");
        assert_eq!(question.items.len(), 1);
        assert_eq!(question.items[0].prompt, "选哪个方案？");
        assert_eq!(question.items[0].options[0].id, "o-0");
        assert_eq!(question.items[0].options[0].label, "方案 A");
        assert!(question.auto_resolve_at.is_some());
        assert!(state.questions_raw.contains_key("call_q1"));
    }

    #[test]
    fn pending_question_payload_is_unwrapped_so_card_survives_reconnect() {
        let mut state = StreamState::new();
        let response = serde_json::json!({
            "type": "pending",
            "items": [{
                "interactionId": "call_q2",
                "kind": "question",
                "payload": {
                    "questionId": "call_q2",
                    "anchorToolCallId": "call_q2",
                    "questions": [{ "title": "继续吗？", "options": [{ "title": "继续" }] }]
                }
            }]
        });
        let events = state.apply_pending_list(&response);
        assert!(events.iter().any(|event| matches!(event, Event::Question(q) if q.id == "call_q2")));
        assert!(state.questions_raw.contains_key("call_q2"));
    }

    #[test]
    fn option_answers_map_back_to_kova_selected_ids_and_other_text() {
        let payload = serde_json::json!({
            "questionId": "call_q1",
            "questions": [
                { "title": "单选", "options": [{ "title": "A" }, { "title": "B" }] },
                { "title": "其他", "options": [] }
            ]
        });
        let answers = match_option_ids(&payload, &[vec!["B".into()], vec!["自定义".into()]]);
        assert_eq!(answers[0]["selectedIds"][0], "o-1");
        assert_eq!(answers[0]["questionId"], "q-0");
        assert_eq!(answers[1]["otherText"], "自定义");
        assert_eq!(answers[1]["questionId"], "q-1");
    }
}
