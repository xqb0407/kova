//! 与 `native-host`（Kova 无 Electron 宿主后端）通信的桥接客户端。
//!
//! 架构：
//! - 一个独立 std 线程负责 tungstenite WebSocket 读写（ws://127.0.0.1:<port>，token 鉴权）。
//! - UI 线程通过 `BridgeHandle::invoke(cmd, args)` 异步发送请求，返回 `InvokeFuture`
//!   （底层用 std mpsc 同步 channel，由 GPUI 任务轮询 `try_recv` 结算，不依赖 tokio）。
//! - 所有事件（`pi-chunk-batch` / `pi-exit` / `kova-channel` / `kova-host-notification` 等）
//!   原样投递到 UI 的 `crossbeam_channel::Receiver<BridgeEvent>`，由 UI 每 25ms 批量消费。
//! - `spawn_or_connect` 负责拉起（或附加到已在运行的）native-host 进程，进程退出时负责收尸。

use anyhow::{anyhow, Context as _, Result};
use crossbeam_channel::{unbounded, Receiver, Sender};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::Read as _;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};
use tungstenite::{connect, http, Message};
use tungstenite::stream::MaybeTlsStream;

pub type InvokeReceiver = mpsc::Receiver<Result<Value, String>>;

#[derive(Clone, Debug)]
pub enum BridgeEvent {
    Connected,
    Disconnected(String),
    /// kova-event 广播：`{"event": "...", "payload": ...}`
    KovaEvent {
        event: String,
        payload: Value,
    },
    /// 其它 IPC 通道（例如菜单/快捷键/更新）
    RawIpc {
        channel: String,
        args: Value,
    },
    /// Channel 字节/数据回推（PTY 输出等）：args = [{"id": "ch-...", "data": ...}]
    ChannelData {
        id: String,
        data: Value,
    },
    UiRequest {
        ui_req_id: String,
        kind: String,
        payload: Value,
    },
}

enum Outgoing {
    Send(String),
}

/// 可 Clone 的轻量发送器（给 PTY 闭包等在非 UI 上下文捕获使用）
#[derive(Clone)]
pub struct BridgeSender {
    tx: Sender<Outgoing>,
    pending: Arc<Mutex<HashMap<String, mpsc::Sender<Result<Value, String>>>>>,
    seq: Arc<AtomicU64>,
}

impl BridgeSender {
    pub fn invoke(&self, cmd: &str, args: Value) {
        let req_id = format!("bg-{}", self.seq.fetch_add(1, Ordering::Relaxed));
        let frame = json!({ "type": "invoke", "reqId": req_id, "cmd": cmd, "args": args }).to_string();
        let _ = self.tx.send(Outgoing::Send(frame));
    }
}

pub struct BridgeHandle {
    tx: Sender<Outgoing>,
    pending: Arc<Mutex<HashMap<String, mpsc::Sender<Result<Value, String>>>>>,
    seq: Arc<AtomicU64>,
    pub event_rx: Receiver<BridgeEvent>,
    event_tx: Sender<BridgeEvent>,
    child: Arc<Mutex<Option<Child>>>,
}

impl BridgeHandle {
    pub fn sender(&self) -> BridgeSender {
        BridgeSender {
            tx: self.tx.clone(),
            pending: self.pending.clone(),
            seq: self.seq.clone(),
        }
    }
}

impl BridgeHandle {
    /// 发送一条桌面命令（与 Electron `invoke(cmd, args)` 同契约）。
    pub fn invoke(&self, cmd: &str, args: Value) -> InvokeReceiver {
        let req_id = format!(
            "gpui-{}-{}",
            self.seq.fetch_add(1, Ordering::Relaxed),
            uuid::Uuid::new_v4().simple()
        );
        let (otx, orx) = mpsc::channel();
        self.pending
            .lock()
            .unwrap()
            .insert(req_id.clone(), otx);
        let frame = json!({
            "type": "invoke",
            "reqId": req_id,
            "cmd": cmd,
            "args": args,
        })
        .to_string();
        if self.tx.send(Outgoing::Send(frame)).is_err() {
            self.pending.lock().unwrap().remove(&req_id);
            let (otx2, orx2) = mpsc::channel();
            let _ = otx2.send(Err("bridge disconnected".into()));
            return orx2;
        }
        orx
    }

    pub fn invoke_pi(&self, payload: Value) -> InvokeReceiver {
        self.invoke("pi_request", json!({ "payload": payload, "timeoutMs": 90_000 }))
    }

    pub fn reply_ui(&self, ui_req_id: &str, value: Value) {
        let frame = json!({ "type": "ui_reply", "uiReqId": ui_req_id, "value": value }).to_string();
        let _ = self.tx.send(Outgoing::Send(frame));
    }

    /// 优雅关闭后端并杀掉可能未退出的子进程（调用方在 App 退出前主动调用）。
    pub fn shutdown(&self) {
        let _ = self.tx.send(Outgoing::Send(
            json!({ "type": "quit_app", "reqId": "quit-gpui" }).to_string(),
        ));
        std::thread::sleep(Duration::from_millis(1500));
        if let Ok(mut guard) = self.child.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

pub struct BridgeConfig {
    /// 后端 bundle 路径（.../apps/native-host/dist/main-native.cjs）
    pub host_bundle: Option<std::path::PathBuf>,
    /// 数据目录（KOVA_DATA_DIR）
    pub data_dir: std::path::PathBuf,
    /// 凭据镜像路径（KOVA_CREDENTIALS_FILE，沙箱隔离铁律）
    pub credentials_file: Option<std::path::PathBuf>,
    /// 指定连接已运行的 host（host:port）
    pub connect_port: Option<u16>,
    pub token: Option<String>,
    pub node_bin: String,
}

/// 连接已经运行的 native-host 或拉起一个新的 native-host 并连上。
pub fn spawn_or_connect(cfg: BridgeConfig) -> Result<BridgeHandle> {
    let (token, port, owned_child) = if let Some(port) = cfg.connect_port {
        let token = match cfg.token {
            Some(t) => t,
            None => std::fs::read_to_string(cfg.data_dir.join("native-host/token"))?
                .trim()
                .to_string(),
        };
        (token, port, None)
    } else {
        let bundle = cfg
            .host_bundle
            .clone()
            .ok_or_else(|| anyhow!("KOVA_HOST_BUNDLE not configured"))?;
        let mut cmd = Command::new(&cfg.node_bin);
        cmd.arg("--disable-warning=ExperimentalWarning")
            .arg(&bundle)
            .env("KOVA_DATA_DIR", &cfg.data_dir)
            .env("KOVA_NATIVE_RESTORE_REMOTE", "0")
            .current_dir(bundle.parent().unwrap_or(std::path::Path::new(".")))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(cf) = &cfg.credentials_file {
            cmd.env("KOVA_CREDENTIALS_FILE", cf);
        }
        // 透传 sidecar 二进制路径（若环境指定）
        for key in ["KOVA_WORKER_BIN", "KOVA_AUTOMATION_BIN", "KOVA_SECRET_BACKEND"] {
            if let Ok(v) = std::env::var(key) {
                cmd.env(key, v);
            }
        }

        let mut child = cmd.spawn().context("spawn native-host failed")?;
        let stdout = child.stdout.take().ok_or_else(|| anyhow!("no stdout"))?;
        let (child_pid, _stderr_reader) = {
            let stderr = child.stderr.take();
            if let Some(mut se) = stderr {
                std::thread::spawn(move || {
                    let mut buf = [0u8; 8192];
                    loop {
                        match std::io::Read::read(&mut se, &mut buf) {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                let s = String::from_utf8_lossy(&buf[..n]);
                                if std::env::var("KOVA_NATIVE_STDERR_DEBUG").is_ok() {
                                    eprintln!("[native-host stderr] {s}");
                                }
                            }
                        }
                    }
                });
            }
            (child.id(), ())
        };

        // 读取 stdout 行：等到 {"event":"native-host-listening","port":...,"tokenFile":...}
        let (line_tx, line_rx) = mpsc::channel::<String>();
        std::thread::spawn(move || {
            use std::io::BufRead;
            let reader = std::io::BufReader::new(stdout);
            for line in reader.lines() {
                match line {
                    Ok(l) if !l.trim().is_empty() => {
                        if line_tx.send(l).is_err() {
                            break;
                        }
                    }
                    Ok(_) => {}
                    Err(_) => break,
                }
            }
        });

        let start = Instant::now();
        let mut ready: Option<Value> = None;
        while start.elapsed() < Duration::from_secs(25) {
            match line_rx.recv_timeout(Duration::from_millis(200)) {
                Ok(l) => {
                    if let Ok(v) = serde_json::from_str::<Value>(&l) {
                        if v.get("event").and_then(Value::as_str) == Some("native-host-listening") {
                            ready = Some(v);
                            break;
                        }
                        if v.get("event").and_then(Value::as_str) == Some("fatal") {
                            let msg = v
                                .get("error")
                                .and_then(Value::as_str)
                                .unwrap_or("unknown fatal")
                                .to_string();
                            let _ = child.kill();
                            return Err(anyhow!("native-host fatal: {msg}"));
                        }
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if let Ok(Some(status)) = child.try_wait() {
                        return Err(anyhow!("native-host exited early ({status})"));
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(anyhow!("native-host stdout closed"));
                }
            }
        }
        let info = ready.ok_or_else(|| anyhow!("native-host 25s 内未输出 listening 行 (pid={child_pid})"))?;
        let port = info
            .get("port")
            .and_then(Value::as_u64)
            .unwrap_or(0) as u16;
        let token_file = info
            .get("tokenFile")
            .and_then(Value::as_str)
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| cfg.data_dir.join("native-host/token"));
        let token = std::fs::read_to_string(&token_file)
            .or_else(|_| {
                std::fs::read_to_string(cfg.data_dir.join("native-host/token"))
            })?
            .trim()
            .to_string();
        if port == 0 {
            let _ = child.kill();
            return Err(anyhow!("native-host reported port=0"));
        }
        (token, port, Some(child))
    };

    // 建立 WebSocket
    let url = format!("ws://127.0.0.1:{port}/?token={token}&label=main");
    let (ws, _resp) = connect(url.as_str()).context("websocket connect failed")?;

    let pending: Arc<Mutex<HashMap<String, mpsc::Sender<Result<Value, String>>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let (out_tx, out_rx) = unbounded::<Outgoing>();
    let (event_tx, event_rx) = unbounded::<BridgeEvent>();

    let child_holder = Arc::new(Mutex::new(owned_child));

    run_ws_loop(ws, token, out_rx, pending.clone(), event_tx.clone());
    // 握手在 run_ws_loop 的第一拍完成，它现在已切到写读线程
    let handle = BridgeHandle {
        tx: out_tx,
        pending,
        seq: Arc::new(AtomicU64::new(1)),
        event_rx,
        event_tx,
        child: child_holder,
    };
    Ok(handle)
}

fn run_ws_loop(
    ws: tungstenite::WebSocket<MaybeTlsStream<std::net::TcpStream>>,
    _token: String,
    out_rx: Receiver<Outgoing>,
    pending: Arc<Mutex<HashMap<String, mpsc::Sender<Result<Value, String>>>>>,
    event_tx: Sender<BridgeEvent>,
) {
    std::thread::spawn(move || ws_worker(ws, out_rx, pending, event_tx));
}

fn ws_worker(
    mut ws: tungstenite::WebSocket<MaybeTlsStream<std::net::TcpStream>>,
    cmd_rx: Receiver<Outgoing>,
    pending: Arc<Mutex<HashMap<String, mpsc::Sender<Result<Value, String>>>>>,
    event_tx: Sender<BridgeEvent>,
) {
    // 设置底层 TCP 读超时为 20ms，使 read 调用可周期性返回去发送队列
    match ws.get_mut() {
        MaybeTlsStream::Plain(stream) => {
            let _ = stream.set_read_timeout(Some(Duration::from_millis(20)));
        }
        _ => {}
    }

    // 发送 hello 与 ready 广播
    let hello = json!({ "type": "hello", "label": "main" }).to_string();
    if ws.send(Message::Text(hello.into())).is_ok() {
        let _ = event_tx.send(BridgeEvent::Connected);
    }

    loop {
        // 1. 排空待发送消息
        while let Ok(out) = cmd_rx.try_recv() {
            match out {
                Outgoing::Send(text) => {
                    if let Err(e) = ws.send(Message::Text(text.into())) {
                        fail_all(&pending, &format!("ws send failed: {e}"));
                        let _ = event_tx.send(BridgeEvent::Disconnected(format!("{e}")));
                        return;
                    }
                }
            }
        }

        // 2. 非阻塞/短超时读
        match ws.read() {
            Ok(Message::Text(text)) => {
                handle_incoming(&text, &pending, &event_tx);
            }
            Ok(Message::Ping(p)) => {
                let _ = ws.send(Message::Pong(p));
            }
            Ok(Message::Close(_)) => {
                fail_all(&pending, "ws closed by peer");
                let _ = event_tx.send(BridgeEvent::Disconnected("closed".into()));
                return;
            }
            Ok(_) => {}
            Err(tungstenite::Error::Io(ref e))
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut =>
            {
                continue;
            }
            Err(tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed) => {
                fail_all(&pending, "ws connection closed");
                let _ = event_tx.send(BridgeEvent::Disconnected("connection closed".into()));
                return;
            }
            Err(e) => {
                fail_all(&pending, &format!("ws read error: {e}"));
                let _ = event_tx.send(BridgeEvent::Disconnected(format!("{e}")));
                return;
            }
        }
    }
}

fn fail_all(
    pending: &Arc<Mutex<HashMap<String, mpsc::Sender<Result<Value, String>>>>>,
    reason: &str,
) {
    let mut map = pending.lock().unwrap();
    for (_, sender) in map.drain() {
        let _ = sender.send(Err(reason.to_string()));
    }
}

fn handle_incoming(
    text: &str,
    pending: &Arc<Mutex<HashMap<String, mpsc::Sender<Result<Value, String>>>>>,
    event_tx: &Sender<BridgeEvent>,
) {
    let Ok(msg) = serde_json::from_str::<Value>(text) else {
        return;
    };
    match msg.get("type").and_then(Value::as_str) {
        Some("invoke_result") => {
            let req_id = msg.get("reqId").and_then(Value::as_str).unwrap_or("");
            let sender = pending.lock().unwrap().remove(req_id);
            if let Some(tx) = sender {
                if msg.get("ok").and_then(Value::as_bool).unwrap_or(false) {
                    let _ = tx.send(Ok(msg.get("value").cloned().unwrap_or(Value::Null)));
                } else {
                    let err = msg
                        .get("error")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown command error")
                        .to_string();
                    let _ = tx.send(Err(err));
                }
            }
        }
        Some("ipc") => {
            let channel = msg.get("channel").and_then(Value::as_str).unwrap_or("").to_string();
            let args = msg.get("args").cloned().unwrap_or(Value::Null);
            if channel == "kova-event" {
                if let Some(first) = args.get(0) {
                    let ev_name = first
                        .get("event")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let payload = first.get("payload").cloned().unwrap_or(Value::Null);
                    let _ = event_tx.send(BridgeEvent::KovaEvent {
                        event: ev_name,
                        payload,
                    });
                }
            } else if channel == "kova-channel" {
                if let Some(first) = args.get(0) {
                    let id = first
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let data = first.get("data").cloned().unwrap_or(Value::Null);
                    let _ = event_tx.send(BridgeEvent::ChannelData { id, data });
                }
            } else {
                let _ = event_tx.send(BridgeEvent::RawIpc { channel, args });
            }
        }
        Some("ui_request") => {
            let _ = event_tx.send(BridgeEvent::UiRequest {
                ui_req_id: msg
                    .get("uiReqId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                kind: msg.get("kind").and_then(Value::as_str).unwrap_or("").to_string(),
                payload: msg.get("payload").cloned().unwrap_or(Value::Null),
            });
        }
        _ => {}
    }
}
