//! Composer 上下文占用按钮与弹层（对齐 Electron `ContextButton`）：
//! 环上只显示占用比例，点击弹出模型/容量/分段占用条/分项/缓存命中/压缩状态与「立即压缩」。
use crate::popover::{Align, Anchor, Side, popover};
use super::*;
use crate::theme::*;
use gpui::{
    AnyElement, Context, Role, canvas, div, fill, prelude::*, px, rgb,
};
use serde_json::Value;
use std::time::Duration;

const SKY: u32 = 0x0ea5e9;
const VIOLET: u32 = 0x8b5cf6;
const AMBER: u32 = 0xf59e0b;

#[derive(Clone, Debug, Default)]
pub(crate) struct ContextDetails {
    pub model_name: Option<String>,
    pub context_window: u64,
    pub hard_limit: u64,
    pub message_tokens: u64,
    pub system_tokens: u64,
    pub tool_tokens: u64,
    pub used_tokens: u64,
    pub message_count: u64,
    pub generation: u64,
    pub needs_compaction: bool,
    pub cache_hit_rate: Option<f64>,
    pub cache_read: u64,
    pub cache_write: u64,
    pub recent_requests: Option<u64>,
    pub recent_hit_rate: Option<f64>,
    pub last_request_prompt: Option<u64>,
    pub last_request_cached: Option<u64>,
    pub last_request_hit_rate: Option<f64>,
    pub missed_tokens: Option<u64>,
    pub miss_count: Option<u64>,
    pub last_compaction_tokens: Option<u64>,
}

impl ContextDetails {
    fn from_value(value: &Value) -> Option<Self> {
        if value["type"].as_str() == Some("error") {
            return None;
        }
        let context_window = value["contextWindow"].as_u64()?;
        let message_tokens = value["messageTokens"].as_u64().unwrap_or(0);
        let system_tokens = value["systemPromptTokens"].as_u64().unwrap_or(0);
        let tool_tokens = value["toolTokens"].as_u64().unwrap_or(0);
        let used_tokens = value["usedTokens"]
            .as_u64()
            .unwrap_or(message_tokens + system_tokens + tool_tokens);
        let usage = &value["usage"];
        let misses = &value["cacheMisses"];
        Some(Self {
            model_name: value["model"]["name"]
                .as_str()
                .filter(|name| !name.trim().is_empty())
                .map(str::to_string),
            context_window,
            hard_limit: value["hardLimit"].as_u64().unwrap_or(0),
            message_tokens,
            system_tokens,
            tool_tokens,
            used_tokens,
            message_count: value["messageCount"].as_u64().unwrap_or(0),
            generation: value["generation"].as_u64().unwrap_or(0),
            needs_compaction: value["needsCompaction"].as_bool().unwrap_or(false),
            cache_hit_rate: value["cacheHitRate"].as_f64(),
            cache_read: usage["cacheRead"].as_u64().unwrap_or(0),
            cache_write: usage["cacheWrite"].as_u64().unwrap_or(0),
            recent_requests: misses["recent"]["requests"].as_u64(),
            recent_hit_rate: misses["recent"]["hitRate"].as_f64(),
            last_request_prompt: misses["lastRequest"]["prompt"].as_u64(),
            last_request_cached: misses["lastRequest"]["cached"].as_u64(),
            last_request_hit_rate: misses["lastRequest"]["hitRate"].as_f64(),
            missed_tokens: misses["missedTokens"].as_u64(),
            miss_count: misses["missCount"].as_u64(),
            last_compaction_tokens: value["lastCompaction"]["tokensBefore"].as_u64(),
        })
    }
    fn breakdown(&self) -> (u64, u64, u64) {
        let used = self.used_tokens;
        let system = self.system_tokens.min(used);
        let tool = self.tool_tokens.min(used - system);
        (used - system - tool, system, tool)
    }
    fn pct(&self, tokens: u64) -> String {
        if self.context_window > 0 {
            format!("{:.1}%", tokens as f64 / self.context_window as f64 * 100.)
        } else {
            "—".into()
        }
    }
}

pub(crate) fn fetch(session_id: &str, cwd: &str) -> Result<ContextDetails, String> {
    let result = crate::kova_import::pi_request_now(
        serde_json::json!({
            "type": "context_info",
            "threadId": session_id,
            "sessionId": session_id,
            "cwd": cwd,
        }),
        Duration::from_secs(15),
    )?;
    if result["type"] == "error" {
        return Err(result["errorText"]
            .as_str()
            .or_else(|| result["error"].as_str())
            .unwrap_or("读取上下文失败")
            .to_string());
    }
    ContextDetails::from_value(&result).ok_or_else(|| "上下文读数格式无效".into())
}

fn fmt_tokens(count: u64) -> String {
    monocode_core::context::format_tokens(count)
}

fn detail_row(label: impl Into<String>, value: impl Into<String>) -> AnyElement {
    div()
        .flex()
        .items_center()
        .justify_between()
        .gap_2()
        .text_size(px(11.5))
        .line_height(px(16.))
        .child(div().text_color(content(0.5)).child(label.into()))
        .child(div().text_color(content(0.8)).child(value.into()))
        .into_any_element()
}

fn meter_bar(
    message: u64,
    system: u64,
    tool: u64,
    window: u64,
    hard_limit: u64,
) -> AnyElement {
    let total = window.max(1) as f32;
    let (m, s, t, h) = (
        message as f32 / total,
        system as f32 / total,
        tool as f32 / total,
        hard_limit as f32 / total,
    );
    canvas(
        |_, _, _| {},
        move |bounds, _, w, _| {
            let radius = px(4.);
            w.paint_quad(fill(bounds, content(0.1)).corner_radii(radius));
            let width = f32::from(bounds.size.width);
            let mut x = 0.;
            for (fraction, color) in [(m, rgb(SKY)), (s, rgb(VIOLET)), (t, rgb(AMBER))] {
                let w_px = (width * fraction).clamp(0., width - x);
                if w_px > 0. {
                    w.paint_quad(fill(
                        gpui::Bounds::new(
                            bounds.origin + gpui::point(px(x), px(0.)),
                            gpui::size(px(w_px), bounds.size.height),
                        ),
                        color,
                    ));
                    x += w_px;
                }
            }
            if hard_limit > 0 {
                let line_x = (width * h.clamp(0., 1.)).min((width - 1.).max(0.));
                w.paint_quad(fill(
                    gpui::Bounds::new(
                        bounds.origin + gpui::point(px(line_x), px(0.)),
                        gpui::size(px(1.), bounds.size.height),
                    ),
                    content(0.5),
                ));
            }
        },
    )
    .w_full()
    .h(px(8.))
    .into_any_element()
}

impl Conversation {
    pub(super) fn toggle_context_popover(&mut self, cx: &mut Context<Self>) {
        if self.context_popover_open {
            self.context_popover_open = false;
            cx.notify();
            return;
        }
        self.context_popover_open = true;
        self.context_collapsed = true;
        self.context_error = None;
        self.refresh_context_details(cx);
    }

    pub(super) fn refresh_context_details(&mut self, cx: &mut Context<Self>) {
        let Some(session_id) = self.summary.provider_id.clone() else {
            self.context_loading = false;
            self.context_error = Some("会话尚未创建".into());
            cx.notify();
            return;
        };
        self.context_loading = true;
        self.context_error = None;
        self.context_generation = self.context_generation.wrapping_add(1);
        let generation = self.context_generation;
        let cwd = self.summary.cwd.clone();
        let work = cx
            .background_executor()
            .spawn(async move { fetch(&session_id, &cwd) });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                if this.context_generation != generation {
                    return;
                }
                this.context_loading = false;
                match result {
                    Ok(details) => {
                        this.context
                            .get_or_insert_default()
                            .merge(Some(details.used_tokens), Some(details.context_window));
                        this.context_details = Some(details);
                    }
                    Err(error) => this.context_error = Some(error),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(crate) fn context_button(&self, cx: &mut Context<Self>) -> AnyElement {
        let ratio = self.context.and_then(|usage| usage.ratio());
        let label = ratio.map_or("上下文占用".to_string(), |r| {
            format!("上下文占用 {:.1}%", r * 100.)
        });
        div()
            .id("context-meter")
            .debug_selector(|| "context-meter".into())
            .role(Role::Button)
            .aria_label(label)
            .aria_expanded(self.context_popover_open)
            .relative()
            .h(px(28.))
            .px(px(5.))
            .rounded_full()
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .when(self.context_popover_open, |d| d.bg(content(0.08)))
            .hover(|s| s.bg(content(0.06)))
            .child(self.context_anchor.probe())
            .child(crate::context_meter::ring_18(ratio.unwrap_or(0.)))
            .on_click(cx.listener(|this, _, _, cx| this.toggle_context_popover(cx)))
            .into_any_element()
    }

    pub(crate) fn context_popover(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.context_popover_open {
            return None;
        }
        let weak = cx.weak_entity();
        let details = self.context_details.as_ref();
        let body: AnyElement = if self.context_loading && details.is_none() {
            div()
                .py_2()
                .flex()
                .items_center()
                .gap_2()
                .text_size(px(12.))
                .text_color(content(0.5))
                .child(icon("loader-03", 14.))
                .child("读取中…")
                .into_any_element()
        } else if let Some(error) = self.context_error.as_ref().filter(|_| details.is_none()) {
            div()
                .py_1()
                .flex()
                .items_center()
                .justify_between()
                .gap_2()
                .text_size(px(12.))
                .text_color(rgb(0xf87171))
                .child(div().min_w_0().child(error.clone()))
                .child(
                    div()
                        .id("context-retry")
                        .role(Role::Button)
                        .cursor_pointer()
                        .px_2()
                        .py_1()
                        .rounded(px(5.))
                        .text_color(content(0.7))
                        .hover(|s| s.bg(content(0.08)))
                        .child("重试")
                        .on_click(cx.listener(|this, _, _, cx| this.refresh_context_details(cx))),
                )
                .into_any_element()
        } else if let Some(details) = details {
            let (message, system, tool) = details.breakdown();
            let used = details.used_tokens;
            let capacity = details.context_window;
            let pct = details.pct(used);
            let collapsed = self.context_collapsed;
            let remaining = details.hard_limit.saturating_sub(used);
            let threshold_pct = if capacity > 0 && details.hard_limit > 0 {
                Some(details.hard_limit as f64 / capacity as f64 * 100.)
            } else {
                None
            };
            let cache_reporting = details.cache_read + details.cache_write > 0;
            let mut panel = div()
                .flex()
                .flex_col()
                .gap_2()
                .text_color(content(1.))
                .child(
                    div()
                        .id("context-summary")
                        .debug_selector(|| "context-summary".into())
                        .role(Role::Button)
                        .aria_label(if collapsed {
                            "展开上下文详情"
                        } else {
                            "收起上下文详情"
                        })
                        .cursor_pointer()
                        .mx(px(-5.))
                        .px(px(5.))
                        .py(px(3.))
                        .rounded_md()
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap_2()
                        .hover(|s| s.bg(content(0.05)))
                        .child(
                            div()
                                .min_w_0()
                                .truncate()
                                .text_size(px(13.))
                                .font_weight(gpui::FontWeight::MEDIUM)
                                .child(
                                    details
                                        .model_name
                                        .clone()
                                        .unwrap_or_else(|| "上下文".into()),
                                ),
                        )
                        .child(
                            div()
                                .flex_shrink_0()
                                .flex()
                                .items_center()
                                .gap_1p5()
                                .when(!collapsed, |d| {
                                    d.child(
                                        div()
                                            .text_size(px(11.))
                                            .text_color(content(0.5))
                                            .child(format!("容量 {}", fmt_tokens(capacity))),
                                    )
                                })
                                .child(
                                    div()
                                        .text_size(px(17.))
                                        .font_weight(gpui::FontWeight::SEMIBOLD)
                                        .child(pct),
                                )
                                .child(
                                    icon(
                                        if collapsed {
                                            "chevron-right"
                                        } else {
                                            "chevron-down"
                                        },
                                        14.,
                                    )
                                    .text_color(content(0.5)),
                                ),
                        )
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.context_collapsed = !this.context_collapsed;
                            cx.notify();
                        })),
                )
                .child(meter_bar(
                    message,
                    system,
                    tool,
                    capacity,
                    details.hard_limit,
                ))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap_2()
                        .text_size(px(11.5))
                        .text_color(content(0.5))
                        .child(format!("已用 {} tokens", used.to_string())),
                );
            if !collapsed {
                panel = panel
                    .child(
                        div()
                            .h(px(1.))
                            .bg(content(0.07)),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap_2()
                            .text_size(px(11.5))
                            .child(
                                div().text_color(content(0.5)).child(
                                    match threshold_pct {
                                        Some(pct) => format!("自动压缩 {pct:.0}%"),
                                        None => "自动压缩阈值 —".into(),
                                    },
                                ),
                            )
                            .child(
                                div()
                                    .when(details.needs_compaction, |d| {
                                        d.text_color(rgb(AMBER))
                                    })
                                    .text_color(content(0.5))
                                    .child(if details.needs_compaction {
                                        "已越过自动压缩阈值".to_string()
                                    } else if details.hard_limit > 0 {
                                        format!("距阈值 {}", fmt_tokens(remaining))
                                    } else {
                                        String::new()
                                    }),
                            ),
                    )
                    .child(
                        div()
                            .mt_1()
                            .flex()
                            .flex_col()
                            .gap_1p5()
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap_2()
                                    .text_size(px(11.))
                                    .text_color(content(0.45))
                                    .child(div().size(px(6.)))
                                    .child(div().flex_1().child("占用构成"))
                                    .child(div().w(px(54.)).text_right().child("Tokens"))
                                    .child(div().w(px(46.)).text_right().child("占比")),
                            )
                            .children([
                                ("消息", message, SKY),
                                ("系统提示词", system, VIOLET),
                                ("工具调用", tool, AMBER),
                            ]
                            .into_iter()
                            .map(|(label, tokens, color)| {
                                div()
                                    .flex()
                                    .items_center()
                                    .gap_2()
                                    .text_size(px(11.5))
                                    .child(div().size(px(6.)).rounded_full().bg(rgb(color)))
                                    .child(
                                        div()
                                            .flex_1()
                                            .text_color(content(0.5))
                                            .child(label),
                                    )
                                    .child(
                                        div()
                                            .w(px(54.))
                                            .text_right()
                                            .text_color(content(0.8))
                                            .child(tokens.to_string()),
                                    )
                                    .child(
                                        div()
                                            .w(px(46.))
                                            .text_right()
                                            .text_color(content(0.8))
                                            .child(details.pct(tokens)),
                                    )
                                    .into_any_element()
                            })),
                    );
                if cache_reporting || details.recent_hit_rate.is_some() || details.cache_hit_rate.is_some() {
                    let mut cache = div()
                        .flex()
                        .flex_col()
                        .gap_1p5()
                        .pt_2()
                        .border_t_1()
                        .border_color(content(0.07));
                    if let Some(rate) = details.recent_hit_rate.or(details.cache_hit_rate) {
                        let label = match details.recent_requests {
                            Some(n) => format!("缓存命中率 · 近 {n} 轮"),
                            None => "缓存命中率".into(),
                        };
                        cache = cache.child(detail_row(label, format!("{:.1}%", rate * 100.)));
                    }
                    if let (Some(recent), Some(overall)) =
                        (details.recent_hit_rate, details.cache_hit_rate)
                    {
                        cache = cache.child(detail_row("累计", format!("{:.1}%", overall * 100.)));
                    }
                    if let Some(rate) = details.last_request_hit_rate {
                        cache = cache.child(detail_row(
                            "最近一次",
                            format!("{:.1}%", rate * 100.),
                        ));
                    }
                    if let Some(tokens) = details.missed_tokens {
                        cache = cache.child(detail_row(
                            "缓存重算",
                            format!(
                                "{} tokens（{} 次）",
                                tokens,
                                details.miss_count.unwrap_or(0)
                            ),
                        ));
                    }
                    panel = panel.child(cache);
                }
                if let Some(tokens) = details.last_compaction_tokens {
                    panel = panel.child(
                        div()
                            .text_size(px(11.))
                            .text_color(content(0.45))
                            .child(format!("最近一次压缩前 {} tokens", fmt_tokens(tokens))),
                    );
                }
                let status = if details.needs_compaction {
                    "已越过压缩阈值 · 发送前自动压缩".to_string()
                } else if details.generation == 0 {
                    format!("共 {} 条消息 · 未压缩", details.message_count)
                } else {
                    format!("已压缩 {} 次", details.generation)
                };
                let running = self.busy || self.stopping;
                let compact_label = if self.busy && self.status.contains("Compacting") {
                    "压缩中…"
                } else {
                    "立即压缩"
                };
                panel = panel.child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap_2()
                        .child(
                            div()
                                .min_w_0()
                                .truncate()
                                .text_size(px(11.))
                                .text_color(content(0.45))
                                .child(format!(
                                    "{status}{}",
                                    if !cache_reporting { " · 缓存未上报" } else { "" }
                                )),
                        )
                        .child({
                            let mut button = div()
                                .id("context-compact")
                                .debug_selector(|| "context-compact".into())
                                .role(Role::Button)
                                .aria_label("立即压缩")
                                .h(px(26.))
                                .px(px(9.))
                                .rounded_md()
                                .border_1()
                                .border_color(content(0.12))
                                .flex()
                                .items_center()
                                .text_size(px(11.5))
                                .text_color(content(0.85));
                            if running || self.context_loading {
                                button.opacity(0.45).child(compact_label)
                            } else {
                                button
                                    .cursor_pointer()
                                    .hover(|s| s.bg(content(0.08)))
                                    .child(compact_label)
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.context_popover_open = false;
                                        this.compact_context(cx);
                                    }))
                            }
                        }),
                );
            }
            panel.into_any_element()
        } else {
            let (used, window) = self
                .context
                .map(|usage| (usage.used, usage.window.unwrap_or(0)))
                .unwrap_or((0, 0));
            let pct = if window > 0 {
                format!("{:.1}%", used as f64 / window as f64 * 100.)
            } else {
                "—".into()
            };
            div()
                .flex()
                .flex_col()
                .gap_2()
                .child(
                    div()
                        .flex()
                        .items_baseline()
                        .justify_between()
                        .gap_2()
                        .child(div().text_size(px(13.)).font_weight(gpui::FontWeight::MEDIUM).child("上下文"))
                        .when(window > 0, |d| {
                            d.child(
                                div()
                                    .text_size(px(11.))
                                    .text_color(content(0.5))
                                    .child(format!("容量 {}", fmt_tokens(window))),
                            )
                        }),
                )
                .child(
                    div()
                        .flex()
                        .items_baseline()
                        .justify_between()
                        .gap_2()
                        .child(div().text_size(px(17.)).font_weight(gpui::FontWeight::SEMIBOLD).child(pct))
                        .child(
                            div()
                                .text_size(px(11.))
                                .text_color(content(0.5))
                                .child(format!("已用 {} tokens", used)),
                        ),
                )
                .into_any_element()
        };
        let weak_for_dismiss = weak.clone();
        let body = div()
            .debug_selector(|| "context-popover-panel".into())
            .child(body)
            .into_any_element();
        Some(
            popover("context-popover", Anchor::Slot(self.context_anchor.clone()))
                .side(Side::Top)
                .align(Align::End)
                .width(352.)
                .padding(14.)
                .priority(60)
                .on_dismiss(move |_, cx| {
                    let _ = weak_for_dismiss.update(cx, |this, cx| {
                        this.context_popover_open = false;
                        cx.notify();
                    });
                })
                .child(body)
                .into_any_element(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_context_info_payload_like_electron() {
        let value = serde_json::json!({
            "type": "context_info",
            "model": {"provider": "custom", "id": "demo", "name": "Demo"},
            "contextWindow": 131072,
            "hardLimit": 94208,
            "messageTokens": 34430,
            "systemPromptTokens": 7392,
            "toolTokens": 22413,
            "usedTokens": 34430,
            "messageCount": 8,
            "generation": 0,
            "needsCompaction": false,
            "usage": {"input": 1, "output": 1, "cacheRead": 33408, "cacheWrite": 0},
            "cacheHitRate": 0.329,
            "cacheMisses": {
                "requests": 3, "misses": 2, "rebuilds": 0,
                "missedTokens": 67297, "missCount": 2,
                "recent": {"requests": 3, "hitRate": 0.329},
                "lastRequest": {"prompt": 34246, "cached": 0, "hitRate": 0}
            }
        });
        let details = ContextDetails::from_value(&value).unwrap();
        assert_eq!(details.model_name.as_deref(), Some("Demo"));
        assert_eq!(details.used_tokens, 34430);
        assert_eq!(details.breakdown(), (4625, 7392, 22413));
        assert_eq!(details.cache_read, 33408);
        assert_eq!(details.recent_hit_rate, Some(0.329));
        assert_eq!(details.missed_tokens, Some(67297));
        assert_eq!(details.miss_count, Some(2));
        assert_eq!(fmt_tokens(94208), "94K");
    }
}
