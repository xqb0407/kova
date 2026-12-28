//! 真实 native-host + kova-worker 下的 Kova harness 协议集成测试（不走 ACP）。
//! 全程在临时沙箱数据目录内运行，KOVA_DATA_DIR 与 KOVA_CREDENTIALS_FILE 双隔离。

#[path = "../src/bridge.rs"]
mod bridge;
#[path = "../src/harness/mod.rs"]
mod harness;

use bridge::{spawn_or_connect, BridgeConfig, BridgeEvent};
use harness::store::HarnessStore;
use harness::types::*;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::mpsc;
use std::time::{Duration, Instant};

fn home() -> PathBuf {
    PathBuf::from(std::env::var("HOME").unwrap())
}

struct TestSession {
    store: HarnessStore,
    bridge: bridge::BridgeHandle,
    data_dir: PathBuf,
}

impl TestSession {
    fn boot(sandbox_tag: &str) -> Self {
        let data_dir = std::env::temp_dir().join(format!("kova-hs-{sandbox_tag}-{}", std::process::id()));
        std::fs::create_dir_all(data_dir.join("sessions")).unwrap();
        // 复制真实 dev 库 + master.key.safe（不碰真库），不拷 scheduler.lock
        let src = home().join("Library/Application Support/com.kova.assistant.dev");
        for f in ["state.db", "state.db-wal", "state.db-shm", "master.key.safe"] {
            let s = src.join(f);
            if s.exists() { let _ = std::fs::copy(s, data_dir.join(f)); }
        }
        unsafe {
            std::env::set_var("KOVA_DATA_DIR", &data_dir);
            std::env::set_var("KOVA_CREDENTIALS_FILE", data_dir.join("shared-credentials.json"));
        }
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let host_bundle = manifest_dir.parent().unwrap().join("native-host/dist/main-native.cjs");
        let node = format!("{}/.nvm/versions/node/v22.22.0/bin/node", home().display());
        let bridge = spawn_or_connect(BridgeConfig {
            host_bundle: Some(host_bundle),
            data_dir: data_dir.clone(),
            credentials_file: Some(data_dir.join("shared-credentials.json")),
            connect_port: None,
            token: None,
            node_bin: node,
        }).expect("bridge start");

        let mut store = HarnessStore::new();
        let mut ts = Self { store, bridge, data_dir };
        ts.wait_sidecar_ready(Duration::from_secs(40));
        ts.refresh_lists();
        ts
    }

    fn call(&self, payload: Value, timeout: Duration) -> Result<Value, String> {
        self.bridge.invoke_pi(payload).recv_timeout(timeout).unwrap_or_else(|_| Err("rpc timeout".into()))
    }

    fn call_cmd(&self, cmd: &str, args: Value, timeout: Duration) -> Result<Value, String> {
        self.bridge.invoke(cmd, args).recv_timeout(timeout).unwrap_or_else(|_| Err("cmd timeout".into()))
    }

    fn wait_sidecar_ready(&self, timeout: Duration) {
        let start = Instant::now();
        while start.elapsed() < timeout {
            if let Ok(v) = self.call(json!({"type":"ping"}), Duration::from_secs(3)) {
                if v.to_string().contains("pong") { return; }
            }
            std::thread::sleep(Duration::from_millis(300));
        }
        panic!("sidecar 未在超时内就绪");
    }

    fn refresh_lists(&mut self) {
        if let Ok(v) = self.call(json!({"type":"list_sessions","limit":300}), Duration::from_secs(10)) {
            self.store.apply_sessions_list(&v);
        }
        if let Ok(v) = self.call(json!({"type":"list_running"}), Duration::from_secs(10)) {
            self.store.apply_running_list(&v);
        }
    }

    /// 泵事件流直到 cond 返回 true（或超时）
    fn pump_until(&mut self, timeout: Duration, mut cond: impl FnMut(&mut Self) -> bool) -> bool {
        let start = Instant::now();
        while start.elapsed() < timeout {
            let mut lines = Vec::new();
            for ev in self.bridge.event_rx.try_iter() {
                if let BridgeEvent::KovaEvent { event, payload } = ev {
                    if event == "pi-chunk-batch" {
                        if let Some(arr) = payload.as_array() {
                            for w in arr {
                                if let Some(l) = w.get("l").and_then(Value::as_str) { lines.push(l.to_string()); }
                            }
                        }
                    }
                }
            }
            if !lines.is_empty() {
                self.store.dispatch_wire_lines(&lines);
            }
            if cond(self) { return true; }
            std::thread::sleep(Duration::from_millis(50));
        }
        cond(self)
    }

    fn refresh_snapshot_for_active(&mut self) {
        if let Some(sid) = self.store.active_session_id() {
            if let Ok(v) = self.call(json!({"type":"thread_snapshot","sessionId":sid}), Duration::from_secs(15)) {
                let obj: Value = serde_json::from_str(&v.to_string().trim_matches('"').replace("\\\"", "\"")).unwrap_or_else(|_| v.clone());
                let raw_str = v.as_str().unwrap_or("");
                let parsed: Value = serde_json::from_str(raw_str).unwrap_or(v.clone());
                if let Some(snap) = parsed.get("snapshot") {
                    if let Some(t) = self.store.thread_by_session_mut(&sid) {
                        t.apply_thread_snapshot(snap, None);
                    }
                } else { let _ = obj; }
            }
        }
    }

    fn shutdown(mut self) {
        self.bridge.shutdown();
        std::thread::sleep(Duration::from_millis(1200));
        let _ = std::fs::remove_dir_all(&self.data_dir);
    }
}

#[test]
fn harness_core_workflows_draft_approval_abort_and_snapshot_recovery() {
    let mut ts = TestSession::boot("core");
    let work_dir = ts.data_dir.join("work");
    std::fs::create_dir_all(&work_dir).unwrap();
    std::fs::write(work_dir.join("hello.txt"), "Kova harness 原生测试内容\n").unwrap();
    ts.store.global_cwd = work_dir.to_string_lossy().to_string();

    // 选一个真实可用的模型（优先 qwen3.8-flash-next 快）
    let models_v = ts.call(json!({"type":"list_models"}), Duration::from_secs(30)).expect("list_models");
    let mobj: Value = serde_json::from_str(models_v.as_str().unwrap_or("{}")).unwrap_or(models_v);
    let mut chosen: Option<(String, String)> = None;
    for preferred in [("custom-84264a4f", "qwen3.8-flash-next"), ("zai-coding-cn", "glm-5.3-flash")] {
        if let Some(arr) = mobj.get("models").and_then(Value::as_array) {
            if arr.iter().any(|m| m.get("provider").and_then(Value::as_str) == Some(preferred.0) && m.get("id").and_then(Value::as_str) == Some(preferred.1)) {
                chosen = Some((preferred.0.to_string(), preferred.1.to_string()));
                break;
            }
        }
    }
    if chosen.is_none() {
        if let Some(m) = mobj.get("models").and_then(Value::as_array).and_then(|a| a.first()) {
            chosen = Some((m.get("provider").and_then(Value::as_str).unwrap_or("").into(), m.get("id").and_then(Value::as_str).unwrap_or("").into()));
        }
    }
    let (mp, mm) = chosen.expect("应有可用模型");
    println!("[test] 选用模型: {mp}/{mm}");
    ts.call(json!({"type":"set_model","provider":mp,"modelId":mm}), Duration::from_secs(15)).ok();

    // ---------- 1. 草稿懒创建：未发送前会话数不变，不产生空壳 ----------
    let before_count = ts.store.sessions.len();
    let draft_key = ts.store.active_key.clone().unwrap();
    assert!(is_local_draft(&draft_key), "初始应为本地草稿 id");
    assert!(ts.store.active_session_id().is_none(), "未发送草稿不应有 sessionId");
    assert!(ts.store.active_thread().unwrap().messages.is_empty());

    // ---------- 2. 草稿物化 + 强制权限审批（workspace-write 之外写文件或 ask 档 bash 必然弹审批） ----------
    ts.call(json!({"type":"set_mode","mode":"agent","approvalLevel":"ask","threadId":"tmp-mode-init"}).to_string().into(), Duration::from_secs(5)).ok();
    // 真正物化草稿会话（带 threadId 与 model）
    let sid_res = ts.call(json!({"type":"new_session","threadId":format!("pi-{}", new_uuid()),"cwd":ts.store.global_cwd,"model":{"provider":mp,"modelId":mm}}), Duration::from_secs(30)).expect("new_session");
    let sid_str = sid_res.as_str().unwrap_or("{}");
    let sid_val: Value = serde_json::from_str(sid_str).unwrap_or(sid_res.clone());
    let sid = sid_val.get("sessionId").and_then(Value::as_str).unwrap().to_string();
    ts.store.bind_draft_to_session(&draft_key, &sid, Some(&work_dir.to_string_lossy()), None);
    assert_eq!(ts.store.active_session_id().as_deref(), Some(sid.as_str()));

    // 切 ask 档确保任何 bash 必弹审批
    let mres = ts.call(json!({"type":"set_mode","mode":"agent","approvalLevel":"ask","threadId":sid,"sessionId":sid}), Duration::from_secs(15));
    println!("[test] set_mode 结果 ok={}", mres.is_ok());

    // 发一条会触发 bash 工具的消息
    let prompt_req = format!("pi-{}", new_uuid());
    ts.store.inflight_req.insert(prompt_req.clone(), sid.clone());
    let p_rx = ts.bridge.invoke("pi_prompt", json!({
        "requestId": prompt_req,
        "text": "请用 bash 工具运行命令 `echo APPROVAL_FLOW_OK` 并告诉我输出。必须调用工具。",
        "threadId": sid, "sessionId": sid, "cwd": ts.store.global_cwd, "steer": false
    }));
    let _ = p_rx.recv_timeout(Duration::from_secs(10));

    // 轮询直到审批卡出现（通过直播 data-toolApproval 或 list_pending）
    let got_approval = ts.pump_until(Duration::from_secs(75), |s| {
        let active_has = s.store.active_thread().map(|t| !t.approvals.is_empty()).unwrap_or(false);
        if active_has { return true; }
        // 每 1s 查一次权威 list_pending（双保险）
        static LAST_POLL: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
        if now - LAST_POLL.load(std::sync::atomic::Ordering::Relaxed) > 1200 {
            LAST_POLL.store(now, std::sync::atomic::Ordering::Relaxed);
            if let Ok(pv) = s.call(json!({"type":"list_pending","sessionId":s.store.active_session_id().unwrap()}), Duration::from_secs(5)) {
                let pobj: Value = serde_json::from_str(pv.as_str().unwrap_or("{}")).unwrap_or(pv);
                if let Some(t) = s.store.active_thread_mut() {
                    t.apply_pending_items(&pobj, false);
                    if !t.approvals.is_empty() { return true; }
                }
            }
        }
        false
    });
    assert!(got_approval, "预期收到 bash 权限审批卡，实际未收到。messages={:?}", ts.store.active_thread().map(|t| t.messages.len()));

    let ap_item = ts.store.active_thread().unwrap().approvals[0].clone();
    println!("[test] 收到审批卡 tool={} input={}", ap_item.tool_name, ap_item.input);
    assert_eq!(ap_item.tool_name, "bash");

    // 批准它 → 卡片本地移除 + 流里发 data-interactionResolved 或执行完成
    let aid = ap_item.approval_id.clone();
    ts.store.active_thread_mut().unwrap().approvals.clear();
    let crx = ts.call(json!({
        "type":"tool_confirm","threadId":sid,"sessionId":sid,"approvalId":aid,"approved":true,"remember":false
    }), Duration::from_secs(15));
    assert!(crx.is_ok(), "tool_confirm 应成功: {crx:?}");

    // 等轮次跑完（running 变 false）
    let finished = ts.pump_until(Duration::from_secs(90), |s| {
        let still = s.store.running_ids.contains(&s.store.active_session_id().unwrap_or_default());
        let t_running = s.store.active_thread().map(|t| t.running).unwrap_or(false);
        !still && !t_running
    });
    assert!(finished, "批准后模型轮次应最终完成");
    ts.refresh_snapshot_for_active();
    let all_text: String = ts.store.active_thread().unwrap().render_messages().iter().map(|m| m.plain_text()).collect();
    println!("[test] 会话回复总长度={}，最后一条={}", all_text.len(), ts.store.active_thread().unwrap().render_messages().last().map(|m| m.plain_text()).unwrap_or_default());
    assert!(ts.store.active_thread().unwrap().messages.len() >= 2, "落盘快照应包含提问与回复");

    // ---------- 3. 切回恢复 + abort 中断停止状态 ----------
    // 发一个长任务然后立即 pi_abort，确认 stopReason=aborted 或 running=false
    let r2 = format!("pi-{}", new_uuid());
    ts.store.inflight_req.insert(r2.clone(), sid.clone());
    let rx2 = ts.bridge.invoke("pi_prompt", json!({
        "requestId": r2, "text": "请用 bash 运行 `sleep 20 && echo DONE`。必须执行该命令。", "threadId": sid, "sessionId": sid, "cwd": ts.store.global_cwd
    }));
    let _ = rx2.recv_timeout(Duration::from_secs(5));
    // 等它起跑或弹审批
    std::thread::sleep(Duration::from_secs(2));
    // 若弹了审批直接拒绝或中止
    if !ts.store.active_thread().unwrap().approvals.is_empty() {
        let aid2 = ts.store.active_thread().unwrap().approvals[0].approval_id.clone();
        ts.call(json!({"type":"tool_confirm","threadId":sid,"sessionId":sid,"approvalId":aid2,"approved":false}), Duration::from_secs(10)).ok();
    }
    ts.bridge.invoke("pi_abort", json!({"threadId": sid, "sessionId": sid}));
    let stopped = ts.pump_until(Duration::from_secs(20), |s| {
        !s.store.running_ids.contains(&sid) && !s.store.thread_by_session(&sid).map(|t| t.running).unwrap_or(false)
    });
    assert!(stopped, "pi_abort 后应在 20s 内停止运行");
    ts.refresh_snapshot_for_active();
    assert!(!ts.store.active_thread().unwrap().running, "快照恢复后 running 应为 false");

    // ---------- 4. 切走再切回当前会话：快照完整恢复消息历史 ----------
    ts.store.enter_draft();
    assert!(ts.store.active_session_id().is_none(), "进入新草稿后 active_session_id 应为空");
    ts.store.select_session(&sid);
    ts.refresh_snapshot_for_active();
    assert!(ts.store.active_thread().unwrap().messages.len() >= 2, "切回旧会话后历史消息应从 thread_snapshot 恢复");

    ts.shutdown();
}

#[test]
fn followup_queue_receives_queue_update_and_cancel() {
    let mut ts = TestSession::boot("queue");
    let work_dir = ts.data_dir.join("workq");
    std::fs::create_dir_all(&work_dir).unwrap();
    ts.store.global_cwd = work_dir.to_string_lossy().to_string();

    // 选快模型 + auto 档避免权限卡阻塞长任务
    let mp = "custom-84264a4f";
    let mm = "qwen3.8-flash-next";
    let draft_key = ts.store.active_key.clone().unwrap();

    let sid_res = ts.call(json!({"type":"new_session","threadId":format!("pi-{}", new_uuid()),"cwd":work_dir,"model":{"provider":mp,"modelId":mm}}), Duration::from_secs(30)).unwrap();
    let raw = sid_res.as_str().unwrap_or("{}");
    let sv: Value = serde_json::from_str(raw).unwrap_or(sid_res);
    let sid = sv.get("sessionId").and_then(Value::as_str).unwrap().to_string();
    ts.store.bind_draft_to_session(&draft_key, &sid, Some(&work_dir.to_string_lossy()), None);
    ts.call(json!({"type":"set_mode","mode":"agent","approvalLevel":"auto","threadId":sid,"sessionId":sid}), Duration::from_secs(15)).unwrap();

    // 第一条：让它跑一个较长的脚本（sleep 15）
    let r1 = format!("pi-{}", new_uuid());
    ts.store.inflight_req.insert(r1.clone(), sid.clone());
    ts.bridge.invoke("pi_prompt", json!({
        "requestId": r1, "text": "立即用 bash 执行 `sleep 15; echo FIRST_DONE`，执行完只回复 FIRST_DONE。",
        "threadId": sid, "sessionId": sid, "cwd": work_dir
    })).recv_timeout(Duration::from_secs(10)).ok();

    // 等第 1 轮起跑（running=true）
    let started = ts.pump_until(Duration::from_secs(45), |s| s.store.thread_by_session(&sid).map(|t| t.running).unwrap_or(false));
    assert!(started, "第一轮应进入 running");

    // 第二轮运行中发消息：steer=false -> sidecar 应自动进入 followUp 队列
    let r2 = format!("pi-{}", new_uuid());
    ts.store.inflight_req.insert(r2.clone(), sid.clone());
    ts.bridge.invoke("pi_prompt", json!({
        "requestId": r2, "text": "这条是排队测试消息 FOLLOW_UP_MARK",
        "threadId": sid, "sessionId": sid, "cwd": work_dir, "steer": false
    })).recv_timeout(Duration::from_secs(10)).ok();

    let got_queue = ts.pump_until(Duration::from_secs(15), |s| {
        let in_q = s.store.thread_by_session(&sid).map(|t| t.queue.all_items().iter().any(|q| q.id == r2 || q.text.contains("FOLLOW_UP_MARK"))).unwrap_or(false);
        if in_q { return true; }
        // 同时从 get_queue_state 拉取权威快照验证
        if let Ok(qv) = s.call(json!({"type":"get_queue_state","threadId":sid,"sessionId":sid}), Duration::from_secs(5)) {
            let s_txt = qv.as_str().unwrap_or("{}");
            let parsed: Value = serde_json::from_str(s_txt).unwrap_or(qv.clone());
            let snap = parsed.get("snapshot");
            if let Some(t) = s.store.thread_by_session_mut(&sid) {
                if let Some(sn) = snap {
                    if let Some(fu) = sn.get("followUp").and_then(Value::as_array) {
                        for item in fu {
                            let id = item.get("reqId").or_else(|| item.get("id")).and_then(Value::as_str).unwrap_or("").to_string();
                            let text = item.get("text").or_else(|| item.get("content")).and_then(Value::as_str).unwrap_or("").to_string();
                            if !id.is_empty() && !t.queue.follow_up.iter().any(|q| q.id == id) {
                                t.queue.follow_up.push(harness::types::QueueItem { id, text, source: None, lane: "followUp".into() });
                            }
                        }
                    }
                }
            }
        }
        s.store.thread_by_session(&sid).map(|t| !t.queue.is_empty() || !t.optimistic.is_empty()).unwrap_or(false)
    });

    let q_items = ts.store.thread_by_session(&sid).map(|t| t.queue.all_items()).unwrap_or_default();
    println!("[queue] 队列中条目数: {}，详情: {:?}", q_items.len(), q_items.iter().map(|q| (q.id.clone(), q.text.clone(), q.lane.clone())).collect::<Vec<_>>());
    assert!(got_queue, "运行中发送第二条后应进入队列（sidecar 的 get_queue_state / queue_update）");

    // 取消队列项
    let target_qid = q_items.first().map(|q| q.id.clone()).unwrap_or_else(|| r2.clone());
    let cres = ts.call(json!({"type":"queue_cancel","requestId":target_qid}), Duration::from_secs(10));
    println!("[queue] queue_cancel({target_qid}) -> ok={}", cres.is_ok());
    assert!(cres.is_ok(), "queue_cancel 必须成功");

    // 停止当前轮并收尾
    ts.bridge.invoke("pi_abort", json!({"threadId": sid, "sessionId": sid}));
    let _ = ts.pump_until(Duration::from_secs(20), |s| !s.store.running_ids.contains(&sid));
    ts.shutdown();
}
