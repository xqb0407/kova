//! 启动时把 Kova harness（native-host）中的会话与历史导入 MonoCode 原生 Store。
//!
//! 效果：MonoCode 的原生侧栏直接列出 Kova 的真实会话（标题、项目 cwd），
//! 点开走 MonoCode 原生 Store::load 渲染工具卡 / Markdown / Diff；
//! 继续发消息时 `provider="kova"` 通过 `provider_id` 接回同一个 Kova sessionId 继续跑（不走 ACP）。

use monocode_core::store::Store;
use monocode_core::tool::{ToolCall, ToolState};
use monocode_core::transcript::Transcript;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

struct SimpleWs {
    ws: tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<std::net::TcpStream>>,
}

impl SimpleWs {
    fn connect(port: u16, token: &str) -> Result<Self, String> {
        let url = format!("ws://127.0.0.1:{port}/?token={token}&label=kova-import");
        let (mut ws, _) = tungstenite::connect(url.as_str())
            .map_err(|e| format!("WS 握手失败: {e}"))?;
        let _ = ws.send(tungstenite::Message::Text(
            serde_json::json!({ "type": "hello", "label": "kova-import" }).to_string().into(),
        ));
        if let tungstenite::stream::MaybeTlsStream::Plain(s) = ws.get_mut() {
            let _ = s.set_nodelay(true);
        }
        Ok(Self { ws })
    }

    fn send_text(&mut self, text: &str) -> Result<(), String> {
        self.ws.send(tungstenite::Message::Text(text.to_string().into())).map_err(|e| e.to_string())
    }

    fn read_text_until(&mut self, deadline: Instant) -> Result<Option<String>, String> {
        loop {
            if Instant::now() >= deadline {
                return Ok(None);
            }
            if let tungstenite::stream::MaybeTlsStream::Plain(s) = self.ws.get_mut() {
                let remain = deadline.saturating_duration_since(Instant::now());
                let _ = s.set_read_timeout(Some(remain.min(Duration::from_millis(500))));
            }
            match self.ws.read() {
                Ok(tungstenite::Message::Text(t)) => return Ok(Some(t.to_string())),
                Ok(tungstenite::Message::Ping(p)) => {
                    let _ = self.ws.send(tungstenite::Message::Pong(p));
                }
                Ok(tungstenite::Message::Close(_)) => return Ok(None),
                Ok(_) => {}
                Err(tungstenite::Error::Io(ref e))
                    if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut =>
                {
                    continue;
                }
                Err(e) => return Err(e.to_string()),
            }
        }
    }

    fn close(mut self) {
        let _ = self.ws.close(None);
    }
}

fn find_native_host_bundle() -> Option<PathBuf> {
    let repo_relative = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../apps/native-host/dist/main-native.cjs");
    if repo_relative.exists() {
        return Some(repo_relative);
    }
    if let Ok(p) = std::env::var("KOVA_HOST_BUNDLE") {
        let pb = PathBuf::from(p);
        if pb.exists() { return Some(pb); }
    }
    [
        "/Users/herther/Desktop/kova-electron-worktrees/gpui-native/apps/native-host/dist/main-native.cjs",
        "/Users/herther/Desktop/kova-electron/apps/native-host/dist/main-native.cjs",
    ]
    .into_iter()
    .map(PathBuf::from)
    .find(|p| p.exists())
}

fn connect_native_host(kova_data_dir: &Path) -> Result<SimpleWs, String> {
    let ep_file = kova_data_dir.join("native-host/endpoint.json");
    if let Ok(txt) = std::fs::read_to_string(&ep_file) {
        if let Ok(v) = serde_json::from_str::<Value>(&txt) {
            let pid = v["pid"].as_u64().unwrap_or(0) as i32;
            let port = v["port"].as_u64().unwrap_or(0) as u16;
            let alive = pid > 0 && unsafe { libc::kill(pid, 0) == 0 };
            if alive && port > 0 {
                let tok_file = v["tokenFile"].as_str().map(str::to_string)
                    .unwrap_or_else(|| kova_data_dir.join("native-host/token").to_string_lossy().to_string());
                if let Ok(tok) = std::fs::read_to_string(&tok_file) {
                    if let Ok(ws) = SimpleWs::connect(port, tok.trim()) {
                        return Ok(ws);
                    }
                }
            }
        }
    }

    let bundle = find_native_host_bundle().ok_or("找不到 Kova native-host bundle")?;
    let home = std::env::var("HOME").unwrap_or_default();
    let node = std::env::var("KOVA_NODE_BIN").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| {
        [format!("{home}/.nvm/versions/node/v22.22.0/bin/node"), "/opt/homebrew/bin/node".into()]
            .into_iter().find(|p| Path::new(p).exists()).unwrap_or_else(|| "node".into())
    });

    std::fs::create_dir_all(kova_data_dir).map_err(|e| e.to_string())?;
    let mut cmd = std::process::Command::new(&node);
    cmd.arg("--disable-warning=ExperimentalWarning")
        .arg(&bundle)
        .env("KOVA_DATA_DIR", kova_data_dir)
        .env("KOVA_NATIVE_RESTORE_REMOTE", "0")
        .env("KOVA_CREDENTIALS_FILE", kova_data_dir.join("shared-credentials.json"))
        .current_dir(bundle.parent().unwrap_or(Path::new(".")))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    let mut child = cmd.spawn().map_err(|e| format!("spawn native-host: {e}"))?;
    let stdout = child.stdout.take().ok_or("native-host 无 stdout")?;
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    std::thread::spawn(move || {
        use std::io::BufRead;
        let r = std::io::BufReader::new(stdout);
        for l in r.lines() {
            match l {
                Ok(line) => {
                    if !line.trim().is_empty() {
                        eprintln!("[kova-native-host] {line}");
                        let _ = tx.send(line);
                    }
                }
                Err(_) => break,
            }
        }
    });

    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(25) {
        match rx.recv_timeout(Duration::from_millis(200)) {
            Ok(l) => {
                if let Ok(v) = serde_json::from_str::<Value>(&l) {
                    if v["event"] == "native-host-listening" {
                        let port = v["port"].as_u64().unwrap_or(0) as u16;
                        let tf = v["tokenFile"].as_str().map(PathBuf::from)
                            .unwrap_or_else(|| kova_data_dir.join("native-host/token"));
                        let tok = std::fs::read_to_string(&tf)
                            .or_else(|_| std::fs::read_to_string(kova_data_dir.join("native-host/token")))
                            .map(|s| s.trim().to_string()).unwrap_or_default();
                        // 子进程托管给后端自看护；native-host 看门狗以 ppid 为准
                        std::mem::forget(child);
                        return SimpleWs::connect(port, &tok);
                    }
                    if v["event"] == "fatal" {
                        return Err(format!("native-host fatal: {}", v["error"].as_str().unwrap_or("")));
                    }
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                if let Ok(Some(st)) = child.try_wait() {
                    return Err(format!("native-host 提前退出: {st}"));
                }
            }
            Err(_) => break,
        }
    }
    Err("等待 native-host 超时".into())
}

struct ImportClient {
    ws: SimpleWs,
    seq: u64,
}

impl ImportClient {
    fn rpc(&mut self, cmd: &str, args: Value, timeout: Duration) -> Result<Value, String> {
        self.seq += 1;
        let req_id = format!("imp-{}", self.seq);
        self.ws.send_text(&serde_json::json!({ "type": "invoke", "reqId": req_id, "cmd": cmd, "args": args }).to_string())?;
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if let Some(text) = self.ws.read_text_until(deadline)? {
                if let Ok(v) = serde_json::from_str::<Value>(&text) {
                    if v["type"] == "invoke_result" && v["reqId"].as_str() == Some(&req_id) {
                        if v["ok"].as_bool().unwrap_or(false) {
                            return Ok(v.get("value").cloned().unwrap_or(Value::Null));
                        }
                        return Err(v["error"].as_str().unwrap_or("rpc err").to_string());
                    }
                }
            } else {
                break;
            }
        }
        Err(format!("rpc {cmd} timeout"))
    }

    fn pi(&mut self, payload: Value, timeout: Duration) -> Result<Value, String> {
        let res = self.rpc("pi_request", serde_json::json!({ "payload": payload, "timeoutMs": timeout.as_millis() as u64 }), timeout + Duration::from_secs(5))?;
        if let Some(s) = res.as_str() {
            Ok(serde_json::from_str(s).unwrap_or(res))
        } else {
            Ok(res)
        }
    }
}

fn user_text(m: &Value) -> String {
    match &m["content"] {
        Value::String(s) => s.clone(),
        Value::Array(arr) => arr.iter().filter_map(|c| {
            if c["type"] == "text" { c["text"].as_str().map(|s| s.to_string()) } else { None }
        }).collect::<Vec<_>>().join("\n"),
        _ => String::new(),
    }
}

fn push_seg(t: &mut Transcript, role: &str, text: &str, sent_at: Option<u64>) {
    if text.trim().is_empty() { return; }
    t.begin(role);
    if let Some(last) = t.rows.last_mut() {
        last.sent_at = sent_at;
    }
    t.append(text);
}

/// 把 Kova PiAgentMessage[] 转换为 MonoCode 原生 Transcript 行
pub fn convert_snapshot_to_transcript(messages: &[Value]) -> Transcript {
    let mut t = Transcript::default();
    let mut open_tools: std::collections::HashMap<String, usize> = std::collections::HashMap::new();

    for m in messages {
        let role = m["role"].as_str().unwrap_or("");
        let ts = m["timestamp"].as_u64();
        match role {
            "user" => {
                let text = user_text(m);
                if text.contains("[[capability-reminder]]") || text.contains("[[subagent-report]]") {
                    continue;
                }
                push_seg(&mut t, "user", &text, ts);
            }
            "assistant" => {
                if let Some(content) = m["content"].as_array() {
                    for c in content {
                        match c["type"].as_str().unwrap_or("") {
                            "text" => push_seg(&mut t, "assistant", c["text"].as_str().unwrap_or(""), ts),
                            "thinking" => push_seg(&mut t, "reasoning", c["thinking"].as_str().unwrap_or(""), ts),
                            "toolCall" => {
                                let id = c["id"].as_str().unwrap_or("").to_string();
                                let name = c["name"].as_str().unwrap_or("tool").to_string();
                                let mut call = ToolCall::new(&id, &name);
                                call.input = serde_json::to_string(&c["arguments"]).unwrap_or_else(|_| "{}".into());
                                call.state = ToolState::Running;
                                t.begin("tool");
                                t.rows.last_mut().unwrap().text = serde_json::to_string(&call).unwrap_or_default();
                                let ix = t.rows.len() - 1;
                                open_tools.insert(id, ix);
                            }
                            _ => {}
                        }
                    }
                }
            }
            "toolResult" => {
                let id = m["toolCallId"].as_str().unwrap_or("");
                let is_err = m["isError"].as_bool().unwrap_or(false);
                let out = match &m["content"] {
                    Value::Array(arr) => arr.iter().filter_map(|c| c["text"].as_str()).collect::<Vec<_>>().join("\n"),
                    Value::String(s) => s.clone(),
                    _ => m["content"].to_string(),
                };
                if let Some(&ix) = open_tools.get(id) {
                    if let Ok(mut call) = serde_json::from_str::<ToolCall>(&t.rows[ix].text) {
                        call.output = out;
                        call.state = if is_err { ToolState::Failed } else { ToolState::Completed };
                        t.rows[ix].text = serde_json::to_string(&call).unwrap_or_default();
                    }
                }
            }
            _ => {}
        }
    }
    t
}

pub struct ImportOutcome {
    pub newest_local_id: Option<i64>,
    pub newest_cwd: Option<String>,
}

/// 同步入口：连接（或拉起）native-host，拉会话列表与快照写进 Store
pub fn import_kova_sessions(store_path: &Path, kova_data_dir: &Path, limit: usize) -> Result<ImportOutcome, String> {
    // 后台方式启动 host 供前端后续复用：这里 connect_native_host 拉起的进程是本进程的子进程，
    // 为了让它在 store_path 所属 App 生命周期内持续可用，下面会把 child 的 ppid 保持为本进程（std::mem::forget 防 drop kill）。
    let ws = connect_native_host(kova_data_dir)?;
    let mut client = ImportClient { ws, seq: 0 };
    let list = client.pi(serde_json::json!({ "type": "list_sessions", "limit": limit }), Duration::from_secs(20))?;
    let sessions = list["sessions"].as_array().cloned().unwrap_or_default();

    let mut store = Store::open_monocode(store_path)?;

    let existing = store.sessions().unwrap_or_default();
    let mut best_newest: Option<(u64, i64, String)> = None;

    for s in sessions {
        if s["archived"].as_bool().unwrap_or(false) { continue; }
        let sid = s["sessionId"].as_str().unwrap_or("").to_string();
        if sid.is_empty() { continue; }
        let cwd = s["cwd"].as_str().filter(|c| !c.is_empty())
            .or_else(|| s["projectCwd"].as_str().filter(|c| !c.is_empty()))
            .unwrap_or("")
            .to_string();
        let cwd = if cwd.is_empty() { std::env::var("HOME").unwrap_or_else(|_| "/tmp".into()) } else { cwd };
        let title = s["name"].as_str().filter(|t| !t.trim().is_empty())
            .map(|s| s.to_string())
            .or_else(|| s["firstMessage"].as_str().filter(|m| !m.trim().is_empty()).map(|m| m.chars().take(50).collect::<String>()))
            .unwrap_or_else(|| "Kova 会话".to_string());
        let modified_ms = s["modified"].as_str()
            .and_then(|iso| chrono::DateTime::parse_from_rfc3339(iso).ok().map(|dt| dt.timestamp_millis().max(0) as u64))
            .unwrap_or(0);

        let is_existing = existing.iter().any(|x| x.provider == "kova" && x.provider_id.as_deref() == Some(&sid));
        if is_existing {
            // 已在本地存在：不覆盖行、不动 updated_at，保持用户侧栏排序与本地实时流式结果
            continue;
        }
        let created = store.create("kova", &cwd)?;
        let local_id = created.id;
        store.provider_id(local_id, &sid)?;
        store.title(local_id, &title)?;

        if let Ok(v) = client.pi(serde_json::json!({ "type": "thread_snapshot", "threadId": sid, "sessionId": sid }), Duration::from_secs(15)) {
            if let Some(msgs) = v["snapshot"]["messages"].as_array() {
                let tr = convert_snapshot_to_transcript(msgs);
                if !tr.rows.is_empty() {
                    store.write_rows(local_id, 0, &tr.rows)?;
                    store.title(local_id, &title)?;
                    if let Some(model) = last_model_of(msgs) {
                        if let Ok(Some(mut settings)) = store.agent_settings(local_id) {
                            settings.model = Some(model);
                            let _ = store.save_agent_settings(local_id, &settings);
                        }
                    }
                    let is_newest = best_newest.as_ref().map_or(true, |(ts, _, _)| modified_ms >= *ts);
                    if is_newest {
                        best_newest = Some((modified_ms, local_id, cwd.clone()));
                    }
                }
            }
        }
    }
    client.ws.close();

    let outcome = if let Some((_, id, cwd)) = best_newest {
        ImportOutcome { newest_local_id: Some(id), newest_cwd: Some(cwd) }
    } else {
        ImportOutcome { newest_local_id: None, newest_cwd: None }
    };
    Ok(outcome)
}

fn last_model_of(msgs: &[Value]) -> Option<String> {
    for m in msgs.iter().rev() {
        if m["role"].as_str() == Some("assistant") {
            let p = m["provider"].as_str().unwrap_or("");
            let id = m["model"].as_str().unwrap_or("");
            if !p.is_empty() && !id.is_empty() {
                return Some(format!("{p}/{id}"));
            }
        }
    }
    None
}
