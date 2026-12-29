//! plan 模式端到端：set_mode plan → 模型提交 plan_exit → 收 Approval → 以 Decision::Answer 提交修改意见（拒绝 + reason）→ 收后续事件
use monocode_core::agent::{AccessMode, Control, Decision, Settings};
use monocode_core::provider::{Event, Kind, Request, run_with_controls};
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::sync::mpsc;

fn main() {
    let cwd = std::path::PathBuf::from("/Users/herther/Desktop/kova-electron");
        let req = Request {
        kind: Kind::Kova,
        binary: std::path::PathBuf::new(),
        cwd,
        prompt: "不要执行任何命令或读取文件。请直接给出一个三步计划（如何列出仓库根目录前 5 个文件），然后立即调用 plan_exit 提交计划给我审批。".into(),
        provider_id: None,
        model: None,
        settings: Settings {
            access: AccessMode::Supervised,
            kova_mode: Some("plan".into()),
            plan: true,
            ..Default::default()
        },
    };
    let cancel = Arc::new(AtomicBool::new(false));
    let (ctx_tx, ctx_rx) = mpsc::channel::<Control>();
    let mut saw_plan_exit = false;
    let mut answered = false;
    let res = run_with_controls(req, cancel, Some(ctx_rx), |evs| {
        for e in evs {
            match e {
                Event::Approval(a) => {
                    eprintln!("[Approval] id={} title={} can_remember={}", a.id, a.title, a.can_remember);
                    if a.title.contains("计划") { saw_plan_exit = true; }
                    if !answered {
                        // 模拟 UI 的「修改意见」提交：Decision::Answer -> tool_confirm approved=false + reason
                        let _ = ctx_tx.send(Control {
                            id: a.id.clone(),
                            decision: Decision::Answer(vec![vec!["请把第二步拆成两步，并说明每步要读哪些文件。".into()]]),
                        });
                        answered = true;
                        eprintln!("[sent modify-opinion]");
                    }
                }
                Event::ApprovalResolved(id) => eprintln!("[ApprovalResolved] {id}"),
                Event::Question(q) => {
                    eprintln!("[Question] id={} title={} items={}", q.id, q.title, q.items.len());
                    if let Some(item) = q.items.first() {
                        let label = item
                            .options
                            .first()
                            .map(|o| o.label.clone())
                            .unwrap_or_else(|| "继续".to_string());
                        eprintln!("[answer question] option={label}");
                        let _ = ctx_tx.send(Control {
                            id: q.id.clone(),
                            decision: Decision::Answer(vec![vec![label]]),
                        });
                    }
                }
                Event::QuestionResolved(id) => eprintln!("[QuestionResolved] {id}"),
                Event::Text(t) => eprint!("{t}"),
                Event::Status(s) => eprintln!("[status] {s}"),
                Event::Interjection { text, .. } => eprintln!("[interjection] {text}"),
                Event::Done => eprintln!("\n[Done]"),
                _ => {}
            }
        }
        Ok(())
    });
    eprintln!("\nresult={:?} saw_plan_exit_approval={saw_plan_exit} answered={answered}", res);
    if res.is_ok() && saw_plan_exit && answered {
        println!("PLAN_EXIT_FLOW_OK");
    } else {
        std::process::exit(1);
    }
}
