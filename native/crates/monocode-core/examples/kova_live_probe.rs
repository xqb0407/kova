//! 真实链路冒烟测试：通过 provider::run_with_controls 直连 Kova native-host（不走 ACP）。
//! 验证：1) 新建会话 + 流式文本 + Done；2) 工具审批事件 + Decision::Allow + 工具执行完成 + Done。
use monocode_core::provider::{Kind, Request, run_with_controls};
use monocode_core::agent::{AccessMode, Settings};
use monocode_core::provider::Event;
use monocode_core::agent::{Control, Decision};
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::sync::mpsc;
use std::time::Duration;

fn base_req(cwd: &str) -> Request {
    Request {
        kind: Kind::Kova,
        binary: std::path::PathBuf::new(),
        cwd: std::path::PathBuf::from(cwd),
        prompt: String::new(),
        provider_id: None,
        model: None,
        settings: Settings {
            access: AccessMode::Supervised,
            ..Default::default()
        },
    }
}

fn main() {
    let cwd = std::env::temp_dir().join("kova-live-cwd");
    let _ = std::fs::create_dir_all(&cwd);
    let cwd_s = cwd.to_string_lossy().to_string();

    // === Case 1: 流式文本问答 ===
    eprintln!("=== CASE 1: 纯文本流式 ===");
    let mut req = base_req(&cwd_s);
    req.prompt = "请只回复这五个字符：KOVAOK，不要调用任何工具。".into();
    let cancel = Arc::new(AtomicBool::new(false));
    let mut text = String::new();
    let mut done = false;
    let mut sid = None;
    let res = run_with_controls(req, cancel, None, |evs| {
        for e in evs {
            match e {
                Event::SessionId(s) => sid = Some(s),
                Event::Text(t) => { text.push_str(&t); eprint!("{t}"); }
                Event::Reasoning(_) => {}
                Event::Status(s) => eprintln!("[status] {s}"),
                Event::Title(t) => eprintln!("[title] {t}"),
                Event::Done => { done = true; eprintln!("\n[Done]"); }
                _ => {}
            }
        }
        Ok(())
    });
    eprintln!("\ncase1 result={:?} sid={:?} done={} text={:?}", res, sid, done, text);
    assert!(res.is_ok(), "case1 failed: {:?}", res);
    assert!(done, "case1 did not emit Done");
    let session_id = sid.expect("no SessionId");

    // === Case 2: 同一 sessionId 续聊 + 工具审批 ===
    eprintln!("\n=== CASE 2: 工具审批流（继续同一 Kova session） ===");
    let mut req2 = base_req(&cwd_s);
    req2.provider_id = Some(session_id.clone());
    req2.prompt = "请调用 bash/shell 工具执行命令 `echo KOVA_APPROVAL_LIVE_777`，不要只说不做。".into();
    let cancel2 = Arc::new(AtomicBool::new(false));
    let (ctx_tx, ctx_rx) = mpsc::channel::<Control>();
    let mut saw_approval = false;
    let mut approved_sent = false;
    let mut tool_done_output = String::new();
    let mut done2 = false;
    let res2 = run_with_controls(req2, cancel2, Some(ctx_rx), |evs| {
        for e in evs {
            match e {
                Event::Approval(a) => {
                    eprintln!("[Approval] id={} title={}", a.id, a.title);
                    saw_approval = true;
                    if !approved_sent {
                        ctx_tx.send(Control { id: a.id.clone(), decision: Decision::Allow }).unwrap();
                        approved_sent = true;
                    }
                }
                Event::Tool(t) => {
                    eprintln!("[Tool] {} {:?} out_len={}", t.name, t.state, t.output.len());
                    if t.state != monocode_core::tool::ToolState::Running {
                        tool_done_output.push_str(&t.output);
                    }
                }
                Event::Text(t) => { eprint!("{t}"); }
                Event::Status(s) => eprintln!("[status2] {s}"),
                Event::Done => { done2 = true; eprintln!("\n[Done2]"); }
                _ => {}
            }
        }
        Ok(())
    });
    eprintln!("\ncase2 result={:?} saw_approval={} approved_sent={} done2={} tool_out={:?}",
        res2, saw_approval, approved_sent, done2, tool_done_output);
    assert!(res2.is_ok(), "case2 failed: {:?}", res2);
    assert!(saw_approval && approved_sent, "approval flow not triggered");
    assert!(tool_done_output.contains("KOVA_APPROVAL_LIVE_777"), "tool did not execute expected output: {tool_done_output}");
    assert!(done2, "case2 did not emit Done");

    // === Case 3: 超时取消（Stop）验证 ===
    eprintln!("\n=== CASE 3: 停止/取消 ===");
    let mut req3 = base_req(&cwd_s);
    req3.provider_id = Some(session_id);
    req3.prompt = "请用 bash 执行 sleep 30，中途不要输出任何文字。".into();
    let cancel3 = Arc::new(AtomicBool::new(false));
    let cancel3_clone = cancel3.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(6));
        cancel3_clone.store(true, std::sync::atomic::Ordering::Relaxed);
    });
    let res3 = run_with_controls(req3, cancel3, None, |_evs| Ok(()));
    eprintln!("case3 result={:?}", res3);
    assert_eq!(res3.err().as_deref(), Some("Stopped"), "expected Stopped on cancel");

    println!("ALL_KOVA_LIVE_TESTS_PASSED");
}
