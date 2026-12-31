//! 多会话并发冒烟：两个线程同时对同一 native-host 发起 Kova 会话。
//!
//! 用法（先准备一个已配置好 mock provider 的沙箱 dataDir）：
//!   KOVA_DATA_DIR=/tmp/kova-multi/data \
//!   KOVA_TEST_MODEL=custom-mock/mock-model \
//!   cargo run --manifest-path crates/monocode-gpui/Cargo.toml \
//!     -p monocode-core --example kova_multi_probe --profile native-dev
//!
//! 验证点：
//! 1. 首次并发调用 ensure_native_host 只拉起一个宿主（第二个线程复用它，不因数据目录锁失败）；
//! 2. 两个不同 session 的 prompt 各自流式返回，SessionId 不同且文本不串流；
//! 3. 两个会话的流式响应在时间上重叠（mock 延迟 1500ms 时总耗时明显小于串行）。

use monocode_core::agent::{AccessMode, Settings};
use monocode_core::provider::{Kind, Request, run_with_controls};
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

fn run_one(index: usize, cwd: String, model: Option<String>) -> (Option<String>, String, bool, Result<(), String>) {
    let mut request = Request {
        kind: Kind::Kova,
        binary: std::path::PathBuf::new(),
        cwd: cwd.into(),
        prompt: format!("MULTI-{index} 请只回复 MULTI-OK-{index}，不要调用工具。"),
        provider_id: None,
        model,
        settings: Settings {
            access: AccessMode::Auto,
            ..Default::default()
        },
    };
    request.settings.model = request.model.clone();
    let cancel = Arc::new(AtomicBool::new(false));
    let mut session = None;
    let mut text = String::new();
    let mut done = false;
    let result = run_with_controls(request, cancel, None, |events| {
        for event in events {
            match event {
                monocode_core::provider::Event::SessionId(id) => session = Some(id),
                monocode_core::provider::Event::Text(delta) => text.push_str(&delta),
                monocode_core::provider::Event::Done => done = true,
                monocode_core::provider::Event::Status(status) => eprintln!("[session {index}] status: {status}"),
                _ => {}
            }
        }
        Ok(())
    });
    (session, text, done, result)
}

fn main() {
    let cwd = std::env::var("KOVA_TEST_CWD").unwrap_or_else(|_| {
        std::env::temp_dir().join("kova-multi-cwd").to_string_lossy().into_owned()
    });
    let _ = std::fs::create_dir_all(&cwd);
    let model = std::env::var("KOVA_TEST_MODEL").ok().filter(|value| !value.trim().is_empty());

    let started = Instant::now();
    let mut handles = Vec::new();
    for index in 1..=2usize {
        let cwd = cwd.clone();
        let model = model.clone();
        handles.push(std::thread::spawn(move || run_one(index, cwd, model)));
    }
    let results: Vec<_> = handles.into_iter().map(|handle| handle.join().expect("worker thread panicked")).collect();
    let elapsed = started.elapsed();

    let mut sessions = Vec::new();
    for (offset, (session, text, done, result)) in results.into_iter().enumerate() {
        let index = offset + 1;
        eprintln!("[session {index}] session={session:?} done={done} result={result:?} text={text:?}");
        assert!(result.is_ok(), "session {index} failed: {result:?}");
        assert!(done, "session {index} did not emit Done");
        assert!(text.contains(&format!("MULTI-{index}")), "session {index} text missing prompt marker: {text:?}");
        sessions.push(session.expect("session id missing"));
    }
    assert_ne!(sessions[0], sessions[1], "two concurrent sessions must have distinct Kova session ids");

    // 仅当配置了 mock 延迟（KOVA_EXPECT_CONCURRENT=1，每轮 1500ms）时检查重叠：
    // 并发约 1.5s + 首次 host/worker 启动 ~1.3s；串行会到 4.3s 以上。
    if std::env::var("KOVA_EXPECT_CONCURRENT").map(|v| v == "1").unwrap_or(false) {
        assert!(
            elapsed < Duration::from_millis(3600),
            "expected concurrent session streams to overlap, took {:?}",
            elapsed
        );
    }
    println!("KOVA_MULTI_SESSION_OK elapsed={}ms sessions={:?}", elapsed.as_millis(), sessions);
}
