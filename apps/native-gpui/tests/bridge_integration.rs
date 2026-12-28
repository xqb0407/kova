//! 用真实的 Rust bridge.rs + chat_state.rs 拉起 native-host 做集成验证（不需要弹 GUI 窗口）。
#[path = "../src/bridge.rs"]
mod bridge;
#[path = "../src/chat_state.rs"]
mod chat_state;

use bridge::{spawn_or_connect, BridgeConfig, BridgeEvent};
use chat_state::{ChatState};
use serde_json::json;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

fn home() -> PathBuf {
    PathBuf::from(std::env::var("HOME").unwrap())
}

fn copy_sandbox_data() -> PathBuf {
    let src = home().join("Library/Application Support/com.kova.assistant.dev");
    let dir = std::env::temp_dir().join(format!("kova-gpui-integ-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    if src.exists() {
        for f in ["state.db", "state.db-wal", "state.db-shm", "master.key.safe"] {
            let s = src.join(f);
            if s.exists() {
                std::fs::copy(s, dir.join(f)).unwrap();
            }
        }
    }
    dir
}

fn cleanup(data_dir: &Path, cred_file: &Path) {
    let _ = std::fs::remove_file(cred_file);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[test]
fn real_native_host_bridge_and_history_reconstruction() {
    let data_dir = copy_sandbox_data();
    let cred_file = data_dir.join("shared-credentials.json");
    // 显式设隔离环境变量，bridge 会透传
    unsafe {
        std::env::set_var("KOVA_CREDENTIALS_FILE", &cred_file);
        std::env::set_var("KOVA_DATA_DIR", &data_dir);
    }

    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let host_bundle = manifest_dir.parent().unwrap().join("native-host/dist/main-native.cjs");
    assert!(host_bundle.exists(), "native-host bundle 必须先构建: {}", host_bundle.display());

    let bridge = spawn_or_connect(BridgeConfig {
        host_bundle: Some(host_bundle),
        data_dir: data_dir.clone(),
        credentials_file: Some(cred_file.clone()),
        connect_port: None,
        token: None,
        node_bin: std::env::var("KOVA_NODE_BIN").unwrap_or_else(|_| format!("{}/.nvm/versions/node/v22.22.0/bin/node", home().display())),
    })
    .expect("bridge 应能拉起 native-host 并连上 WS");

    // 等待 list_sessions
    let rx = bridge.invoke_pi(json!({"type": "list_sessions", "limit": 20}));
    let res = rx.recv_timeout(Duration::from_secs(30)).expect("list_sessions 不应超时").expect("list_sessions 应成功");

    let mut state = ChatState::default();
    state.apply_sessions(&res);
    assert!(state.sessions.len() > 0, "真实 dev 库拷贝后应有会话");
    println!("[integ] 会话列表读取成功：{} 个会话", state.sessions.len());

    // 挑第一个非空会话读历史并用 ChatState 重建
    let target = state.sessions.iter().find(|s| !s.cwd.is_empty()).unwrap_or(&state.sessions[0]).clone();
    // 按需把目标会话的转录 JSONL 拷进沙箱 sessions 目录（不碰源库）
    let src_sessions = home().join("Library/Application Support/com.kova.assistant.dev/sessions");
    let dst_sessions = data_dir.join("sessions");
    std::fs::create_dir_all(&dst_sessions).unwrap();
    let src_jsonl = src_sessions.join(format!("{}.jsonl", target.id));
    if src_jsonl.exists() {
        std::fs::copy(&src_jsonl, dst_sessions.join(format!("{}.jsonl", target.id))).unwrap();
    }
    state.select_session(&target.id);
    let hrx = bridge.invoke_pi(json!({"type": "get_history", "sessionId": target.id}));
    let hres = hrx.recv_timeout(Duration::from_secs(30)).expect("get_history 不应超时").expect("get_history 应成功");
    state.apply_history(&hres);
    println!("[integ] 选中会话 {} 解析出 {} 条 UI 消息", target.id, state.messages.len());
    assert!(state.messages.len() > 0, "目标会话应有历史消息");
    let has_content = state.messages.iter().any(|m| !m.blocks.is_empty());
    assert!(has_content, "消息中应有可渲染的 block");

    // 发一条真模型流式测试：开一个全新会话，避免干扰现有会话数据
    let cwd = home().join(".kova/acp").exists().then(|| "/tmp".to_string()).unwrap_or_else(|| "/tmp".into());
    let nrx = bridge.invoke_pi(json!({"type": "new_session", "cwd": cwd}));
    let nres = nrx.recv_timeout(Duration::from_secs(30)).expect("new_session 不应超时").expect("new_session 应成功");
    let nobj = chat_state::parse_loose(&nres);
    let sid = nobj.get("sessionId").and_then(|v| v.as_str()).unwrap_or("").to_string();
    assert!(!sid.is_empty(), "new_session 应返回 sessionId: {}", nobj);
    state.select_session(&sid);

    // 用 qwen3.8-flash-next 流式回复一句短口令
    bridge.invoke_pi(json!({"type":"set_model","provider":"custom-84264a4f","modelId":"qwen3.8-flash-next","sessionId":sid})).recv_timeout(Duration::from_secs(15)).ok();

    let prompt_rx = bridge.invoke("pi_prompt", json!({
        "requestId": format!("integ-{}", uuid::Uuid::new_v4().simple()),
        "text": "只回复：Kova GPUI 已接通。不要调用任何工具。",
        "threadId": sid,
        "sessionId": sid,
        "cwd": cwd
    }));
    // pi_prompt 立即返回（流走 chunk-batch）
    let _ = prompt_rx.recv_timeout(Duration::from_secs(10));

    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(75) {
        for ev in bridge.event_rx.try_iter() {
            if let BridgeEvent::KovaEvent { event, payload } = ev {
                if event == "pi-chunk-batch" {
                    if let Some(lines) = payload.as_array() {
                        for wire in lines {
                            if let Some(l) = wire.get("l").and_then(|v| v.as_str()) {
                                state.apply_wire_line(l);
                            }
                        }
                    }
                }
            }
        }
        let all_text: String = state.messages.iter().map(|m| m.text_joined()).collect();
        if all_text.contains("Kova GPUI") || all_text.contains("接通") {
            println!("[integ] ✓ 流式文本已实时归约到消息列表：{all_text}");
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }

    let final_text: String = state.messages.iter().map(|m| m.text_joined()).collect();
    assert!(final_text.contains("接通") || final_text.contains("GPUI") || final_text.contains("Kova"), "应收到模型流式回复，实际：{final_text}");

    bridge.shutdown();
    std::thread::sleep(Duration::from_millis(1500));
    cleanup(&data_dir, &cred_file);
}

#[test]
fn rust_client_pty_channel_bytes_reach_terminal_grid() {
    use alacritty_terminal::term::{Config, Term};
    use alacritty_terminal::grid::Dimensions;
    use alacritty_terminal::event::VoidListener;
    use alacritty_terminal::vte::ansi::{Processor, StdSyncHandler};

    struct Size { cols: usize, lines: usize }
    impl Dimensions for Size {
        fn total_lines(&self) -> usize { self.lines }
        fn screen_lines(&self) -> usize { self.lines }
        fn columns(&self) -> usize { self.cols }
    }

    let data_dir = std::env::temp_dir().join(format!("kova-gpui-pty-{}", std::process::id()));
    std::fs::create_dir_all(&data_dir).unwrap();
    unsafe {
        std::env::set_var("KOVA_DATA_DIR", &data_dir);
        std::env::set_var("KOVA_CREDENTIALS_FILE", data_dir.join("shared-credentials.json"));
    }
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let host_bundle = manifest_dir.parent().unwrap().join("native-host/dist/main-native.cjs");
    let bridge = spawn_or_connect(BridgeConfig {
        host_bundle: Some(host_bundle),
        data_dir: data_dir.clone(),
        credentials_file: Some(data_dir.join("shared-credentials.json")),
        connect_port: None,
        token: None,
        node_bin: format!("{}/.nvm/versions/node/v22.22.0/bin/node", home().display()),
    }).expect("connect bridge");

    let ch_id = "ch-rust-pty-test";
    let pty_id = format!("pty-test-{}", std::process::id());
    bridge.invoke("pty_open", json!({
        "id": pty_id,
        "cols": 80,
        "rows": 24,
        "onData": { "__ch__": ch_id },
    })).recv_timeout(Duration::from_secs(15)).unwrap().expect("pty_open ok");

    bridge.invoke("pty_write", json!({
        "id": pty_id,
        "data": "printf 'KVA_PTY_%{printf \"\"}OK\\n'\n".replace("%{printf \"\"}", ""),
    }));

    let mut raw = Vec::new();
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(10) {
        for ev in bridge.event_rx.try_iter() {
            if let BridgeEvent::ChannelData { id, data } = ev {
                if id == ch_id {
                    if let Some(arr) = data.as_array() {
                        if arr.is_empty() { continue; }
                        for n in arr { if let Some(b) = n.as_u64() { raw.push(b as u8); } }
                    }
                }
            }
        }
        if String::from_utf8_lossy(&raw).contains("KVA_PTY_OK") { break; }
        std::thread::sleep(Duration::from_millis(50));
    }

    bridge.invoke("pty_close", json!({ "id": pty_id }));
    assert!(String::from_utf8_lossy(&raw).contains("KVA_PTY_OK"), "PTY Channel 字节流未到达 Rust，实际：{}", String::from_utf8_lossy(&raw));

    // 用与 Terminal 组件相同的 VTE 解析器确认能进入 alacritty 网格（非空白字符）
    let mut term = Term::new(Config::default(), &Size { cols: 80, lines: 24 }, VoidListener);
    let mut proc = Processor::<StdSyncHandler>::new();
    proc.advance(&mut term, &raw);
    let mut non_empty = 0;
    for c in term.renderable_content().display_iter {
        if c.cell.c != ' ' && c.cell.c != '\0' { non_empty += 1; }
    }
    println!("[pty] 非空网格单元格数: {non_empty}");
    assert!(non_empty > 10, "终端网格应有渲染字符");

    bridge.shutdown();
    std::thread::sleep(Duration::from_millis(1200));
    let _ = std::fs::remove_dir_all(&data_dir);
}
