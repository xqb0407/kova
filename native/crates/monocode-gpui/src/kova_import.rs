//! 启动时把 Kova harness（native-host）中的会话与历史导入 MonoCode 原生 Store。
//!
//! 效果：MonoCode 的原生侧栏直接列出 Kova 的真实会话（标题、项目 cwd），
//! 点开走 MonoCode 原生 Store::load 渲染工具卡 / Markdown / Diff；
//! 继续发消息时 `provider="kova"` 通过 `provider_id` 接回同一个 Kova sessionId 继续跑（不走 ACP）。

use monocode_core::project_appearance::ProjectAppearance;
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

/// Kova 宿主项目表里的一项（主目录 + 多文件夹 + 名称/外观）。
#[derive(Clone, Debug, Default)]
pub struct KovaProject {
    pub id: String,
    pub display_name: Option<String>,
    pub appearance_json: Option<String>,
    pub archived: bool,
    pub hidden_from_sidebar: bool,
    pub primary: String,
    pub folders: Vec<String>,
}

pub struct ImportOutcome {
    pub newest_local_id: Option<i64>,
    pub newest_cwd: Option<String>,
    pub projects: Vec<KovaProject>,
}

fn parse_kova_projects(value: &Value) -> Vec<KovaProject> {
    let mut out = Vec::new();
    for p in value["projects"].as_array().into_iter().flatten() {
        let id = p["id"].as_str().unwrap_or("").to_string();
        if id.is_empty() { continue; }
        let mut folders: Vec<(bool, i64, String)> = p["folders"].as_array().into_iter().flatten()
            .filter_map(|f| {
                let path = f["path"].as_str().filter(|s| !s.is_empty())?.to_string();
                Some((f["isPrimary"].as_bool().unwrap_or(false), f["sortOrder"].as_i64().unwrap_or(0), path))
            })
            .collect();
        if folders.is_empty() { continue; }
        folders.sort_by_key(|(primary, order, _)| (!*primary, *order));
        let primary = folders[0].2.clone();
        let folders = folders.into_iter().map(|(_, _, path)| path).collect();
        out.push(KovaProject {
            id,
            display_name: p["displayName"].as_str().filter(|s| !s.trim().is_empty()).map(str::to_string),
            appearance_json: p["appearanceJson"].as_str().map(str::to_string),
            archived: p["archived"].as_bool().unwrap_or(false),
            hidden_from_sidebar: p["hiddenFromSidebar"].as_bool().unwrap_or(false),
            primary,
            folders,
        });
    }
    out
}

fn kova_data_dir_from_env() -> PathBuf {
    std::env::var_os("KOVA_DATA_DIR")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::var_os("HOME")
                .map(PathBuf::from)
                .unwrap_or_default()
                .join("Library/Application Support/com.kova.assistant.dev")
        })
}

/// 同步发一条 `pi_request` 给正在运行的 Kova 宿主（必要时拉起宿主）。
/// 用于把原生端的工作区/文件夹改动写回 Kova 项目注册表。
pub fn pi_request_now(payload: Value, timeout: Duration) -> Result<Value, String> {
    let data_dir = kova_data_dir_from_env();
    let ws = connect_native_host(&data_dir)?;
    let mut client = ImportClient { ws, seq: 0 };
    let result = client.pi(payload, timeout);
    client.ws.close();
    result
}

/// 复用一条 WS 连接按顺序发多条 `pi_request`（用于 composer 目录: 命令/子智能体/技能/MCP）。
pub fn pi_requests_now(payloads: Vec<Value>, timeout: Duration) -> Vec<Result<Value, String>> {
    if payloads.is_empty() {
        return Vec::new();
    }
    let data_dir = kova_data_dir_from_env();
    let ws = match connect_native_host(&data_dir) {
        Ok(ws) => ws,
        Err(error) => return payloads.into_iter().map(|_| Err(error.clone())).collect(),
    };
    let mut client = ImportClient { ws, seq: 0 };
    let results = payloads
        .into_iter()
        .map(|payload| client.pi(payload, timeout))
        .collect();
    client.ws.close();
    results
}

/// 在 Kova 宿主注册新工作区（主目录 + 附加文件夹 + 初始图标/颜色）。
pub fn save_kova_project(
    primary: &str,
    name: Option<&str>,
    folders: &[String],
    appearance: Option<&ProjectAppearance>,
) -> Result<Value, String> {
    if !host_sync_enabled() {
        return Ok(Value::Null);
    }
    let mut project = serde_json::json!({
        "folders": folders,
        "primaryPath": primary,
    });
    if let Some(name) = name.filter(|name| !name.trim().is_empty()) {
        project["name"] = serde_json::json!(name.trim());
    }
    if let Some(appearance) = appearance {
        let value = appearance.kova_json_value();
        if value.as_object().is_some_and(|object| !object.is_empty()) {
            project["appearanceJson"] = serde_json::json!(value.to_string());
        }
    }
    pi_request_now(
        serde_json::json!({ "type": "save_project", "project": project }),
        Duration::from_secs(8),
    )
}

/// 给已有项目追加一个附加文件夹（走 Kova 的 add_project_dir，保留名称与外观）。
pub fn add_kova_project_dir(primary: &str, path: &str) -> Result<Value, String> {
    if !host_sync_enabled() {
        return Ok(Value::Null);
    }
    pi_request_now(
        serde_json::json!({ "type": "add_project_dir", "cwd": primary, "path": path }),
        Duration::from_secs(8),
    )
}

/// 从已有项目移除一个附加文件夹。
pub fn remove_kova_project_dir(primary: &str, path: &str) -> Result<Value, String> {
    if !host_sync_enabled() {
        return Ok(Value::Null);
    }
    pi_request_now(
        serde_json::json!({ "type": "remove_project_dir", "cwd": primary, "path": path }),
        Duration::from_secs(8),
    )
}

fn host_sync_enabled() -> bool {
    std::env::var_os("KOVA_DATA_DIR").is_some_and(|value| !value.is_empty())
}

fn find_kova_project(primary: &str) -> Result<Value, String> {
    let list = pi_request_now(
        serde_json::json!({ "type": "list_projects", "includeArchived": true }),
        Duration::from_secs(8),
    )?;
    list["projects"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|project| {
            project["folders"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|folder| folder["isPrimary"].as_bool() == Some(true))
                .or_else(|| project["folders"].as_array().and_then(|folders| folders.first()))
                .and_then(|folder| folder["path"].as_str())
                == Some(primary)
        })
        .cloned()
        .ok_or_else(|| format!("Kova project not found: {primary}"))
}

/// 合并宿主 appearanceJson：保留未涉及字段，只写入本次变化的外观字段。
fn merge_kova_appearance(
    existing: Option<&str>,
    appearance: &ProjectAppearance,
    previous: &ProjectAppearance,
) -> Option<String> {
    let mut object = existing
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default();
    let color_changed = appearance.color != previous.color;
    let identity_changed = appearance.glyph != previous.glyph
        || appearance.avatar != previous.avatar
        || appearance.logo != previous.logo;
    if color_changed {
        match appearance.color.filter(|color| *color <= 0xffffff) {
            Some(color) => {
                object.insert("color".into(), serde_json::json!(format!("#{color:06x}")));
            }
            None => {
                object.remove("color");
            }
        }
    }
    if identity_changed {
        if appearance.glyph != previous.glyph {
            match appearance
                .glyph
                .as_deref()
                .filter(|glyph| monocode_core::project_appearance_data::is_glyph_value(glyph))
            {
                Some(glyph) => {
                    object.remove("avatar");
                    object.remove("image");
                    object.insert("glyph".into(), serde_json::json!(glyph));
                }
                None => {
                    object.remove("glyph");
                }
            }
        }
        if appearance.avatar != previous.avatar {
            match appearance
                .avatar
                .as_deref()
                .filter(|avatar| monocode_core::project_appearance_data::is_avatar_value(avatar))
            {
                Some(avatar) => {
                    object.remove("glyph");
                    object.remove("image");
                    object.insert("avatar".into(), serde_json::json!(avatar));
                }
                None => {
                    object.remove("avatar");
                }
            }
        }
        if appearance.logo.is_none() && previous.logo.is_some() {
            object.remove("image");
        }
    }
    if object.is_empty() {
        None
    } else {
        Some(Value::Object(object).to_string())
    }
}

/// 更新 Kova 项目名称与外观（图标 / 头像 / 颜色），同时保留宿主侧未涉及的字段
/// （例如旧图片 dataURL、背景等）。只有字段真的变化时才发请求。
pub fn update_kova_project_metadata(
    primary: &str,
    name: Option<&str>,
    appearance: &ProjectAppearance,
    previous: &ProjectAppearance,
) -> Result<(), String> {
    if !host_sync_enabled() {
        return Ok(());
    }
    let color_changed = appearance.color != previous.color;
    let identity_changed = appearance.glyph != previous.glyph
        || appearance.avatar != previous.avatar
        || appearance.logo != previous.logo;
    if name.is_none() && !color_changed && !identity_changed {
        return Ok(());
    }
    let existing = find_kova_project(primary)?;
    let id = existing["id"].as_str().ok_or("Kova project has no id")?;
    let mut project = serde_json::json!({ "id": id });
    if let Some(name) = name {
        let trimmed = name.trim();
        project["name"] = if trimmed.is_empty() {
            Value::Null
        } else {
            serde_json::json!(trimmed)
        };
    }
    let appearance_json = merge_kova_appearance(
        existing["appearanceJson"].as_str(),
        appearance,
        previous,
    );
    project["appearanceJson"] = match appearance_json {
        Some(json) => serde_json::json!(json),
        None => Value::Null,
    };
    pi_request_now(
        serde_json::json!({ "type": "save_project", "project": project }),
        Duration::from_secs(8),
    )?;
    Ok(())
}

/// 归档/取消归档 Kova 项目（同时同步宿主侧项目会话归档状态）。
pub fn set_kova_project_archived(primary: &str, archived: bool) -> Result<(), String> {
    if !host_sync_enabled() {
        return Ok(());
    }
    let project = find_kova_project(primary)?;
    let id = project["id"].as_str().ok_or("Kova project has no id")?;
    let payload = if archived {
        serde_json::json!({ "type": "delete_project", "projectId": id })
    } else {
        serde_json::json!({ "type": "restore_project", "projectId": id })
    };
    pi_request_now(payload, Duration::from_secs(15))?;
    Ok(())
}

/// 彻底删除 Kova 项目及其会话数据（与原生端删除确认文案一致）。
pub fn delete_kova_project(primary: &str) -> Result<(), String> {
    if !host_sync_enabled() {
        return Ok(());
    }
    let project = find_kova_project(primary)?;
    let id = project["id"].as_str().ok_or("Kova project has no id")?;
    pi_request_now(
        serde_json::json!({
            "type": "delete_project",
            "projectId": id,
            "permanent": true,
            "deleteData": true,
        }),
        Duration::from_secs(60),
    )?;
    Ok(())
}

/// 同步入口：连接（或拉起）native-host，拉项目/会话列表与快照写进 Store
fn same_directory(a: &str, b: &str) -> bool {
    let trim = |path: &str| path.trim_end_matches('/').to_string();
    trim(a) == trim(b)
}

/// 把 Kova 会话真实执行目录同步到本地 settings.worktree_cwd：
/// - 本地 Session.cwd 保持项目归组目录；
/// - 真实 cwd 与归组目录不同（worktree / 附加目录）时记入 worktree_cwd，
///   供 Conversation::execution_cwd、文件链接、审查和 Git 使用；
/// - 两者相同时清掉旧的 worktree_cwd，避免旧导入的路径残留覆盖真实 cwd。
fn sync_kova_execution_cwd(store: &Store, local_id: i64, group_cwd: &str, execution_cwd: &str) {
    let desired = (!same_directory(group_cwd, execution_cwd))
        .then(|| execution_cwd.to_string());
    let settings = match store.agent_settings(local_id) {
        Ok(Some(settings)) => settings,
        Ok(None) => monocode_core::agent::Settings::default(),
        Err(_) => return,
    };
    let mut settings = settings;
    let clear_removed = desired.is_some() && settings.worktree_removed;
    if settings.worktree_cwd != desired || clear_removed {
        settings.worktree_cwd = desired;
        if clear_removed {
            settings.worktree_removed = false;
        }
        let _ = store.save_agent_settings(local_id, &settings);
    }
}

pub fn import_kova_sessions(store_path: &Path, kova_data_dir: &Path, limit: usize) -> Result<ImportOutcome, String> {
    // 后台方式启动 host 供前端后续复用：这里 connect_native_host 拉起的进程是本进程的子进程，
    // 为了让它在 store_path 所属 App 生命周期内持续可用，下面会把 child 的 ppid 保持为本进程（std::mem::forget 防 drop kill）。
    let ws = connect_native_host(kova_data_dir)?;
    let mut client = ImportClient { ws, seq: 0 };
    let projects = client.pi(
        serde_json::json!({ "type": "list_projects", "includeArchived": true }),
        Duration::from_secs(15),
    ).ok().map(|v| parse_kova_projects(&v)).unwrap_or_default();
    let list = client.pi(serde_json::json!({ "type": "list_sessions", "limit": limit }), Duration::from_secs(20))?;
    let sessions = list["sessions"].as_array().cloned().unwrap_or_default();

    let mut store = Store::open_monocode(store_path)?;

    let existing = store.sessions().unwrap_or_default();
    let mut best_newest: Option<(u64, i64, String)> = None;

    for s in sessions {
        if s["archived"].as_bool().unwrap_or(false) { continue; }
        let sid = s["sessionId"].as_str().unwrap_or("").to_string();
        if sid.is_empty() { continue; }
        // 多文件夹 / worktree 会话：真实执行目录在 `cwd`（可能是 worktree 或附加目录），
        // 侧栏按项目主目录归组（与 Kova 桌面端 projectCwd 一致）。本地 Session.cwd 存
        // 归组目录，真实执行目录写进 settings.worktree_cwd，这样文件链接、审查、Git、
        // 文件树都从会话真正的工作目录解析，而不是从项目主目录。
        let project_primary = s["projectId"].as_str()
            .and_then(|id| projects.iter().find(|p| p.id == id))
            .map(|p| p.primary.clone());
        let actual_cwd = s["cwd"].as_str().filter(|c| !c.is_empty()).map(str::to_string);
        let cwd = s["projectCwd"].as_str().filter(|c| !c.is_empty())
            .map(str::to_string)
            .or(project_primary)
            .or_else(|| actual_cwd.clone())
            .unwrap_or_else(|| std::env::var("HOME").unwrap_or_else(|_| "/tmp".into()));
        let execution_cwd = actual_cwd.unwrap_or_else(|| cwd.clone());
        let title = s["name"].as_str().filter(|t| !t.trim().is_empty())
            .map(|s| s.to_string())
            .or_else(|| s["firstMessage"].as_str().filter(|m| !m.trim().is_empty()).map(|m| m.chars().take(50).collect::<String>()))
            .unwrap_or_else(|| "Kova 会话".to_string());
        let modified_ms = s["modified"].as_str()
            .and_then(|iso| chrono::DateTime::parse_from_rfc3339(iso).ok().map(|dt| dt.timestamp_millis().max(0) as u64))
            .unwrap_or(0);

        if let Some(existing_session) = existing.iter().find(|x| x.provider == "kova" && x.provider_id.as_deref() == Some(&sid)) {
            // 已在本地存在：不覆盖行、不动 updated_at，保持用户侧栏排序与本地实时流式结果；
            // 修正旧导入留在附加目录的 cwd，并补写 worktree_cwd（旧版本只存了 projectCwd，
            // 导致点会话里的文件链接时按主目录解析报 No such file）。
            if existing_session.cwd != cwd {
                let _ = store.set_cwd(existing_session.id, &cwd);
            }
            sync_kova_execution_cwd(&store, existing_session.id, &cwd, &execution_cwd);
            continue;
        }
        let created = store.create("kova", &cwd)?;
        let local_id = created.id;
        store.provider_id(local_id, &sid)?;
        store.title(local_id, &title)?;
        sync_kova_execution_cwd(&store, local_id, &cwd, &execution_cwd);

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
        ImportOutcome { newest_local_id: Some(id), newest_cwd: Some(cwd), projects }
    } else {
        ImportOutcome { newest_local_id: None, newest_cwd: None, projects }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kova_execution_cwd_keeps_group_cwd_and_worktree() {
        let store = Store::open(Path::new(":memory:")).unwrap();
        let session = store.create("kova", "/project").unwrap();
        let worktree = "/worktrees/feature";
        sync_kova_execution_cwd(&store, session.id, "/project", worktree);
        let settings = store.agent_settings(session.id).unwrap().unwrap();
        assert_eq!(settings.worktree_cwd.as_deref(), Some(worktree));
        assert!(!settings.worktree_removed);
        assert_eq!(store.sessions().unwrap()[0].cwd, "/project");

        // 回到主目录时清掉旧 worktree_cwd，文件链接不再落到旧目录。
        sync_kova_execution_cwd(&store, session.id, "/project", "/project/");
        let settings = store.agent_settings(session.id).unwrap().unwrap();
        assert!(settings.worktree_cwd.is_none());
    }

    #[test]
    fn kova_appearance_merge_updates_identity_and_keeps_unknown_fields() {
        let previous = ProjectAppearance {
            avatar: Some("gaze-01".into()),
            color: Some(0x3b82f6),
            ..Default::default()
        };
        let next = ProjectAppearance {
            glyph: Some("cat".into()),
            color: Some(0xef4444),
            ..Default::default()
        };
        let merged = merge_kova_appearance(
            Some(r##"{"avatar":"gaze-01","color":"#3b82f6","image":"data:image/png;base64,AA==","extra":1}"##),
            &next,
            &previous,
        )
        .unwrap();
        let value: Value = serde_json::from_str(&merged).unwrap();
        assert_eq!(value["glyph"], "cat");
        assert_eq!(value["color"], "#ef4444");
        assert_eq!(value["extra"], 1);
        assert!(value.get("avatar").is_none());
        assert!(value.get("image").is_none());

        // 恢复默认可清掉图标，颜色保持不变。
        let reset = merge_kova_appearance(Some(&merged), &ProjectAppearance {
            color: Some(0xef4444),
            ..Default::default()
        }, &next).unwrap();
        let value: Value = serde_json::from_str(&reset).unwrap();
        assert!(value.get("glyph").is_none());
        assert_eq!(value["color"], "#ef4444");
    }
}
