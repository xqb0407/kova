//! 输入框上方目标胶囊（对齐 Electron GoalCapsule）：
//! goal 模式无目标时显示「目标 · 待开始」，已有目标时轮询 get_goal_state
//! 展示状态、轮次与暂停原因；验收标准待确认阶段按 Electron 让位给审批条。
use super::*;
use crate::theme::*;
use gpui::{AnyElement, Context, div, prelude::*, px, rgb};
use serde_json::Value;
use std::time::Duration;

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct GoalDetails {
    pub objective: String,
    pub status: String,
    pub status_line: String,
    pub turn_count: u64,
    pub max_turns: Option<u64>,
    pub pause_reason: Option<String>,
    pub acceptance_status: Option<String>,
}

impl GoalDetails {
    fn from_response(value: &Value) -> Option<Self> {
        if value["type"].as_str() == Some("error") {
            return None;
        }
        let goal = value.get("goal")?;
        if goal.is_null() {
            return None;
        }
        let objective = goal["objective"].as_str().unwrap_or("").to_string();
        let status = goal["status"].as_str().unwrap_or("").to_string();
        if status.is_empty() {
            return None;
        }
        Some(Self {
            objective,
            status_line: goal["statusLine"].as_str().unwrap_or("").to_string(),
            status,
            turn_count: goal["turnCount"].as_u64().unwrap_or(0),
            max_turns: goal["maxAutoTurns"].as_u64(),
            pause_reason: goal["pauseReason"].as_str().map(str::to_string),
            acceptance_status: goal["acceptance"]["status"].as_str().map(str::to_string),
        })
    }

    fn awaiting_confirmation(&self) -> bool {
        self.status == "active" && self.acceptance_status.as_deref() == Some("proposed")
    }

    fn status_label(&self) -> String {
        let base = match self.status.as_str() {
            "active" => "进行中",
            "paused" => "已暂停",
            "blocked" => "受阻",
            "complete" => "已完成",
            _ => "目标",
        };
        if self.status == "paused" {
            let reason = self.pause_reason.as_deref().unwrap_or("");
            if reason.starts_with("automatic turn limit") {
                return format!("{base} · 轮次上限");
            }
            if reason.starts_with("time budget reached") {
                return format!("{base} · 时长上限");
            }
            if reason.starts_with("no progress") {
                return format!("{base} · 无进展");
            }
        }
        base.to_string()
    }

    fn turn_text(&self) -> String {
        let shown = if self.status == "complete" {
            self.turn_count
        } else {
            self.turn_count + 1
        };
        match self.max_turns {
            Some(max) => format!("第 {shown}/{max} 轮"),
            None => format!("第 {shown} 轮"),
        }
    }
}

fn fetch(session_id: String, cwd: String) -> Result<Option<GoalDetails>, String> {
    let payload = serde_json::json!({
        "type": "get_goal_state",
        "threadId": session_id,
        "sessionId": session_id,
        "cwd": cwd,
    });
    let value = crate::kova_import::pi_request_now(payload, Duration::from_secs(12))?;
    Ok(GoalDetails::from_response(&value))
}

impl Conversation {
    pub(super) fn refresh_goal_details(&mut self, cx: &mut Context<Self>) {
        #[cfg(test)]
        {
            let _ = cx;
            return;
        }
        #[cfg(not(test))]
        {
        if self.summary.provider != "kova" || self.goal_loading {
            return;
        }
        let Some(session_id) = self.summary.provider_id.clone() else {
            return;
        };
        self.goal_loading = true;
        self.goal_generation = self.goal_generation.wrapping_add(1);
        let generation = self.goal_generation;
        let cwd = self
            .settings
            .worktree_cwd
            .clone()
            .unwrap_or_else(|| self.summary.cwd.clone());
        let work = cx
            .background_executor()
            .spawn(async move { fetch(session_id, cwd) });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                if this.goal_generation != generation {
                    return;
                }
                this.goal_loading = false;
                match result {
                    Ok(goal) => this.goal_details = goal,
                    Err(_) => {
                        // 宿主暂不可用时保留上一次快照，避免胶囊闪没。
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
        }
    }

    pub(super) fn goal_capsule(&self, cx: &Context<Self>) -> AnyElement {
        if self.summary.provider != "kova" {
            return div().into_any_element();
        }
        let in_goal_mode = self.kova_mode() == "goal";
        let goal = self
            .goal_details
            .as_ref()
            .filter(|goal| !goal.awaiting_confirmation());
        if goal.is_none() && !in_goal_mode {
            return div().into_any_element();
        }
        let pill = if let Some(goal) = goal {
            let status_color: gpui::Hsla = match goal.status.as_str() {
                "active" => rgb(0x34d399).into(),
                "paused" | "blocked" => rgb(0xf59e0b).into(),
                _ => content(0.55),
            };
            div()
                .flex()
                .items_center()
                .gap_2()
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_1p5()
                        .h(px(26.))
                        .px_2p5()
                        .rounded_full()
                        .border_1()
                        .border_color(content(0.1))
                        .bg(content(0.05))
                        .text_size(px(12.))
                        .child(
                            icon("response-activity", 13.)
                                .text_color(status_color),
                        )
                        .child(div().font_weight(gpui::FontWeight::MEDIUM).child("目标"))
                        .child(div().text_color(status_color).child(goal.status_label()))
                        .child(
                            div()
                                .text_color(content(0.5))
                                .child(goal.turn_text()),
                        ),
                )
                .when(!goal.objective.trim().is_empty(), |d| {
                    d.child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .truncate()
                            .text_size(px(12.))
                            .text_color(content(0.45))
                            .child(goal.objective.clone()),
                    )
                })
                .into_any_element()
        } else {
            div()
                .flex()
                .items_center()
                .gap_1p5()
                .h(px(26.))
                .px_2p5()
                .rounded_full()
                .border_1()
                .border_color(content(0.1))
                .bg(content(0.05))
                .text_size(px(12.))
                .child(icon("response-activity", 13.).text_color(content(0.5)))
                .child(div().font_weight(gpui::FontWeight::MEDIUM).child("目标"))
                .child(div().text_color(content(0.5)).child("待开始"))
                .into_any_element()
        };
        let _ = cx;
        div()
            .id("goal-capsule")
            .debug_selector(|| "goal-capsule".into())
            .flex()
            .items_center()
            .w_full()
            .px(px(16.))
            .pb(px(6.))
            .child(pill)
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_goal_state_and_pause_reasons_like_electron() {
        let goal = GoalDetails::from_response(&json!({
            "type": "goal_state",
            "goal": {
                "id": "g1",
                "objective": "完成重构",
                "status": "paused",
                "statusLine": "已暂停 · 第 3 轮",
                "turnCount": 2,
                "maxAutoTurns": 10,
                "pauseReason": "automatic turn limit reached",
                "acceptance": { "status": "confirmed" }
            }
        }))
        .unwrap();
        assert_eq!(goal.objective, "完成重构");
        assert_eq!(goal.status_label(), "已暂停 · 轮次上限");
        assert_eq!(goal.turn_text(), "第 3/10 轮");
        assert!(!goal.awaiting_confirmation());
        assert!(GoalDetails::from_response(&json!({"type": "goal_state", "goal": null})).is_none());
    }
}
